// Мультимодальные эмбеддинги через Gemini `batchEmbedContents`:
// gemini-embedding-2 (текст, картинки, аудио, видео) и gemini-embedding-001 (текст).
//
// Отдельно от src/gemini/embed.js (тот привязан к pack_embeddings и текстам карточек
// для scripts/build-embeddings.js). Этот модуль — общий транспорт батчей для
// мультимодального плагиата (шаг М5б), поиска похожих и любых частей `parts`.
// Лимиты Free Tier (16.12.2026): 100 RPM, 30K TPM, 1K RPD.
//
// Только Node (в cf/src/** не импортируется).

import { config } from '../config.js';
import {
	buildGeminiHeaders, buildGeminiUrl, holdLaneBack, isOverloadedError,
	laneDeadReason, laneRequestsMade, markLaneDead, parseGeminiError,
	recordTransportFailure, recordTransportSuccess, sleep, takeLaneTurn,
} from './transport.js';

export const EMBEDDING_MODEL = 'gemini-embedding-2';
export const EMBEDDING_TEXT_FALLBACK = 'gemini-embedding-001';
export const DEFAULT_EMBEDDING_DIM = 256;

const LIMITS = {
	rpm: 100,
	tpm: 30_000,
	budgetRatio: 0.8,
	minGapMs: 650,
};

export const embeddingRequestsMade = (model = EMBEDDING_MODEL, apiKey = config.geminiKey) =>
	laneRequestsMade(model, apiKey);

export const isEmbeddingDead = (model = EMBEDDING_MODEL, apiKey = config.geminiKey) =>
	Boolean(laneDeadReason(model, apiKey));

/** L2-нормализация и квантование Float32 → Int8 (256 байт на вектор). */
export function quantizeEmbedding(values, dim = DEFAULT_EMBEDDING_DIM) {
	if (!Array.isArray(values) || values.length !== dim) {
		throw new Error(`ожидался вектор длины ${dim}, получено ${values?.length ?? 0}`);
	}

	let norm = 0;

	for (let i = 0; i < dim; i++) {
		const v = Number(values[i]) || 0;
		norm += v * v;
	}

	norm = Math.sqrt(norm) || 1;

	const out = new Uint8Array(dim);

	for (let i = 0; i < dim; i++) {
		const scaled = Math.round(((Number(values[i]) || 0) / norm) * 127);
		out[i] = Math.max(-127, Math.min(127, scaled)) & 0xff;
	}

	return out;
}

/** Косинусное сходство двух int8-квантованных L2-нормированных векторов. */
export function cosineInt8(a, b) {
	const len = Math.min(a.length, b.length);
	let dot = 0;
	let na = 0;
	let nb = 0;

	for (let i = 0; i < len; i++) {
		const va = a[i] > 127 ? a[i] - 256 : a[i];
		const vb = b[i] > 127 ? b[i] - 256 : b[i];
		dot += va * vb;
		na += va * va;
		nb += vb * vb;
	}

	const denom = Math.sqrt(na * nb);
	return denom > 0 ? dot / denom : 0;
}

/** Оценка токенов пачки эмбеддингов (каждый текст + картинка). */
function estimateEmbedTokens(items) {
	let tokens = 0;

	for (const item of items) {
		const parts = Array.isArray(item?.parts) ? item.parts : [{ text: String(item ?? '') }];

		for (const part of parts) {
			if (typeof part?.text === 'string') {
				tokens += Math.max(8, Math.ceil(part.text.length * 0.45));
			} else if (part?.inlineData) {
				tokens += 300;
			} else {
				tokens += 200;
			}
		}
	}

	return Math.max(50, tokens);
}

/**
 * Получить пачку эмбеддингов через `batchEmbedContents` (текст, картинки или смешанные parts).
 *
 * @param {Array<string | {parts: object[], taskType?: string}>} items до 100 элементов
 * @param {{model?: string, dim?: number, taskType?: string, apiKey?: string, quantize?: boolean, timeoutMs?: number, retries?: number}} [options]
 * @returns {Promise<{vectors?: Array<Uint8Array|number[]>, quota?: boolean, error?: string, ms: number}>}
 */
export async function embedItems(items, options = {}) {
	const model = options.model ?? EMBEDDING_MODEL;
	const dim = options.dim ?? DEFAULT_EMBEDDING_DIM;
	const apiKey = options.apiKey !== undefined ? options.apiKey : config.geminiKey;
	const quantize = options.quantize ?? true;
	const maxRetries = options.retries ?? 4;
	const timeoutMs = options.timeoutMs ?? 60_000;

	if (!apiKey) {
		return { error: 'нет ключа Gemini для Embeddings API', ms: 0 };
	}

	if (!Array.isArray(items) || items.length === 0) {
		return { vectors: [], ms: 0 };
	}

	const dead = laneDeadReason(model, apiKey);

	if (dead) {
		return { quota: true, error: dead, ms: 0 };
	}

	const requests = items.map(item => {
		const parts = Array.isArray(item?.parts) ? item.parts : [{ text: String(item ?? '') }];
		const taskType = item?.taskType ?? options.taskType ?? null;

		return {
			model: `models/${model}`,
			content: { parts },
			...(taskType ? { taskType } : {}),
			outputDimensionality: dim,
		};
	});

	const estimated = estimateEmbedTokens(items);
	const url = buildGeminiUrl(`models/${model}:batchEmbedContents`);
	const headers = buildGeminiHeaders(apiKey, { 'Content-Type': 'application/json' });
	const body = JSON.stringify({ requests });

	for (let attempt = 1; attempt <= maxRetries; attempt++) {
		await takeLaneTurn(model, estimated, { apiKey, ...LIMITS });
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
				return { quota: true, error: err.message, ms };
			}

			const wait = Math.min(70_000, (err.retryAfterMs ?? 20_000 * attempt) + 2_000);
			holdLaneBack(model, wait, apiKey);
			await sleep(wait);
			continue;
		}

		if (!response.ok) {
			const err = parseGeminiError(response.status, rawText);

			if ((response.status >= 500 || isOverloadedError(err)) && attempt < maxRetries) {
				await sleep(Math.min(30_000, 5_000 * attempt));
				continue;
			}

			return { error: `${response.status}: ${err.message}`, ms };
		}

		let data;

		try {
			data = JSON.parse(rawText);
		} catch {
			return { error: `ответ Embeddings не разобрать: ${rawText.slice(0, 120)}`, ms };
		}

		const list = data?.embeddings;

		if (!Array.isArray(list) || list.length !== items.length) {
			return { error: `неожиданное число эмбеддингов: ${list?.length ?? 0} вместо ${items.length}`, ms };
		}

		const vectors = quantize
			? list.map(entry => quantizeEmbedding(entry?.values, dim))
			: list.map(entry => entry?.values);

		return { vectors, ms };
	}

	return { error: 'исчерпаны попытки Embeddings API', ms: 0 };
}

/** Удобная обёртка для картинок (JPEG/WebP буферы). */
export function imageEmbedItem(buffer, mimeType = 'image/jpeg') {
	return {
		parts: [{ inlineData: { mimeType, data: buffer.toString('base64') } }],
	};
}
