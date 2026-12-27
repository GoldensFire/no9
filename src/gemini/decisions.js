// Доставка Decisions API (POST /v1beta/decisions): gemini-decision-2 / gemini-decision-1.
//
// Один проход, 0 выходных токенов, откалиброванные вероятности 0..1 на закрытые
// вопросы (`choice`, `noul`, `score`). Лимиты Free Tier (16.12.2026):
// 200 RPM, 50K TPM, 10K RPD. Узкое место — именно 50K TPM, поэтому очередь
// берёт рабочий бюджет 82 % (41K TPM) на пару «ключ × модель».
//
// Только Node (в cf/src/** не импортируется).

import { config } from '../config.js';
import {
	buildGeminiHeaders, buildGeminiUrl, holdLaneBack, isOverloadedError,
	laneDeadReason, laneRequestsMade, markLaneDead, parseGeminiError,
	recordTransportFailure, recordTransportSuccess, sleep, takeLaneTurn,
} from './transport.js';

export const DECISION_MODEL = 'gemini-decision-2';
export const DECISION_FALLBACK = 'gemini-decision-1';

const LIMITS = {
	rpm: 200,
	tpm: 50_000,
	budgetRatio: 0.82,
	minGapMs: 350,
};

const IMAGE_TOKENS = {
	low: 280,
	medium: 540,
	default: 1120,
	high: 1120,
};

const OVERLOAD_WAITS_MS = [8_000, 20_000, 45_000, 90_000];

export const isDecisionModel = model => String(model ?? '').startsWith('gemini-decision-');

export const decisionRequestsMade = (model = DECISION_MODEL, apiKey = config.geminiModKey) =>
	laneRequestsMade(model, apiKey);

export const isDecisionDead = (model = DECISION_MODEL, apiKey = config.geminiModKey) =>
	Boolean(laneDeadReason(model, apiKey));

/** Элемент картинки для массива `input` Decisions API. */
export function decisionImageInput(jpeg, resolution = 'low') {
	return {
		type: 'image',
		data: Buffer.isBuffer(jpeg) ? jpeg.toString('base64') : String(jpeg),
		mime_type: 'image/jpeg',
		...(resolution && resolution !== 'default' ? { resolution } : {}),
	};
}

/** Оценка входных токенов для payload Decisions API (0 выходных токенов). */
export function estimateDecisionTokens(payload) {
	let textChars = 0;
	let mediaTokens = 0;

	for (const item of payload?.input ?? []) {
		if (item?.type === 'text') {
			textChars += String(item.text ?? '').length;
		} else if (item?.type === 'image') {
			mediaTokens += IMAGE_TOKENS[item.resolution ?? 'default'] ?? IMAGE_TOKENS.default;
		} else {
			mediaTokens += 1000;
		}
	}

	for (const question of Object.values(payload?.questions ?? {})) {
		textChars += String(question?.instructions ?? '').length;

		if (question?.criteria && typeof question.criteria === 'object') {
			for (const value of Object.values(question.criteria)) {
				textChars += String(value ?? '').length + 12;
			}
		}
	}

	return Math.max(200, Math.ceil(textChars * 0.45 + mediaTokens));
}

/**
 * Один вызов POST /v1beta/decisions с очередью RPM/TPM, прокси, ретраями 429/503
 * и различением блокировки фильтром безопасности (`400 Input blocked`).
 *
 * @param {string} model
 * @param {{input: object[], questions: Record<string, object>}} payload
 * @param {{apiKey?: string, tokens?: number, timeoutMs?: number, retries?: number, onRequest?: (info: object) => void}} [options]
 * @returns {Promise<{value?: Record<string, any>, blocked?: string, quota?: boolean, error?: string, usage?: object, ms: number}>}
 */
export async function callDecisions(model, payload, options = {}) {
	const apiKey = options.apiKey !== undefined ? options.apiKey : config.geminiKey;

	if (!apiKey) {
		return { error: 'нет ключа Gemini для Decisions API', ms: 0 };
	}

	const dead = laneDeadReason(model, apiKey);

	if (dead) {
		return { quota: true, error: dead, ms: 0 };
	}

	const estimated = Number.isFinite(options.tokens) && options.tokens > 0
		? options.tokens
		: estimateDecisionTokens(payload);
	const timeoutMs = options.timeoutMs ?? 60_000;
	const maxRetries = options.retries ?? 5;
	const url = buildGeminiUrl('decisions');
	const headers = buildGeminiHeaders(apiKey, { 'Content-Type': 'application/json' });
	const body = JSON.stringify({ model, ...payload });
	let overloadHits = 0;

	for (let attempt = 1; attempt <= maxRetries; attempt++) {
		const slot = await takeLaneTurn(model, estimated, { apiKey, ...LIMITS });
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

			// Decisions API не принимает safety_settings и режет жёсткий контент
			// ответом 400 «Input blocked» — для модерации это находка, не ошибка.
			if (/safety|prohibited|blocked/i.test(err.message)) {
				options.onRequest?.({ model, tokens: estimated, blocked: true });
				return { blocked: err.message, ms };
			}

			if ((response.status >= 500 || isOverloadedError(err)) && attempt < maxRetries) {
				overloadHits++;
				const wait = OVERLOAD_WAITS_MS[Math.min(overloadHits - 1, OVERLOAD_WAITS_MS.length - 1)];
				await sleep(wait);
				continue;
			}

			return { error: `${response.status}: ${err.message}`, ms };
		}

		let data;

		try {
			data = JSON.parse(rawText);
		} catch {
			if (attempt < 2) {
				continue;
			}

			return { error: `ответ Decisions не разобрать: ${rawText.slice(0, 120)}`, ms };
		}

		const inputTokens = data.usage?.total_input_tokens ?? data.usage?.total_tokens ?? null;
		const totalTokens = data.usage?.total_tokens ?? inputTokens ?? null;
		const usage = {
			promptTokenCount: inputTokens,
			totalTokenCount: totalTokens,
			thoughtsTokenCount: 0,
		};

		if (Number.isFinite(totalTokens) && totalTokens > 0) {
			slot.tokens = totalTokens;
		}

		options.onRequest?.({ model, tokens: totalTokens || estimated });
		return { value: data.answers ?? {}, usage, ms };
	}

	return { error: 'исчерпаны попытки Decisions API', ms: 0 };
}
