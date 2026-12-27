// Семантические эмбеддинги паков через Gemini API (`gemini-embedding-2`, 256-dim int8).
//
// Отдельным файлом, потому что забота своя: batchEmbedContents работает по своей
// конечной точке и не делит схему ответов с generateContent (src/gemini/api.js).
// Только Node (вызывается из scripts/build-embeddings.js и ночного обхода).

import crypto from 'node:crypto';
import { config } from '../config.js';
import { jsonOrDefault } from '../keys.js';
import { TOPICS } from '../names.js';
import { isTransportError, recordTransportFailure, recordTransportSuccess } from './transport.js';

export const EMBEDDING_MODEL = 'gemini-embedding-2';
export const EMBEDDING_DIM = 256;
const EMBED_TIMEOUT_MS = 60_000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Собрать компактный, но информативный текст пака для эмбеддинга (~300–900 знаков). */
export function buildEmbeddingText(row) {
	const parts = [];
	const name = String(row.name ?? row.file_name ?? '').trim();

	if (name) {
		parts.push(`Пак: ${name}`);
	}

	const topicName = TOPICS[row.primary_topic]?.name ?? row.primary_topic ?? '';
	const meta = [];
	if (topicName) meta.push(`Тематика: ${topicName}`);
	if (row.franchise_top && Number(row.franchise_top_share) >= 0.25) {
		meta.push(`Предмет: ${row.franchise_top}`);
	}
	if (meta.length > 0) {
		parts.push(meta.join('. '));
	}

	const summary = String(row.summary ?? '').trim();
	if (summary) {
		parts.push(summary.slice(0, 320));
	}

	const rounds = jsonOrDefault(row.rounds, []);
	const themes = [];
	const seen = new Set();

	for (const round of Array.isArray(rounds) ? rounds : []) {
		for (const item of Array.isArray(round?.themes) ? round.themes : []) {
			const raw = typeof item === 'string' ? item : String(item?.name ?? '');
			const clean = raw.trim();
			const low = clean.toLowerCase();

			if (clean.length < 2 || seen.has(low)) {
				continue;
			}

			seen.add(low);
			themes.push(clean);

			if (themes.length >= 45) {
				break;
			}
		}

		if (themes.length >= 45) {
			break;
		}
	}

	if (themes.length > 0) {
		parts.push(`Темы: ${themes.join('; ').slice(0, 520)}`);
	}

	return parts.join('\n').slice(0, 1000);
}

/** Короткий отпечаток входного текста, чтобы не пересчитывать неизменившиеся паки. */
export function embeddingTextHash(text) {
	return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** L2-нормализация и квантование Float32 → Int8 (256 байт на пак ≈ 3,8 МБ на всю базу). */
export function quantizeEmbedding(values, dim = EMBEDDING_DIM) {
	if (!Array.isArray(values) || values.length !== dim) {
		throw new Error(`Ожидался вектор длины ${dim}, получено ${values?.length ?? 0}`);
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
		const clamped = Math.max(-127, Math.min(127, scaled));
		out[i] = clamped & 0xff;
	}

	return out;
}

/**
 * Получить пачку эмбеддингов одним запросом `batchEmbedContents` (до 100 текстов).
 * Повторяет при 429/503 с паузой; при фатальном отказе или исчерпании квоты бросает ошибку.
 */
export async function embedBatch(texts, { model = EMBEDDING_MODEL, dim = EMBEDDING_DIM, timeoutMs = EMBED_TIMEOUT_MS } = {}) {
	if (!config.geminiKey) {
		const err = new Error('нет ключа Gemini (GEMINI_API_KEY / data/gemini-key.txt)');
		err.fatal = true;
		throw err;
	}

	if (!Array.isArray(texts) || texts.length === 0) {
		return [];
	}

	const endpointPath = `models/${model}:batchEmbedContents`;
	const targetUrl = `${config.geminiEndpoint}/${endpointPath}`;
	const requestUrl = config.geminiProxyUrl
		? `${config.geminiProxyUrl}?url=${encodeURIComponent(targetUrl)}`
		: targetUrl;

	const payload = JSON.stringify({
		requests: texts.map(text => ({
			model: `models/${model}`,
			content: { parts: [{ text }] },
			taskType: 'SEMANTIC_SIMILARITY',
			outputDimensionality: dim,
		})),
	});

	const retries = Math.max(3, config.geminiRetries || 3);
	let lastError = null;

	for (let attempt = 1; attempt <= retries; attempt++) {
		try {
			const response = await fetch(requestUrl, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'x-goog-api-key': config.geminiKey,
					...(config.geminiProxyUrl && config.geminiProxySecret
						? { 'X-Relay-Secret': config.geminiProxySecret }
						: null),
				},
				body: payload,
				...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
			});

			const bodyText = await response.text();
			recordTransportSuccess();

			if (!response.ok) {
				let msg = bodyText.slice(0, 300);
				let perDay = false;
				let retryAfterMs = null;

				try {
					const errObj = JSON.parse(bodyText).error;
					msg = errObj?.message ?? msg;
					for (const detail of errObj?.details ?? []) {
						const delay = /^(\d+(?:\.\d+)?)s$/.exec(String(detail.retryDelay ?? ''));
						if (delay) retryAfterMs = Math.ceil(Number(delay[1]) * 1000);
						for (const v of detail.violations ?? []) {
							if (/per_?day/i.test(String(v.quotaId ?? '') + String(v.quotaMetric ?? ''))) {
								perDay = true;
							}
						}
					}
					const msgDelay = /retry in (\d+(?:\.\d+)?)s/i.exec(msg);
					if (msgDelay) {
						retryAfterMs = Math.max(retryAfterMs ?? 0, Math.ceil(Number(msgDelay[1]) * 1000));
					}
				} catch {
					// ignore
				}

				const err = new Error(`Gemini embed ${response.status}: ${msg}`);
				err.status = response.status;
				err.quota = perDay;

				if (response.status === 400 || response.status === 401 || response.status === 403 || response.status === 404 || perDay) {
					err.fatal = true;
					throw err;
				}

				lastError = err;

				if (attempt < retries) {
					// RetryInfo.retryDelay часто обрезан до целых секунд, а минутное окно
					// сбрасывается до 60 с — добавляем запас и не режем потолок на 45 с.
					const wait = Math.min(
						retryAfterMs !== null
							? retryAfterMs + 2_000
							: (response.status === 429 ? 20_000 * attempt : 5_000 * attempt),
						70_000,
					);
					await sleep(wait);
					continue;
				}

				throw err;
			}

			const data = JSON.parse(bodyText);
			const list = data?.embeddings;

			if (!Array.isArray(list) || list.length !== texts.length) {
				throw new Error(`Неожиданное число эмбеддингов: ${list?.length ?? 0} вместо ${texts.length}`);
			}

			return list.map(entry => quantizeEmbedding(entry?.values, dim));
		} catch (err) {
			if (isTransportError(err)) {
				err.transport = true;
				recordTransportFailure(err);
			}

			if (err.fatal) {
				throw err;
			}

			lastError = err;

			if (attempt < retries) {
				await sleep(4_000 * attempt);
			}
		}
	}

	throw lastError ?? new Error('Не удалось получить эмбеддинги');
}
