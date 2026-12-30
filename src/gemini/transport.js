// Общий транспорт для всех конечных точек Gemini REST API: прокси, ключ,
// разбор ошибок (429/503/RetryInfo/QuotaFailure) и минутные очереди по моделям.
//
// Вынесено из src/gemini/api.js, чтобы api.js, decisions.js, embeddings.js
// и transcribe.js делили одну логику доставки и раздельные очереди RPM/TPM
// по паре «ключ × модель», не дублируя код и не переваливая за 600 строк.
// Только Node (в cf/src/** не импортируется).

import { config } from '../config.js';

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Безопасная доля минутного лимита TPM (запас на погрешность оценки). */
export const DEFAULT_TOKEN_BUDGET = 0.85;

/**
 * Единая ошибка Gemini API. Поля совпадают с тем, что ожидают индексатор
 * (fatal, quota, overloaded, retryAfterMs, dayLimit) и новые модули доставки.
 */
export class GeminiError extends Error {
	constructor(message, status, options = {}) {
		super(message);
		this.name = 'GeminiError';
		this.status = status;
		this.fatal = options.fatal ?? false;
		this.quota = options.quota ?? false;
		this.overloaded = options.overloaded ?? false;
		this.transport = options.transport ?? false;
		this.retryAfterMs = options.retryAfterMs ?? null;
		this.dayLimit = options.dayLimit ?? null;
	}
}

/** Итоговый URL запроса с учётом cf/outbound-relay прокси (для VPS в РФ). */
export function buildGeminiUrl(path, { baseUrl = config.geminiEndpoint } = {}) {
	const cleanPath = String(path).replace(/^\/+/, '');
	const targetUrl = `${baseUrl.replace(/\/+$/, '')}/${cleanPath}`;

	return config.geminiProxyUrl
		? `${config.geminiProxyUrl}?url=${encodeURIComponent(targetUrl)}`
		: targetUrl;
}

/** Заголовки запроса к Gemini (или через relay). */
export function buildGeminiHeaders(apiKey, extra = null) {
	return {
		'x-goog-api-key': apiKey,
		...(config.geminiProxyUrl && config.geminiProxySecret
			? { 'X-Relay-Secret': config.geminiProxySecret }
			: null),
		...extra,
	};
}

/**
 * Короткая метка ключа для разделения очередей разных проектов Google
 * (например, основной ключ разметки и GEMINI_MOD_KEY не делят RPM/TPM).
 */
export function keyTagOf(apiKey) {
	if (!apiKey) {
		return 'none';
	}

	if (apiKey === config.geminiKey) {
		return 'main';
	}

	if (apiKey === config.geminiModKey) {
		return 'mod';
	}

	return `k_${apiKey.slice(-6)}`;
}

/** Сколько миллисекунд Google просит подождать в RetryInfo или тексте отказа. */
export function retryDelayFrom(error) {
	for (const detail of error?.details ?? []) {
		const delay = /^(\d+(?:\.\d+)?)s$/.exec(String(detail.retryDelay ?? ''));

		if (delay) {
			return Math.round(Number(delay[1]) * 1000);
		}
	}

	const msg = String(error?.message ?? '');
	const hm = /retry\s+in\s+(?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)s/i.exec(msg);

	if (hm) {
		const h = Number(hm[1] || 0);
		const m = Number(hm[2] || 0);
		const s = Number(hm[3] || 0);
		return Math.round((h * 3600 + m * 60 + s) * 1000);
	}

	return null;
}

/**
 * Разбирает QuotaFailure из ответа 429: минутный лимит или суточный (perDay)
 * и точное число суточного предела (dayLimit), если Google его назвал.
 */
export function quotaFailureFrom(error) {
	let perDay = false;
	let dayLimit = null;

	for (const detail of error?.details ?? []) {
		for (const violation of detail.violations ?? []) {
			const id = String(violation.quotaId ?? '') + String(violation.quotaMetric ?? '');
			const value = Number(violation.quotaValue);

			if (/per_?day/i.test(id)) {
				perDay = true;

				if (Number.isFinite(value) && value > 0) {
					dayLimit = value;
				}
			}
		}
	}

	if (!perDay && /per\s+day|daily\s+limit/i.test(String(error?.message ?? ''))) {
		perDay = true;
	}

	return { perDay, dayLimit };
}

/** Отказ «модель перегружена» (503 UNAVAILABLE / high demand), но не ошибка прокси/релея. */
export function isOverloadedError(error) {
	if (error?.transport === true) {
		return false;
	}
	return error?.status === 503 || /high demand|overloaded|UNAVAILABLE/i.test(String(error?.message ?? ''));
}

const TRANSPORT_ERROR_CODES = new Set([
	'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNREFUSED', 'EHOSTUNREACH',
	'ENETUNREACH', 'EPIPE', 'EAI_AGAIN',
	'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);

/** Сетевая ошибка или таймаут транспорта (прокси/соединение), а не ответ API Gemini. */
export function isTransportError(error) {
	if (!error) {
		return false;
	}

	if (error.transport === true) {
		return true;
	}

	if (typeof error.status === 'number' && error.status > 0) {
		return false;
	}

	if (error.name === 'TimeoutError' || error.name === 'AbortError') {
		return true;
	}

	const code = error.code ?? error.cause?.code ?? '';
	if (code && TRANSPORT_ERROR_CODES.has(String(code))) {
		return true;
	}

	return /fetch failed|aborted due to timeout|timed out|socket hang up|terminated|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EHOSTUNREACH/i
		.test(String(error.message ?? ''));
}

let transportErrorStreak = 0;
let lastTransportErrorMessage = '';

/** Сбросить серию сетевых ошибок при любом полученном HTTP-ответе API. */
export function recordTransportSuccess() {
	transportErrorStreak = 0;
	lastTransportErrorMessage = '';
}

/** Зафиксировать транспортный отказ (таймаут / обрыв соединения до ответа API). */
export function recordTransportFailure(error) {
	transportErrorStreak++;
	lastTransportErrorMessage = String(error?.message ?? error ?? 'сетевая ошибка').slice(0, 180);
	return transportErrorStreak;
}

export function getTransportErrorStreak() {
	return transportErrorStreak;
}

export function getLastTransportError() {
	return lastTransportErrorMessage;
}

/** Разобрать неуспешный HTTP-ответ Gemini в GeminiError. */
export function parseGeminiError(status, text) {
	const raw = String(text ?? '');
	let message = raw.slice(0, 300);
	let retryAfterMs = null;
	let quota = { perDay: false, dayLimit: null };
	let isJson = false;

	try {
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === 'object') {
			isJson = true;
			const errObj = parsed?.error ?? parsed;
			message = errObj?.message ?? message;
			retryAfterMs = retryDelayFrom(errObj);
			quota = quotaFailureFrom(errObj);
		}
	} catch {
		// не JSON — вероятнее всего HTML/текст от прокси/релея (Render, CF, Fastly)
	}

	const isHtmlOrProxyError = !isJson && (
		/^\s*</.test(raw)
		|| /service suspended|bad gateway|gateway time-?out|error code:\s*5\d\d/i.test(raw)
		|| (Boolean(config.geminiProxyUrl) && status >= 500)
	);

	if (isHtmlOrProxyError) {
		const titleMatch = /<title[^>]*>([^<]+)<\/title>/i.exec(raw);
		const summary = (titleMatch?.[1] || raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 120);
		return new GeminiError(
			`прокси/релей недоступен (HTTP ${status}${summary ? `: ${summary}` : ''})`,
			status,
			{ transport: true, overloaded: false },
		);
	}

	return new GeminiError(message, status, {
		retryAfterMs,
		quota: quota.perDay,
		dayLimit: quota.dayLimit,
		overloaded: status === 503 || /high demand|overloaded|UNAVAILABLE/i.test(message),
	});
}

// ————— раздельные очереди по паре «ключ × модель» —————

const lanes = new Map();

/** Состояние минутной очереди (RPM + TPM) для пары ключ × модель. */
export function getLane(model, apiKey = config.geminiKey) {
	const key = `${keyTagOf(apiKey)}:${model}`;

	if (!lanes.has(key)) {
		lanes.set(key, {
			nextSlot: 0,
			tokenLog: [],
			requests: 0,
			deadReason: null,
			coolUntil: 0,
		});
	}

	return lanes.get(key);
}

/** Сколько токенов потрачено в этой очереди за последнюю минуту до момента at. */
export function laneTokensAround(lane, at = Date.now()) {
	let sum = 0;

	for (const entry of lane.tokenLog) {
		if (entry.at > at - 60_000) {
			sum += entry.tokens;
		}
	}

	return sum;
}

/**
 * Занимает ближайшее свободное окошко в очереди модели с учётом обоих пределов:
 * запросов в минуту (rpm) и токенов в минуту (tpm * budgetRatio).
 *
 * Возвращает запись слота, в которую после ответа кладётся реальный расход
 * токенов (`slot.tokens = actual`).
 */
export async function takeLaneTurn(model, tokens, {
	apiKey = config.geminiKey,
	rpm = 15,
	tpm = 250_000,
	budgetRatio = DEFAULT_TOKEN_BUDGET,
	minGapMs = config.geminiMinGapMs,
} = {}) {
	const lane = getLane(model, apiKey);
	const perMinute = Math.max(1, Number(rpm) || 10);
	const gap = Math.max(minGapMs, Math.ceil(60_000 / perMinute));
	const budget = Math.max(1000, (Number(tpm) || 250_000) * budgetRatio);
	const now = Date.now();

	let at = Math.max(now, lane.nextSlot);

	while (laneTokensAround(lane, at) + tokens > budget) {
		const oldest = lane.tokenLog
			.filter(entry => entry.at > at - 60_000)
			.reduce((first, entry) => (entry.at < first.at ? entry : first), { at });

		if (oldest.at >= at) {
			break;
		}

		at = oldest.at + 60_001;
	}

	lane.nextSlot = at + gap;
	lane.requests++;

	const entry = { at, tokens };
	lane.tokenLog.push(entry);

	while (lane.tokenLog.length > 0 && lane.tokenLog[0].at <= at - 60_000) {
		lane.tokenLog.shift();
	}

	if (at > now) {
		await sleep(at - now);
	}

	return entry;
}

/** Отодвинуть очередь конкретной модели после минутного 429. */
export function holdLaneBack(model, ms, apiKey = config.geminiKey) {
	const lane = getLane(model, apiKey);
	lane.nextSlot = Math.max(lane.nextSlot, Date.now() + ms);
}

/** Отметить модель исчерпанной на сутки для данного ключа. */
export function markLaneDead(model, reason, apiKey = config.geminiKey) {
	const lane = getLane(model, apiKey);
	lane.deadReason = String(reason ?? 'кончилась суточная квота').slice(0, 200);
}

export function laneDeadReason(model, apiKey = config.geminiKey) {
	return getLane(model, apiKey).deadReason;
}

export function laneRequestsMade(model, apiKey = config.geminiKey) {
	return getLane(model, apiKey).requests;
}

/** Временно охладить перегруженную модель (503 high demand), чтобы переключиться на запасную. */
export function coolLane(model, ms, apiKey = config.geminiKey) {
	const lane = getLane(model, apiKey);
	lane.coolUntil = Math.max(lane.coolUntil || 0, Date.now() + ms);
}

export function isLaneCooling(model, apiKey = config.geminiKey) {
	return (getLane(model, apiKey).coolUntil || 0) > Date.now();
}
