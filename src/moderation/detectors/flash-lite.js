// Детектор 18+ на Flash-Lite (`gemini-3.5-flash-lite` / `gemini-3.1-flash-lite`):
//   — первый проход пачками по 64 картинки на низком разрешении (BLOCK_NONE,
//     автоматическое бинарное деление при блокировке пачки встроенным фильтром);
//   — второй взгляд по одной картинке на обычном разрешении с контекстом вопроса.
//
// Всегда ходит строго ключом модерации `config.geminiModKey` (решение 4.5).
// Только Node (в cf/src/** не импортируется).

import { config } from '../../config.js';
import { ask } from '../../gemini/api.js';
import {
	coolLane, isLaneCooling, laneDeadReason, markLaneDead,
} from '../../gemini/transport.js';
import { BATCH_SCHEMA, SINGLE_SCHEMA, batchParts, singleParts } from '../prompt.js';
import { MOD_CONFIG } from '../config.js';
import { DETECTOR_VERSIONS } from '../version.js';

export const FLASH_DETECTOR_VER = DETECTOR_VERSIONS.adultFlash;
const OVERLOAD_COOLDOWN_MS = 3 * 60_000;

export function isFlashAvailable(model, { ignoreCooldown = false } = {}) {
	if (!config.geminiModKey || laneDeadReason(model, config.geminiModKey)) {
		return false;
	}

	return ignoreCooldown || !isLaneCooling(model, config.geminiModKey);
}

/**
 * Проверить одну пачку картинок (с рекурсивным бинарным делением при блокировке
 * встроенным фильтром Google, раздел 7.4).
 *
 * @param {string} model 'gemini-3.5-flash-lite' | 'gemini-3.1-flash-lite'
 * @param {Array<{sha256: string, crcKey: string, kind: string, jpeg: Buffer}>} items
 * @param {{resolution?: 'low'|'default', onVerdict?: (item, verdict) => void, onUsage?: (info) => void}} [options]
 * @returns {Promise<{verdicts: Map<string, object>, quota: boolean, error: string|null, requests: number}>}
 */
export async function checkFlashBatch(model, items, options = {}) {
	const resolution = options.resolution ?? MOD_CONFIG.firstPassResolution;
	const verdicts = new Map();
	let requests = 0;

	if (!config.geminiModKey) {
		return { verdicts, quota: false, error: 'нет ключа GEMINI_MOD_KEY', requests: 0 };
	}

	if (laneDeadReason(model, config.geminiModKey)) {
		return { verdicts, quota: true, error: laneDeadReason(model, config.geminiModKey), requests: 0 };
	}

	const runSlice = async slice => {
		if (slice.length === 0) {
			return { quota: false, error: null };
		}

		requests++;
		let res;

		try {
			res = await ask('', BATCH_SCHEMA, {
				model,
				apiKey: config.geminiModKey,
				trackUsage: false,
				parts: batchParts(slice),
				mediaResolution: resolution,
				thinkingLevel: 'low',
				safety: 'none',
				allowBlock: true,
				longOverloadRetry: Boolean(options.longOverloadRetry),
				retries: options.retries ?? (options.longOverloadRetry ? 5 : 2),
				timeoutMs: 60_000,
			});
		} catch (error) {
			if (error?.quota) {
				markLaneDead(model, error.message, config.geminiModKey);
				options.onUsage?.({ model, tokens: 0, quotaHit: true });
				return { quota: true, overloaded: false, error: error.message };
			}

			if (error?.overloaded) {
				coolLane(model, OVERLOAD_COOLDOWN_MS, config.geminiModKey);
				return { quota: false, overloaded: true, error: error.message };
			}

			return { quota: false, overloaded: false, error: error?.message ?? String(error) };
		}

		const tokens = res.usage?.totalTokenCount ?? 0;
		options.onUsage?.({ model, tokens });

		if (res.blocked) {
			if (slice.length === 1) {
				const verdict = {
					detector: model,
					detectorVer: FLASH_DETECTOR_VER,
					level: 'blocked',
					category: 'other',
					confidence: 'high',
					reason: `фильтр Google (${res.blocked})`,
					raw: { blocked: res.blocked },
				};
				verdicts.set(slice[0].sha256, verdict);
				options.onVerdict?.(slice[0], verdict);
				return { quota: false, error: null };
			}

			const mid = Math.ceil(slice.length / 2);
			const left = await runSlice(slice.slice(0, mid));

			if (left.quota) {
				return left;
			}

			const right = await runSlice(slice.slice(mid));
			return {
				quota: right.quota,
				overloaded: Boolean(left.overloaded || right.overloaded),
				error: left.error || right.error,
			};
		}

		const byIndex = new Map();

		for (const row of res.value?.images ?? []) {
			if (Number.isInteger(row?.n) && row.n >= 1 && row.n <= slice.length) {
				byIndex.set(row.n, row);
			}
		}

		for (let i = 0; i < slice.length; i++) {
			const item = slice[i];
			const row = byIndex.get(i + 1);

			if (!row) {
				// Модель пропустила строку в ответе — помечаем error, чтобы не потерять тихо
				const verdict = {
					detector: model,
					detectorVer: FLASH_DETECTOR_VER,
					level: 'error',
					category: 'none',
					confidence: 'low',
					reason: 'модель пропустила картинку в пачке',
					raw: { missing: true },
				};
				verdicts.set(item.sha256, verdict);
				continue;
			}

			const verdict = {
				detector: model,
				detectorVer: FLASH_DETECTOR_VER,
				level: row.level ?? 'clean',
				category: row.category ?? 'none',
				confidence: row.confidence ?? 'medium',
				reason: String(row.reason ?? '').slice(0, 160),
				raw: row,
			};
			verdicts.set(item.sha256, verdict);
			options.onVerdict?.(item, verdict);
		}

		return { quota: false, error: null };
	};

	const outcome = await runSlice(items);
	return {
		verdicts,
		quota: outcome.quota,
		overloaded: Boolean(outcome.overloaded),
		error: outcome.error,
		requests,
	};
}

/**
 * Второй взгляд на одного кандидата (обычное разрешение, тема + вопрос + ответ,
 * правило «сомневаешься — тяжелее» снято).
 *
 * @param {string} model
 * @param {{sha256: string, jpeg: Buffer}} item
 * @param {{theme?: string, text?: string, answer?: string}} context
 */
export async function checkFlashSingle(model, item, context = {}, options = {}) {
	if (!config.geminiModKey) {
		return { error: 'нет ключа GEMINI_MOD_KEY', quota: false };
	}

	if (laneDeadReason(model, config.geminiModKey)) {
		return { quota: true, error: laneDeadReason(model, config.geminiModKey) };
	}

	let res;

	try {
		res = await ask('', SINGLE_SCHEMA, {
			model,
			apiKey: config.geminiModKey,
			trackUsage: false,
			parts: singleParts(item, context),
			mediaResolution: MOD_CONFIG.secondLookResolution,
			thinkingLevel: 'low',
			safety: 'none',
			allowBlock: true,
			longOverloadRetry: Boolean(options.longOverloadRetry),
			retries: options.retries ?? (options.longOverloadRetry ? 5 : 2),
			timeoutMs: 60_000,
		});
	} catch (error) {
		if (error?.quota) {
			markLaneDead(model, error.message, config.geminiModKey);
			options.onUsage?.({ model, tokens: 0, quotaHit: true });
			return { quota: true, overloaded: false, error: error.message };
		}

		if (error?.overloaded) {
			coolLane(model, OVERLOAD_COOLDOWN_MS, config.geminiModKey);
			return { quota: false, overloaded: true, error: error.message };
		}

		return { quota: false, overloaded: false, error: error?.message ?? String(error) };
	}

	options.onUsage?.({ model, tokens: res.usage?.totalTokenCount ?? 0 });

	if (res.blocked) {
		return {
			quota: false,
			verdict: {
				detector: `${model}:second`,
				detectorVer: FLASH_DETECTOR_VER,
				level: 'blocked',
				category: 'other',
				confidence: 'high',
				reason: `фильтр Google на втором взгляде (${res.blocked})`,
				raw: { blocked: res.blocked },
			},
		};
	}

	const row = res.value ?? {};
	return {
		quota: false,
		verdict: {
			detector: `${model}:second`,
			detectorVer: FLASH_DETECTOR_VER,
			level: row.level ?? 'clean',
			category: row.category ?? 'none',
			confidence: row.confidence ?? 'medium',
			reason: String(row.reason ?? '').slice(0, 160),
			raw: row,
		},
	};
}

/** Единый интерфейс детектора (раздел 10.5). */
export function createFlashDetector(model) {
	return {
		id: model,
		version: FLASH_DETECTOR_VER,
		kinds: ['image', 'frame'],
		isAvailable: () => isFlashAvailable(model),
		checkBatch: (items, opts) => checkFlashBatch(model, items, opts),
		checkSingle: (item, ctx, opts) => checkFlashSingle(model, item, ctx, opts),
	};
}
