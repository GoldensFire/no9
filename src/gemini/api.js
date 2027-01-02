// Как мы разговариваем с Gemini (`generateContent`): ключ, выбранная модель,
// раздельные очереди по моделям, мультимодальные части и ответ строгим JSON.
//
// Здесь нет ни единого слова о паках и темах — только доставка generateContent.
// Общие очереди, прокси и разбор ошибок вынесены в src/gemini/transport.js,
// чтобы decisions.js, embeddings.js и transcribe.js делили тот же транспорт.
//
// Что именно спрашивать, решают соседние файлы:
//
//   theme-prompt.js  текст запроса про темы пака и схема ответа
//   themes.js        разметка тем: категории, жанры, годы, повторы
//   summary.js       краткое описание пака, аудитория и язык
//   analyze.js       всё о паке одним запросом
//   translate.js     перевод строк самого сайта
//   src/moderation/  проверка медиа 18+ и мемов

import { config } from '../config.js';
import {
	currentModel, modelInfo, noteRequest, noteQuotaHit, noteUnavailable,
	searchRefused, noteSearchRefused,
} from '../models.js';
import {
	GeminiError, buildGeminiHeaders, buildGeminiUrl, getLane, holdLaneBack,
	isOverloadedError, isTransportError, laneTokensAround, parseGeminiError,
	recordTransportFailure, recordTransportSuccess, sleep, takeLaneTurn,
} from './transport.js';

export { GeminiError };

let abortCheck = () => false;

/**
 * Зарегистрировать проверку досрочной остановки ретраев (например, по --minutes).
 * Регистрируется из src/indexer.js, чтобы избежать циклического импорта с options.js.
 */
export function setAbortCheck(fn) {
	abortCheck = typeof fn === 'function' ? fn : () => false;
}

/** Есть ли основной ключ разметки. Без него шаг с тематиками пропускается. */
export function hasGemini() {
	return Boolean(config.geminiKey);
}

/**
 * Модель этого запуска. По умолчанию та, что выбрана на странице обновления
 * (она лежит в базе), но ключ --model= перебивает выбор на один раз, не меняя
 * его для ночного обхода.
 */
let chosen = null;

export function useModel(id) {
	chosen = id || null;
}

export function activeModel() {
	return chosen ?? currentModel();
}

/**
 * Сколько токенов приходится на знак текстового запроса (учится на ответах).
 * Картинки и медиа считаются отдельно по таблице разрешений, а не по длине base64.
 */
let tokensPerChar = 0.45;

/** Цена одной картинки по mediaResolution (измерено этапом 0: 264 / 540 / 1075). */
const IMAGE_TOKENS_BY_RESOLUTION = {
	low: 280,
	medium: 540,
	high: 1120,
	default: 1120,
};

/** Отключаем настраиваемые пороги безопасности для модерации (встроенный CSAM не отключается). */
export const SAFETY_NONE = [
	'HARM_CATEGORY_HARASSMENT',
	'HARM_CATEGORY_HATE_SPEECH',
	'HARM_CATEGORY_SEXUALLY_EXPLICIT',
	'HARM_CATEGORY_DANGEROUS_CONTENT',
].map(category => ({ category, threshold: 'BLOCK_NONE' }));

const BLOCK_FINISH_REASONS = new Set([
	'SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'IMAGE_SAFETY', 'SPII',
]);

/** Оценка входных + выходных токенов для массива parts (не завышает на base64). */
export function estimatePartsTokens(parts, { resolution = 'default', outputFactor = 1.25 } = {}) {
	const imageCost = IMAGE_TOKENS_BY_RESOLUTION[resolution] ?? IMAGE_TOKENS_BY_RESOLUTION.default;
	let textChars = 0;
	let mediaTokens = 0;

	for (const part of parts ?? []) {
		if (typeof part?.text === 'string') {
			textChars += part.text.length;
			continue;
		}

		const mime = String(part?.inlineData?.mimeType ?? part?.fileData?.mimeType ?? '').toLowerCase();

		if (mime.startsWith('image/')) {
			mediaTokens += imageCost;
		} else if (mime.startsWith('audio/')) {
			const bytes = part?.inlineData?.data ? Math.floor(part.inlineData.data.length * 0.75) : 0;
			mediaTokens += Math.max(500, Math.ceil(bytes / 600));
		} else if (mime.startsWith('video/')) {
			mediaTokens += 4000;
		} else {
			mediaTokens += 500;
		}
	}

	return Math.ceil((textChars * tokensPerChar + mediaTokens) * outputFactor);
}

/** Пределы RPM/TPM для конкретной модели (включая модели вне списка разметки). */
function limitsFor(model) {
	if (model.startsWith('gemma-4')) {
		return { rpm: 30, tpm: 15_000 };
	}

	const info = modelInfo(model);
	return { rpm: info.rpm || 15, tpm: info.tpm || 250_000 };
}

/** Токены за последнюю минуту и предел активной модели — строкой для лога шага. */
export function tokensLine(model = activeModel(), apiKey = config.geminiKey) {
	const limit = limitsFor(model).tpm || 250_000;
	const spent = laneTokensAround(getLane(model, apiKey), Date.now());

	return `токенов за минуту: ${Math.round(spent / 1000)}К из ${Math.round(limit / 1000)}К`;
}

const DEFAULT_GEMINI_TIMEOUT_MS = 240_000;

async function call(path, options = {}, { apiKey = config.geminiKey, timeoutMs = DEFAULT_GEMINI_TIMEOUT_MS } = {}) {
	if (!apiKey) {
		throw new GeminiError('нет ключа: положите его в data/gemini-key.txt или в переменную GEMINI_API_KEY', 0, { fatal: true });
	}

	let response;
	let text;

	try {
		response = await fetch(buildGeminiUrl(path), {
			...options,
			headers: buildGeminiHeaders(apiKey, {
				'Content-Type': 'application/json',
				...options.headers,
			}),
			...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
		});

		text = await response.text();
	} catch (error) {
		if (isTransportError(error)) {
			error.transport = true;
			recordTransportFailure(error);
		}
		throw error;
	}

	if (!response.ok) {
		const err = parseGeminiError(response.status, text);
		if (err.transport) {
			recordTransportFailure(err);
		} else {
			recordTransportSuccess();
		}
		throw err;
	}

	recordTransportSuccess();

	return JSON.parse(text);
}

/**
 * Потоковый вызов `:streamGenerateContent?alt=sse`.
 *
 * Зачем вместо обычного `:generateContent`: тяжёлые thinking-модели вроде
 * gemini-4-hydrogen с поиском Google могут думать дольше 100–120 секунд до
 * первого байта готового JSON. При обычном запросе прокси/релей на Cloudflare
 * Workers не видит ни заголовков, ни тела и рубит соединение по таймауту
 * (HTTP 502: Bad Gateway: HTTP response timeout). Потоковый ответ начинает
 * приходить сразу и держит соединение живым, а мы собираем итоговый ответ
 * в тот же формат, отбрасывая промежуточные части мыслей (`part.thought`).
 */
async function callStream(path, options = {}, { apiKey = config.geminiKey, timeoutMs = DEFAULT_GEMINI_TIMEOUT_MS } = {}) {
	if (!apiKey) {
		throw new GeminiError('нет ключа: положите его в data/gemini-key.txt или в переменную GEMINI_API_KEY', 0, { fatal: true });
	}

	let response;

	try {
		response = await fetch(buildGeminiUrl(path), {
			...options,
			headers: buildGeminiHeaders(apiKey, {
				'Content-Type': 'application/json',
				Accept: 'text/event-stream',
				...options.headers,
			}),
			...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
		});
	} catch (error) {
		if (isTransportError(error)) {
			error.transport = true;
			recordTransportFailure(error);
		}
		throw error;
	}

	if (!response.ok) {
		let text = '';
		try {
			text = await response.text();
		} catch {
			// ignore
		}
		const err = parseGeminiError(response.status, text);
		if (err.transport) {
			recordTransportFailure(err);
		} else {
			recordTransportSuccess();
		}
		throw err;
	}

	recordTransportSuccess();

	if (!response.body) {
		return {};
	}

	const reader = response.body.getReader();
	const decoder = new TextDecoder('utf-8');
	let buffer = '';
	const parts = [];
	const webSearchQueries = [];
	const seenQueries = new Set();
	const urlMetadata = [];
	const seenUrls = new Set();
	let finishReason = null;
	let usageMetadata = null;
	let promptFeedback = null;

	const ingestChunk = rawJson => {
		const trimmed = rawJson.trim();
		if (!trimmed || trimmed === '[DONE]') {
			return;
		}
		let chunk;
		try {
			chunk = JSON.parse(trimmed);
		} catch {
			return;
		}
		if (chunk.usageMetadata) {
			usageMetadata = chunk.usageMetadata;
		}
		if (chunk.promptFeedback) {
			promptFeedback = chunk.promptFeedback;
		}
		const cand = chunk.candidates?.[0];
		if (!cand) {
			return;
		}
		if (cand.finishReason) {
			finishReason = cand.finishReason;
		}
		for (const part of cand.content?.parts ?? []) {
			if (part?.thought) {
				continue;
			}
			if (typeof part?.text === 'string' && part.text.length > 0) {
				parts.push({ text: part.text });
			}
		}
		for (const q of cand.groundingMetadata?.webSearchQueries ?? []) {
			if (q && !seenQueries.has(q)) {
				seenQueries.add(q);
				webSearchQueries.push(q);
			}
		}
		for (const item of cand.urlContextMetadata?.urlMetadata ?? []) {
			const u = item?.retrievedUrl;
			if (u && !seenUrls.has(u)) {
				seenUrls.add(u);
				urlMetadata.push(item);
			}
		}
	};

	let eventData = [];
	const flushEvent = () => {
		if (eventData.length > 0) {
			ingestChunk(eventData.join('\n'));
			eventData = [];
		}
	};

	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) {
				break;
			}
			buffer += decoder.decode(value, { stream: true });
			let nl;
			while ((nl = buffer.indexOf('\n')) !== -1) {
				const line = buffer.slice(0, nl).replace(/\r$/, '');
				buffer = buffer.slice(nl + 1);
				if (line === '') {
					flushEvent();
				} else if (line.startsWith('data:')) {
					eventData.push(line.slice(5).trimStart());
				}
			}
		}
		buffer += decoder.decode();
		if (buffer.trim()) {
			for (const line of buffer.split(/\r?\n/)) {
				if (line === '') {
					flushEvent();
				} else if (line.startsWith('data:')) {
					eventData.push(line.slice(5).trimStart());
				}
			}
		}
		flushEvent();
	} catch (error) {
		if (isTransportError(error)) {
			error.transport = true;
			recordTransportFailure(error);
		}
		throw error;
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// ignore
		}
	}

	return {
		candidates: [{
			content: { parts },
			...(finishReason ? { finishReason } : {}),
			...(webSearchQueries.length > 0 ? { groundingMetadata: { webSearchQueries } } : {}),
			...(urlMetadata.length > 0 ? { urlContextMetadata: { urlMetadata } } : {}),
		}],
		...(usageMetadata ? { usageMetadata } : {}),
		...(promptFeedback ? { promptFeedback } : {}),
	};
}

/** Список моделей, доступных ключу. */
export async function listModels({ apiKey = config.geminiKey } = {}) {
	const data = await call('models', {}, { apiKey });

	return (data.models ?? [])
		.filter(model => (model.supportedGenerationMethods ?? []).includes('generateContent'))
		.map(model => ({ name: model.name.replace(/^models\//, ''), title: model.displayName }));
}

/**
 * Как попросить модель думать.
 *
 * По умолчанию для ночной разметки — максимальный уровень (`high` у Gemini 3+,
 * `thinkingBudget: -1` у Gemini 2.x). Модерация и лёгкие задачи передают
 * `thinkingLevel: 'low'` (экономит токены и время ответа на пачках картинок)
 * или `thinkingLevel: false` (не слать `thinkingConfig`, например для Gemma).
 */
function thinkingConfig(model = activeModel(), level = 'high', { includeThoughts = false } = {}) {
	if (level === false || level === null || model.startsWith('gemma-')) {
		return null;
	}

	const version = Number.parseFloat(/gemini-(\d+(?:\.\d+)?)/.exec(model)?.[1] ?? '0');

	if (version >= 3) {
		return {
			thinkingLevel: level === 'none' ? 'minimal' : level,
			...(includeThoughts && level !== 'none' ? { includeThoughts: true } : {}),
		};
	}

	if (level === 'none' || level === 'low') {
		return { thinkingBudget: 0 };
	}

	return {
		thinkingBudget: -1,
		...(includeThoughts ? { includeThoughts: true } : {}),
	};
}

// ————— поиск и чтение страниц (для разметки тем) —————

let searchOff = searchRefused();
let browseOff = false;
let searchSchemaOff = false;

const grounded = search => Boolean(search) && config.geminiSearch !== false && !(searchOff && browseOff);

function groundingTools() {
	const tools = [];

	if (!searchOff) {
		tools.push({ googleSearch: {} });
	}

	if (!browseOff) {
		tools.push({ urlContext: {} });
	}

	return tools;
}

function groundingTrace(candidate) {
	const queries = candidate?.groundingMetadata?.webSearchQueries ?? [];
	const urls = (candidate?.urlContextMetadata?.urlMetadata ?? [])
		.filter(item => item.urlRetrievalStatus === 'URL_RETRIEVAL_STATUS_SUCCESS')
		.map(item => item.retrievedUrl);

	return [...queries, ...urls];
}

function parseLoose(text) {
	const clean = text.replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '').trim();

	try {
		return JSON.parse(clean);
	} catch {
		// попробуем вырезать из середины
	}

	const start = clean.search(/[[{]/);
	const end = Math.max(clean.lastIndexOf(']'), clean.lastIndexOf('}'));

	if (start === -1 || end <= start) {
		throw new GeminiError(`ответ не разобрать как JSON: ${clean.slice(0, 200)}`, 0);
	}

	return JSON.parse(clean.slice(start, end + 1));
}

/** Причина блокировки ответа фильтром безопасности (или null, если не заблокирован). */
function blockReasonOf(data) {
	if (data?.promptFeedback?.blockReason) {
		return data.promptFeedback.blockReason;
	}

	const reason = data?.candidates?.[0]?.finishReason;
	return BLOCK_FINISH_REASONS.has(reason) ? reason : null;
}

/**
 * Один запрос generateContent.
 *
 * Поддерживает как текстовый вызов индексатора (`ask(prompt, schema, options)`),
 * так и мультимодальные вызовы модерации (`options.parts`, `options.mediaResolution`,
 * `options.thinkingLevel`, `options.safety`, `options.allowBlock`, `options.apiKey`).
 */
async function askOnce(prompt, schema, options = {}) {
	const model = options.model || activeModel();
	const apiKey = options.apiKey !== undefined ? options.apiKey : config.geminiKey;
	const trackUsage = options.trackUsage ?? (apiKey === config.geminiKey);
	const search = grounded(options.search);
	const withSchema = Boolean(schema) && !(search && searchSchemaOff);
	const isGemma = model.startsWith('gemma-');
	const resolution = options.mediaResolution ?? 'default';

	let parts;

	if (Array.isArray(options.parts) && options.parts.length > 0) {
		parts = options.parts;
	} else {
		parts = [];

		for (const image of options.images ?? []) {
			parts.push({ inlineData: { mimeType: image.mimeType, data: image.data } });
		}

		parts.push({
			text: withSchema || options.rawText
				? prompt
				: `${prompt}\n\nОтветь одним только JSON — без пояснений до и после и без разметки \`\`\`.`,
		});
	}

	const useStream = options.stream ?? true;
	const think = options.withThinking
		? null
		: thinkingConfig(model, options.thinkingLevel ?? 'high', {
			includeThoughts: Boolean(useStream && options.withIncludeThoughts),
		});
	const safetySettings = Array.isArray(options.safetySettings)
		? options.safetySettings
		: (options.safety === 'none' && !isGemma ? SAFETY_NONE : null);

	const generationConfig = {
		temperature: options.temperature ?? 0,
		...(withSchema ? { responseMimeType: 'application/json', responseSchema: schema } : {}),
		...(think ? { thinkingConfig: think } : {}),
		...(!isGemma && resolution && resolution !== 'default'
			? { mediaResolution: `MEDIA_RESOLUTION_${String(resolution).toUpperCase()}` }
			: {}),
	};

	const body = {
		contents: [{ role: 'user', parts }],
		...(safetySettings ? { safetySettings } : {}),
		generationConfig,
		...(search ? { tools: groundingTools() } : {}),
	};

	const payload = JSON.stringify(body);
	const hasMedia = parts.some(part => Boolean(part?.inlineData || part?.fileData));
	const estimated = Number.isFinite(options.tokens) && options.tokens > 0
		? options.tokens
		: estimatePartsTokens(parts, {
			resolution,
			outputFactor: options.rawText ? 1.1 : 1.25,
		});

	const { rpm, tpm } = limitsFor(model);
	const slot = await takeLaneTurn(model, estimated, { apiKey, rpm, tpm });

	if (trackUsage) {
		noteRequest(model);
	}

	const started = Date.now();
	const data = useStream
		? await callStream(`models/${model}:streamGenerateContent?alt=sse`, {
			method: 'POST',
			body: payload,
		}, { apiKey, timeoutMs: options.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS })
		: await call(`models/${model}:generateContent`, {
			method: 'POST',
			body: payload,
		}, { apiKey, timeoutMs: options.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS });
	const ms = Date.now() - started;

	const usage = data.usageMetadata ?? {};
	const spent = Number(usage.totalTokenCount);

	if (Number.isFinite(spent) && spent > 0) {
		slot.tokens = spent;

		if (!hasMedia && payload.length > 0) {
			tokensPerChar = tokensPerChar * 0.8 + (spent / 1.25 / payload.length) * 0.2;
		}
	}

	const blocked = blockReasonOf(data);

	if (blocked && options.allowBlock) {
		return { blocked, usage, ms, queries: [] };
	}

	const candidate = data.candidates?.[0];
	const text = (candidate?.content?.parts ?? [])
		.filter(part => !part?.thought)
		.map(part => part.text ?? '')
		.join('');

	if (!text) {
		if (blocked) {
			throw new GeminiError(`заблокировано фильтром (${blocked})`, 0);
		}

		throw new GeminiError(`пустой ответ (${candidate?.finishReason ?? 'без причины'})`, 0);
	}

	if (options.rawText) {
		return { value: text, usage, ms, queries: groundingTrace(candidate) };
	}

	return {
		value: withSchema ? JSON.parse(text) : parseLoose(text),
		usage,
		ms,
		queries: groundingTrace(candidate),
	};
}

let allowThinkingOff = true;
let allowIncludeThoughts = true;

const MAX_QUOTA_WAIT_MS = 30_000;
const OVERLOAD_WAIT_MS = 15_000;
/** Лесенка пауз при полосе 503 high demand для фоновых задач (раздел 7.3). */
const LONG_OVERLOAD_WAITS_MS = [10_000, 25_000, 60_000, 120_000];

export async function ask(prompt, schema, options = {}) {
	const model = options.model || activeModel();
	const apiKey = options.apiKey !== undefined ? options.apiKey : config.geminiKey;
	const trackUsage = options.trackUsage ?? (apiKey === config.geminiKey);
	const maxRetries = options.retries
		?? (options.longOverloadRetry ? LONG_OVERLOAD_WAITS_MS.length + 1 : config.geminiRetries);
	const shouldAbort = () => Boolean(options.shouldStop?.() || abortCheck());
	let lastError = null;
	let overloadHits = 0;
	let transportHits = 0;

	for (let attempt = 1; attempt <= maxRetries; attempt++) {
		if (attempt > 1 && shouldAbort()) {
			break;
		}

		try {
			return await askOnce(prompt, schema, {
				...options,
				withThinking: options.thinkingLevel === undefined ? !allowThinkingOff : false,
				withIncludeThoughts: allowIncludeThoughts,
			});
		} catch (error) {
			lastError = error;

			if (isTransportError(error)) {
				error.transport = true;
				transportHits++;

				// При сетевом таймауте/обрыве прокси не крутим больше 2 попыток и
				// немедленно выходим, если истёк общий бюджет времени запуска
				if (shouldAbort() || transportHits >= 2 || attempt >= maxRetries) {
					throw error;
				}

				await sleep(Math.min(config.geminiDelayMs * attempt * 2, 10_000));
				continue;
			}

			if ((error.status === 400 || error.status === 429) && grounded(options.search)) {
				if (!searchOff) {
					searchOff = true;
					noteSearchRefused();
					attempt--;
					continue;
				}

				if (error.status === 400 && !searchSchemaOff && schema) {
					searchSchemaOff = true;
					attempt--;
					continue;
				}

				if (error.status === 400) {
					browseOff = true;
					attempt--;
					continue;
				}
			}

			if (allowIncludeThoughts && error.status === 400 && /includeThoughts|include_thoughts|thinking/i.test(String(error.message ?? ''))) {
				allowIncludeThoughts = false;
				attempt--;
				continue;
			}

			if (options.thinkingLevel === undefined && allowThinkingOff && error.status === 400) {
				allowThinkingOff = false;
				attempt--;
				continue;
			}

			if (error.status === 400 || error.status === 401 || error.status === 403 || error.status === 404) {
				if (trackUsage && /no longer available|is not found|not supported|has been deprecated/i.test(error.message)) {
					noteUnavailable(model, error.message);
				}

				error.fatal = true;
				throw error;
			}

			if (error.status === 429) {
				if (error.quota) {
					if (trackUsage) {
						noteQuotaHit(model, error.dayLimit);
					}

					error.fatal = true;
					throw error;
				}

				const wait = Math.min(error.retryAfterMs ?? config.geminiDelayMs * attempt * 4, MAX_QUOTA_WAIT_MS);
				holdLaneBack(model, wait, apiKey);

				if (attempt < maxRetries && !shouldAbort()) {
					await sleep(wait);
					continue;
				}

				if (trackUsage) {
					noteQuotaHit(model);
				}

				error.fatal = true;
				error.quota = true;
				throw error;
			}

			if (isOverloadedError(error)) {
				error.overloaded = true;
				overloadHits++;

				if (attempt < maxRetries && !shouldAbort()) {
					const wait = options.longOverloadRetry
						? LONG_OVERLOAD_WAITS_MS[Math.min(overloadHits - 1, LONG_OVERLOAD_WAITS_MS.length - 1)]
						: OVERLOAD_WAIT_MS * attempt;
					await sleep(wait);
				}

				continue;
			}

			if (attempt < maxRetries && !shouldAbort()) {
				await sleep(config.geminiDelayMs * attempt * 2);
			}
		}
	}

	throw lastError;
}
