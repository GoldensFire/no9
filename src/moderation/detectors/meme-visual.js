// Многопоточный визуальный детектор мемности на всех доступных бесплатных
// моделях сразу (режим `--memes-only`, когда 18+ приостановлена):
//   1. `gemini-3.5-flash-lite` на GEMINI_MOD_KEY (250K TPM, 500 RPD, N=48, low);
//   2. `gemini-3.1-flash-lite` на GEMINI_MOD_KEY (250K TPM, 500 RPD, N=48, low);
//   3. `gemini-3.1-flash-lite` на GEMINI_API_KEY (250K TPM, 500 RPD, N=48, low —
//      ночная разметка её не использует, она работает на 3.5-flash-lite);
//   4. `gemini-decision-2` на GEMINI_MOD_KEY (50K TPM, 10K RPD, N=16, low);
//      резервный `gemini-decision-2` на GEMINI_API_KEY подключается, только если
//      основного ключа модерации нет или он исчерпал квоту (чтобы не конфликтовать
//      по 50K TPM с параллельно идущим `scripts/memes-text.js --key=main`).
//
// Все дорожки разбирают общую очередь картинок одного пака параллельно.
// При 503-перегрузке конкретная дорожка охлаждается на 3 мин, а её пачка
// немедленно уходит на живых соседей.
//
// Только Node (в cf/src/** не импортируется).

import { config } from '../../config.js';
import { ask } from '../../gemini/api.js';
import { isDecisionDead } from '../../gemini/decisions.js';
import {
	coolLane, getTransportErrorStreak, isLaneCooling, keyTagOf,
	laneDeadReason, markLaneDead,
} from '../../gemini/transport.js';
import { MEME_BATCH_SCHEMA, memeBatchParts } from '../meme-prompt.js';
import { MOD_CONFIG } from '../config.js';
import { DETECTOR_VERSIONS } from '../version.js';
import { checkDecisionMemeBatch } from './decision.js';

const OVERLOAD_COOLDOWN_MS = 3 * 60_000;
const NETWORK_STREAK_LIMIT = 10;

/**
 * Собрать список всех доступных дорожек визуальной мемности.
 * Никогда не трогаем `gemini-3.5-flash-lite` на `config.geminiKey`, чтобы не
 * отбирать квоту у ночной/ежечасной разметки паков.
 */
function buildVisualMemeLanes({ allowMainDecision = false } = {}) {
	const lanes = [];
	const modKey = config.geminiModKey;
	const mainKey = config.geminiKey;
	const distinctKeys = Boolean(modKey && mainKey && modKey !== mainKey);

	if (modKey) {
		for (const model of MOD_CONFIG.flashModels) {
			lanes.push({
				kind: 'flash',
				model,
				apiKey: modKey,
				batchSize: MOD_CONFIG.memeFlashBatchSize,
			});
		}
		lanes.push({
			kind: 'decision',
			model: MOD_CONFIG.decisionModel,
			apiKey: modKey,
			batchSize: MOD_CONFIG.memeBatchSize,
		});
	}

	if (distinctKeys) {
		// 3.1-flash-lite на основном ключе свободна от ночной разметки (там 3.5-flash-lite)
		lanes.push({
			kind: 'flash',
			model: 'gemini-3.1-flash-lite',
			apiKey: mainKey,
			batchSize: MOD_CONFIG.memeFlashBatchSize,
		});
	}

	// Если ключа модерации нет или он исчерпал decision-2 — разрешаем decision-2 на основном ключе
	if (mainKey && (!modKey || allowMainDecision)) {
		lanes.push({
			kind: 'decision',
			model: MOD_CONFIG.decisionModel,
			apiKey: mainKey,
			batchSize: MOD_CONFIG.memeBatchSize,
		});
	}

	return lanes;
}

function isLaneAlive(lane, { ignoreCooldown = false } = {}) {
	if (!lane.apiKey) {
		return false;
	}

	if (lane.kind === 'decision') {
		return !isDecisionDead(lane.model, lane.apiKey);
	}

	if (laneDeadReason(lane.model, lane.apiKey)) {
		return false;
	}

	return ignoreCooldown || !isLaneCooling(lane.model, lane.apiKey);
}

/** Есть ли хотя бы одна живая дорожка визуальной мемности (с учётом fallback на main decision-2). */
export function hasAnyVisualMemeLane() {
	const primary = buildVisualMemeLanes({ allowMainDecision: false });
	if (primary.some(lane => isLaneAlive(lane, { ignoreCooldown: true }))) {
		return true;
	}
	const fallback = buildVisualMemeLanes({ allowMainDecision: true });
	return fallback.some(lane => isLaneAlive(lane, { ignoreCooldown: true }));
}

/**
 * Прогнать пачку картинок на мемность через Flash-Lite (`MEME_BATCH_SCHEMA`).
 *
 * Калибровка под `pVisual = 0.70`: `meme=true` с confidence `high` → 0.90,
 * `medium` → 0.75 (засчитывается мемом), `low` → 0.45 (отсекается, как
 * пограничные ложняки у `decision-2`).
 */
async function checkFlashMemeBatch(lane, items, options = {}) {
	const verdicts = new Map();

	if (!lane.apiKey || items.length === 0) {
		return { verdicts, quota: false, overloaded: false, error: null, requests: 0 };
	}

	if (laneDeadReason(lane.model, lane.apiKey)) {
		return { verdicts, quota: true, overloaded: false, error: laneDeadReason(lane.model, lane.apiKey), requests: 0 };
	}

	let res;

	try {
		res = await ask('', MEME_BATCH_SCHEMA, {
			model: lane.model,
			apiKey: lane.apiKey,
			trackUsage: false,
			parts: memeBatchParts(items),
			mediaResolution: MOD_CONFIG.firstPassResolution,
			thinkingLevel: 'low',
			safety: 'none',
			allowBlock: true,
			retries: 2,
			timeoutMs: 60_000,
		});
	} catch (error) {
		if (error?.quota) {
			markLaneDead(lane.model, error.message, lane.apiKey);
			options.onUsage?.({ model: lane.model, apiKey: lane.apiKey, tokens: 0, quotaHit: true });
			return { verdicts, quota: true, overloaded: false, error: error.message, requests: 1 };
		}

		if (error?.overloaded) {
			coolLane(lane.model, OVERLOAD_COOLDOWN_MS, lane.apiKey);
			return { verdicts, quota: false, overloaded: true, error: error.message, requests: 1 };
		}

		return { verdicts, quota: false, overloaded: false, error: error?.message ?? String(error), requests: 1 };
	}

	const tokens = res.usage?.totalTokenCount ?? 0;
	options.onUsage?.({ model: lane.model, apiKey: lane.apiKey, tokens });

	if (res.blocked) {
		// Не тратим квоту на бинарный поиск блокировки ради мемов
		return { verdicts, quota: false, overloaded: false, error: `blocked: ${res.blocked}`, requests: 1 };
	}

	const byIndex = new Map();

	for (const row of res.value?.images ?? []) {
		if (Number.isInteger(row?.n) && row.n >= 1 && row.n <= items.length) {
			byIndex.set(row.n, row);
		}
	}

	const threshold = MOD_CONFIG.meme.pVisual;
	const detector = `${lane.model}:meme`;

	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		const row = byIndex.get(i + 1);

		if (!row) {
			continue;
		}

		const conf = String(row.confidence ?? 'medium').toLowerCase();
		const isTrue = Boolean(row.meme);
		const pMeme = isTrue
			? (conf === 'high' ? 0.90 : conf === 'medium' ? 0.75 : 0.45)
			: (conf === 'high' ? 0.05 : conf === 'medium' ? 0.15 : 0.30);
		const isMeme = pMeme >= threshold;
		const reason = String(row.reason ?? '').slice(0, 140);

		const verdict = {
			detector,
			detectorVer: DETECTOR_VERSIONS.memeFlash,
			level: isMeme ? 'meme' : 'plain',
			category: isMeme ? 'meme' : 'none',
			confidence: pMeme.toFixed(4),
			reason: reason || `flash:${conf}`,
			raw: { meme: isTrue, confidence: conf, pMeme, reason },
		};
		verdicts.set(item.sha256, verdict);
		options.onVerdict?.(item, verdict);
	}

	return { verdicts, quota: false, overloaded: false, error: null, requests: 1 };
}

/**
 * Оценить список картинок пака на визуальную мемность, распределив работу
 * по всем живым моделям параллельно.
 *
 * @param {Array<{sha256: string, crcKey: string, kind: string, jpeg: Buffer}>} items
 * @param {{onVerdict?: (item, verdict) => void, onUsage?: (info) => void, allowMainDecision?: boolean}} [options]
 * @returns {Promise<{verdicts: Map<string, object>, requests: number, quotaExhausted: boolean}>}
 */
export async function checkVisualMemesAllLanes(items, options = {}) {
	const verdicts = new Map();
	let requests = 0;

	if (!Array.isArray(items) || items.length === 0) {
		return { verdicts, requests: 0, quotaExhausted: false };
	}

	// Сначала используем все основные дорожки (3 Flash-Lite + decision-2 на modKey)
	let pending = [...items];
	const runWave = async allowMainDecision => {
		const lanes = buildVisualMemeLanes({ allowMainDecision }).filter(lane => isLaneAlive(lane));

		if (lanes.length === 0 || pending.length === 0) {
			return;
		}

		const queue = [...pending];
		pending = [];

		const worker = async lane => {
			while (queue.length > 0) {
				if (!isLaneAlive(lane) || getTransportErrorStreak() >= NETWORK_STREAK_LIMIT) {
					break;
				}

				const batch = queue.splice(0, lane.batchSize);

				if (batch.length === 0) {
					break;
				}

				let res;

				if (lane.kind === 'flash') {
					res = await checkFlashMemeBatch(lane, batch, {
						onVerdict: (item, verdict) => {
							verdicts.set(item.sha256, verdict);
							options.onVerdict?.(item, verdict);
						},
						onUsage: info => {
							requests++;
							options.onUsage?.(info);
						},
					});
				} else {
					res = await checkDecisionMemeBatch(batch, {
						model: lane.model,
						apiKey: lane.apiKey,
						onVerdict: (item, verdict) => {
							verdicts.set(item.sha256, verdict);
							options.onVerdict?.(item, verdict);
						},
						onUsage: info => {
							requests++;
							options.onUsage?.({ ...info, apiKey: lane.apiKey });
						},
					});
				}

				// Если дорожка перегружена (503) или упёрлась в суточную квоту —
				// возвращаем необработанные картинки в общую очередь для соседей
				if (res.quota || res.overloaded) {
					const missed = batch.filter(it => !verdicts.has(it.sha256));
					if (missed.length > 0) {
						queue.push(...missed);
					}
					break;
				}
			}
		};

		await Promise.all(lanes.map(lane => worker(lane)));

		// Всё, что не успело обработаться (например, все дорожки волны охлаждены/мертвы)
		const missed = queue.filter(it => !verdicts.has(it.sha256));
		pending.push(...missed);
	};

	await runWave(Boolean(options.allowMainDecision));

	// Если остались необработанные картинки (например, все Flash-Lite и modKey decision-2
	// кончились или в 503-охлаждении), добиваем через fallback (включая mainKey decision-2)
	if (pending.length > 0 && getTransportErrorStreak() < NETWORK_STREAK_LIMIT) {
		await runWave(true);
	}

	const networkBroken = getTransportErrorStreak() >= NETWORK_STREAK_LIMIT;
	const quotaExhausted = !networkBroken && pending.length > 0 && !hasAnyVisualMemeLane();
	return {
		verdicts,
		requests,
		quotaExhausted,
		networkBroken,
		keyTags: buildVisualMemeLanes({ allowMainDecision: true }).map(l => `${keyTagOf(l.apiKey)}:${l.model}`),
	};
}
