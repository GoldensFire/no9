// Распознавание речи через Gemini ASR (`gemini-transcribe-1` и `gemini-3.5-transcribe`)
// + загрузка крупных файлов через Gemini Files API (TTL 48 ч, бесплатно до 2 ГБ).
//
// Для коротких склеек (< 8 МБ) аудио отправляется inlineData одним запросом;
// для более тяжёлых файлов сначала загружается через Files API, а после ответа
// удаляется. Основная модель — `gemini-transcribe-1` (~1000 RPD, ~100K TPM,
// окно 1M токенов); `gemini-3.5-transcribe` оставлена запасной (20 RPD).
//
// Только Node (в cf/src/** не импортируется).

import { config } from '../config.js';
import {
	buildGeminiHeaders, buildGeminiUrl, holdLaneBack, isOverloadedError,
	laneDeadReason, laneRequestsMade, markLaneDead, parseGeminiError,
	recordTransportFailure, recordTransportSuccess, sleep, takeLaneTurn,
} from './transport.js';

export const TRANSCRIBE_MODEL = 'gemini-transcribe-1';
export const TRANSCRIBE_FALLBACK = 'gemini-3.5-transcribe';

/** Порог переключения с inlineData на Gemini Files API (8 МБ сырого аудио). */
export const INLINE_AUDIO_LIMIT_BYTES = 8 * 1024 * 1024;

const UPLOAD_BASE = 'https://generativelanguage.googleapis.com/upload/v1beta';

const SAFETY_NONE = [
	'HARM_CATEGORY_HARASSMENT',
	'HARM_CATEGORY_HATE_SPEECH',
	'HARM_CATEGORY_SEXUALLY_EXPLICIT',
	'HARM_CATEGORY_DANGEROUS_CONTENT',
].map(category => ({ category, threshold: 'BLOCK_NONE' }));

const BLOCK_REASONS = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII']);

function limitsFor(model) {
	if (model === TRANSCRIBE_FALLBACK) {
		return { rpm: 5, tpm: 50_000, budgetRatio: 0.82, minGapMs: 12_500 };
	}

	return { rpm: 60, tpm: 100_000, budgetRatio: 0.82, minGapMs: 1_200 };
}

export const transcribeRequestsMade = (model = TRANSCRIBE_MODEL, apiKey = config.geminiModKey) =>
	laneRequestsMade(model, apiKey);

export const isTranscribeDead = (model = TRANSCRIBE_MODEL, apiKey = config.geminiModKey) =>
	Boolean(laneDeadReason(model, apiKey));

/**
 * Загрузить бинарный файл в Gemini Files API (resumable upload, 2 шага).
 *
 * @param {Buffer} buffer
 * @param {{mimeType: string, displayName?: string, apiKey: string, timeoutMs?: number}} options
 * @returns {Promise<{name: string, uri: string, mimeType: string}>}
 */
export async function uploadGeminiFile(buffer, {
	mimeType,
	displayName = 'audio',
	apiKey,
	timeoutMs = 120_000,
}) {
	if (!apiKey) {
		throw new Error('нет ключа Gemini для Files API');
	}

	const startUrl = buildGeminiUrl('files', { baseUrl: UPLOAD_BASE });
	const startRes = await fetch(startUrl, {
		method: 'POST',
		headers: buildGeminiHeaders(apiKey, {
			'Content-Type': 'application/json',
			'X-Goog-Upload-Protocol': 'resumable',
			'X-Goog-Upload-Command': 'start',
			'X-Goog-Upload-Header-Content-Length': String(buffer.length),
			'X-Goog-Upload-Header-Content-Type': mimeType,
		}),
		body: JSON.stringify({ file: { display_name: displayName } }),
		signal: AbortSignal.timeout(30_000),
	});

	if (!startRes.ok) {
		throw parseGeminiError(startRes.status, await startRes.text());
	}

	const uploadUrlRaw = startRes.headers.get('x-goog-upload-url');

	if (!uploadUrlRaw) {
		throw new Error('Files API не вернул заголовок x-goog-upload-url');
	}

	const uploadUrl = config.geminiProxyUrl
		? `${config.geminiProxyUrl}?url=${encodeURIComponent(uploadUrlRaw)}`
		: uploadUrlRaw;

	const putRes = await fetch(uploadUrl, {
		method: 'POST',
		headers: {
			'Content-Length': String(buffer.length),
			'X-Goog-Upload-Offset': '0',
			'X-Goog-Upload-Command': 'upload, finalize',
			...(config.geminiProxyUrl && config.geminiProxySecret
				? { 'X-Relay-Secret': config.geminiProxySecret }
				: null),
		},
		body: buffer,
		signal: AbortSignal.timeout(timeoutMs),
	});

	const putText = await putRes.text();

	if (!putRes.ok) {
		throw parseGeminiError(putRes.status, putText);
	}

	const parsed = JSON.parse(putText);
	const file = parsed?.file ?? parsed;

	if (!file?.uri || !file?.name) {
		throw new Error('Files API вернул неполное описание файла');
	}

	// Дожидаемся состояния ACTIVE (аудио обычно готово мгновенно, но иногда пару секунд)
	if (file.state && file.state !== 'ACTIVE') {
		for (let i = 0; i < 15; i++) {
			await sleep(2_000);
			const poll = await fetch(buildGeminiUrl(file.name), {
				headers: buildGeminiHeaders(apiKey),
				signal: AbortSignal.timeout(15_000),
			});

			if (poll.ok) {
				const info = await poll.json();
				const state = info?.state ?? info?.file?.state;

				if (state === 'ACTIVE') {
					break;
				}

				if (state === 'FAILED') {
					throw new Error('Files API: обработка файла завершилась ошибкой');
				}
			}
		}
	}

	return { name: file.name, uri: file.uri, mimeType: file.mimeType || mimeType };
}

/** Удалить временный файл из Gemini Files API (ошибки глотаются, файл сам истечёт за 48 ч). */
export async function deleteGeminiFile(fileName, apiKey) {
	if (!fileName || !apiKey) {
		return;
	}

	try {
		await fetch(buildGeminiUrl(fileName), {
			method: 'DELETE',
			headers: buildGeminiHeaders(apiKey),
			signal: AbortSignal.timeout(15_000),
		});
	} catch {
		// не критично — TTL у Files API 48 часов
	}
}

const DEFAULT_PROMPT = 'Транскрибируй всю слышимую речь (русский и английский) дословно, без цензуры и без пересказа. Если речи нет (только музыка или шум), верни пустую строку.';

/**
 * Распознать речь в аудиофайле (Buffer) через `gemini-transcribe-1`.
 *
 * @param {Buffer} buffer аудио (обычно mono 16 kHz mp3/ogg/opus/wav)
 * @param {{mimeType?: string, model?: string, apiKey?: string, prompt?: string, durationSec?: number, timeoutMs?: number, retries?: number, onRequest?: (info: object) => void}} [options]
 * @returns {Promise<{text?: string, blocked?: string, quota?: boolean, error?: string, usage?: object, ms: number}>}
 */
export async function transcribeAudio(buffer, options = {}) {
	const model = options.model ?? TRANSCRIBE_MODEL;
	const mimeType = options.mimeType ?? 'audio/mpeg';
	const apiKey = options.apiKey !== undefined ? options.apiKey : config.geminiModKey;
	const timeoutMs = options.timeoutMs ?? 90_000;
	const maxRetries = options.retries ?? 4;

	if (!apiKey) {
		return { error: 'нет ключа Gemini для Transcribe API', ms: 0 };
	}

	if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
		return { text: '', ms: 0 };
	}

	const dead = laneDeadReason(model, apiKey);

	if (dead) {
		return { quota: true, error: dead, ms: 0 };
	}

	// ~32 токена/секунду аудио по документации Gemini (или ~1 токен на 600 байт mp3 48 kbps)
	const estimated = Number.isFinite(options.durationSec) && options.durationSec > 0
		? Math.max(300, Math.ceil(options.durationSec * 36 + 200))
		: Math.max(300, Math.ceil(buffer.length / 500 + 200));

	let uploaded = null;
	let audioPart;

	try {
		if (buffer.length > INLINE_AUDIO_LIMIT_BYTES) {
			uploaded = await uploadGeminiFile(buffer, { mimeType, apiKey, timeoutMs });
			audioPart = { fileData: { mimeType: uploaded.mimeType, fileUri: uploaded.uri } };
		} else {
			audioPart = { inlineData: { mimeType, data: buffer.toString('base64') } };
		}

		const body = JSON.stringify({
			contents: [{
				role: 'user',
				parts: [
					audioPart,
					{ text: options.prompt ?? DEFAULT_PROMPT },
				],
			}],
			safetySettings: SAFETY_NONE,
			generationConfig: { temperature: 0 },
		});

		const url = buildGeminiUrl(`models/${model}:generateContent`);
		const headers = buildGeminiHeaders(apiKey, { 'Content-Type': 'application/json' });
		const limits = limitsFor(model);

		for (let attempt = 1; attempt <= maxRetries; attempt++) {
			const slot = await takeLaneTurn(model, estimated, { apiKey, ...limits });
			const started = Date.now();
			let response;
			let rawText;

			try {
				response = await fetch(url, {
					method: 'POST',
					headers,
					body,
					signal: AbortSignal.timeout(timeoutMs),
				});
				rawText = await response.text();
				recordTransportSuccess();
			} catch (error) {
				const ms = Date.now() - started;
				recordTransportFailure(error);

				if (attempt >= Math.min(2, maxRetries)) {
					return { error: `сеть: ${error.message}`, transport: true, ms };
				}

				await sleep(3_000 * attempt);
				continue;
			}

			const ms = Date.now() - started;

			if (response.status === 429) {
				const err = parseGeminiError(response.status, rawText);

				if (err.quota || attempt >= maxRetries) {
					markLaneDead(model, err.message, apiKey);
					options.onRequest?.({ model, tokens: 0, quotaHit: true });
					return { quota: true, error: err.message, ms };
				}

				const wait = Math.min(62_000, (err.retryAfterMs ?? 20_000) + 500);
				holdLaneBack(model, wait, apiKey);
				await sleep(wait);
				continue;
			}

			if (!response.ok) {
				const err = parseGeminiError(response.status, rawText);

				if ((response.status >= 500 || isOverloadedError(err)) && attempt < maxRetries) {
					await sleep(Math.min(45_000, 8_000 * attempt));
					continue;
				}

				return { error: `${response.status}: ${err.message}`, ms };
			}

			const data = JSON.parse(rawText);
			const usage = data.usageMetadata ?? {};

			if (Number.isFinite(usage.totalTokenCount) && usage.totalTokenCount > 0) {
				slot.tokens = usage.totalTokenCount;
			}

			options.onRequest?.({ model, tokens: usage.totalTokenCount || estimated });

			const candidate = data.candidates?.[0];
			const blocked = data.promptFeedback?.blockReason
				?? (BLOCK_REASONS.has(candidate?.finishReason) ? candidate.finishReason : null);

			if (blocked) {
				return { blocked, usage, ms };
			}

			const text = (candidate?.content?.parts ?? []).map(part => part.text ?? '').join('').trim();
			return { text, usage, ms };
		}

		return { error: 'исчерпаны попытки Transcribe API', ms: 0 };
	} finally {
		if (uploaded) {
			await deleteGeminiFile(uploaded.name, apiKey);
		}
	}
}
