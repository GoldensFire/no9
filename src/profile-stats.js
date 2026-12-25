// Расчёт статистики игрока и автора поверх строк пакетов, статистики SIGame
// и длительностей. Общий модуль для Cloudflare Worker (cf/src/**) и домашнего
// сервера (src/server/**): ничего Node-специфичного (node:fs и т. д.) сюда
// тащить нельзя (см. AGENTS.md).

import { jsonOrDefault } from './keys.js';
import { estimatePlayDuration } from './pack-duration.js';
import { DURATION_BUCKETS } from './buckets.js';
import { canonicalThemeKey } from './theme-search.js';

/** Запасная оценка секунды-на-вопрос, если длительность конкретного пака ещё не померили. */
export const FALLBACK_SECONDS_PER_QUESTION = 20;

/** Отсечка битых замеров (в старых .siq встречаются duration на миллиард секунд). */
export const MAX_SANE_PACK_DURATION = 12 * 3600;

/** Запасные средние по библиотеке — на случай, если prebuilt.json ещё не пересобран. */
export const DEFAULT_LIBRARY_BASELINE = {
	avgTake: 55.6,
	avgRight: 57.9,
	avgComp: 47.4,
};

/**
 * Корзины фактической сложности по доле взятых вопросов (stats.take_percent).
 * Заменяют разреженный stats.level (15.8% базы) на честное покрытие 97.4%.
 */
export const TAKE_BUCKET_KEYS = ['hardcore', 'hard', 'medium', 'comfort', 'easy'];

const MEDIA_KEYS = ['text', 'image', 'audio', 'video'];

const round1 = value => Math.round(value * 10) / 10;

export function emptyTakeBuckets() {
	return { hardcore: 0, hard: 0, medium: 0, comfort: 0, easy: 0, noStats: 0 };
}

export function takeBucketOf(takePercent) {
	if (takePercent === null || takePercent === undefined) {
		return null;
	}

	const value = Number(takePercent);

	if (!Number.isFinite(value)) {
		return null;
	}

	if (value < 35) return 'hardcore';
	if (value < 50) return 'hard';
	if (value < 65) return 'medium';
	if (value < 80) return 'comfort';
	return 'easy';
}

export function durationBucketOf(playSeconds) {
	const mins = Math.max(0, Number(playSeconds) || 0) / 60;

	for (const bucket of DURATION_BUCKETS) {
		if (mins < bucket.max) {
			return bucket.key;
		}
	}

	return '180plus';
}

export function emptyDurationBuckets() {
	const out = {};

	for (const bucket of DURATION_BUCKETS) {
		out[bucket.key] = 0;
	}

	return out;
}

/**
 * Расчётная длительность партии одного пака (секунды) и разобранная разбивка
 * breakdown (если есть). Работает и с картой durationsOf из D1, и со строками
 * домашнего SQLite (где duration / breakdown лежат прямо в row).
 */
export function resolvePackDuration(row, durationsMap = null) {
	let durationEntry = null;

	if (durationsMap) {
		durationEntry = durationsMap.get(row.chosen_id ?? row.id) ?? null;
	} else if (row.pack_duration !== undefined && row.pack_duration !== null) {
		durationEntry = {
			duration: Number(row.pack_duration),
			breakdown: row.pack_duration_breakdown
				? (typeof row.pack_duration_breakdown === 'string'
					? jsonOrDefault(row.pack_duration_breakdown, null)
					: row.pack_duration_breakdown)
				: null,
		};
	}

	const questionCount = Number(row.question_count) || 0;
	const validDuration = Boolean(
		durationEntry && durationEntry.duration > 0 && durationEntry.duration <= MAX_SANE_PACK_DURATION,
	);
	const breakdown = validDuration && durationEntry.breakdown && typeof durationEntry.breakdown === 'object'
		? durationEntry.breakdown
		: null;

	const durationEst = validDuration
		? estimatePlayDuration(
			breakdown,
			{
				contentSec: durationEntry.duration,
				questionCount,
				roundCount: row.round_count,
				themeCount: row.theme_count,
				specialStat: row.special_stat ? jsonOrDefault(row.special_stat, {}) : null,
			},
			row.stats_found === 1
				? { takePercent: row.take_percent, rightPercent: row.right_percent, shown: row.shown }
				: null,
		)
		: null;

	const playSeconds = durationEst
		? durationEst.total
		: (validDuration
			? durationEntry.duration
			: questionCount * FALLBACK_SECONDS_PER_QUESTION);

	return { playSeconds, breakdown };
}

function addMedia(contentMix, contentSec, row, breakdown) {
	const stat = row.content_stat ? jsonOrDefault(row.content_stat, null) : null;

	if (stat && typeof stat === 'object') {
		for (const key of MEDIA_KEYS) {
			const n = Number(stat[key]) || 0;

			if (n > 0) {
				contentMix[key] += n;
			}
		}
	}

	if (breakdown) {
		for (const key of MEDIA_KEYS) {
			const sec = Number(breakdown[`${key}Sec`]) || 0;

			if (sec > 0) {
				contentSec[key] += sec;
			}
		}

		const answerSec = Number(breakdown.answerSec) || 0;

		if (answerSec > 0) {
			contentSec.answer += answerSec;
		}
	}
}

function addSpecialStat(specialTotals, row) {
	const stat = row.special_stat ? jsonOrDefault(row.special_stat, null) : null;
	let added = 0;

	if (stat && typeof stat === 'object') {
		for (const [key, raw] of Object.entries(stat)) {
			const n = Number(raw) || 0;

			if (n > 0) {
				specialTotals[key] = (specialTotals[key] ?? 0) + n;
				added += n;
			}
		}
	}

	const explicit = Number(row.special_count);

	return Number.isFinite(explicit) && explicit > added ? explicit : added;
}

/**
 * Дополнительные срезы профиля для режима «Сравнить со мной» на /stats (D1):
 * длительность (в ключах /stats.json), эпохи (десятилетия) и частые темы.
 */
export function computeCompareExtras(facts, durationsMap = null) {
	const durationBuckets = { '<30': 0, '30-60': 0, '60-90': 0, '90-120': 0, '120-180': 0, '180+': 0 };
	const decades = {};
	let decadesTotal = 0;
	let durMeasured = 0;
	let durMinSum = 0;
	const themeCounts = new Map();

	for (const row of facts) {
		const { playSeconds } = resolvePackDuration(row, durationsMap);
		if (playSeconds > 0) {
			const mins = playSeconds / 60;
			durMeasured++;
			durMinSum += mins;
			const key = mins < 30 ? '<30'
				: mins < 60 ? '30-60'
				: mins < 90 ? '60-90'
				: mins < 120 ? '90-120'
				: mins < 180 ? '120-180'
				: '180+';
			durationBuckets[key]++;
		}

		const decList = row.decades ? jsonOrDefault(row.decades, []) : [];
		if (Array.isArray(decList) && decList.length > 0 && Number(row.decade_coverage) >= 0.3) {
			for (const item of decList) {
				const dKey = Number(item?.key);
				const q = Number(item?.questions) || 0;
				if (Number.isFinite(dKey) && q > 0) {
					decades[dKey] = (decades[dKey] ?? 0) + q;
					decadesTotal += q;
				}
			}
		}

		if (row.rounds) {
			const rounds = jsonOrDefault(row.rounds, null);
			if (Array.isArray(rounds)) {
				const seenInPack = new Set();
				for (const rd of rounds) {
					for (const th of rd?.themes ?? []) {
						const rawName = typeof th === 'string' ? th : th?.name;
						if (!rawName) continue;
						const cKey = canonicalThemeKey(rawName);
						if (!cKey || cKey.length < 2 || seenInPack.has(cKey)) continue;
						seenInPack.add(cKey);
						themeCounts.set(cKey, (themeCounts.get(cKey) ?? 0) + 1);
					}
				}
			}
		}
	}

	const roundedDecades = {};
	for (const [k, v] of Object.entries(decades)) {
		roundedDecades[k] = Math.round(v);
	}

	const topThemes = {};
	const sortedThemes = [...themeCounts.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 160);
	for (const [k, cnt] of sortedThemes) {
		topThemes[k] = cnt;
	}

	return {
		durationBuckets,
		durationMeasured: durMeasured,
		avgPlayMin: durMeasured > 0 ? Math.round(durMinSum / durMeasured) : null,
		decades: roundedDecades,
		decadesTotal: Math.round(decadesTotal),
		topThemes,
	};
}

/**
 * Сводка игрока по его сыгранным и запланированным пакам.
 */
export function computePlayerSummary(playedFacts, playedDurations, plannedFacts, plannedDurations) {
	const levels = {};
	const takeBuckets = emptyTakeBuckets();
	const topics = {};
	const playSecondsByTopic = {};
	const contentMix = { text: 0, image: 0, audio: 0, video: 0 };
	const contentSec = { text: 0, image: 0, audio: 0, video: 0, answer: 0 };

	let questions = 0;
	let playSeconds = 0;
	let takeSum = 0;
	let takeRated = 0;
	let rightSum = 0;
	let rightRated = 0;

	for (const row of playedFacts) {
		const questionCount = Number(row.question_count) || 0;
		questions += questionCount;

		if (row.stats_found === 1 && row.take_percent !== null && row.take_percent !== undefined) {
			const take = Number(row.take_percent);

			if (Number.isFinite(take)) {
				takeSum += take;
				takeRated++;
				const bucket = takeBucketOf(take);

				if (bucket) {
					takeBuckets[bucket]++;
				} else {
					takeBuckets.noStats++;
				}
			} else {
				takeBuckets.noStats++;
			}
		} else {
			takeBuckets.noStats++;
		}

		if (row.stats_found === 1 && row.right_percent !== null && row.right_percent !== undefined) {
			const right = Number(row.right_percent);

			if (Number.isFinite(right)) {
				rightSum += right;
				rightRated++;
			}
		}

		const { playSeconds: packSec, breakdown } = resolvePackDuration(row, playedDurations);
		playSeconds += packSec;

		if (row.level) {
			levels[row.level] = (levels[row.level] ?? 0) + 1;
		}

		const topic = row.primary_topic ?? 'unknown';
		topics[topic] = (topics[topic] ?? 0) + 1;
		playSecondsByTopic[topic] = (playSecondsByTopic[topic] ?? 0) + packSec;

		addMedia(contentMix, contentSec, row, breakdown);
	}

	// Сводка бэклога «В планах»
	let plannedQuestions = 0;
	let plannedPlaySeconds = 0;
	const plannedBuckets = emptyDurationBuckets();

	for (const row of plannedFacts) {
		const questionCount = Number(row.question_count) || 0;
		plannedQuestions += questionCount;

		const { playSeconds: packSec } = resolvePackDuration(row, plannedDurations);
		plannedPlaySeconds += packSec;
		plannedBuckets[durationBucketOf(packSec)]++;
	}

	const roundedByTopic = {};

	for (const [topic, sec] of Object.entries(playSecondsByTopic)) {
		roundedByTopic[topic] = Math.round(sec);
	}

	const playSecondsByMedia = {
		text: Math.round(contentSec.text),
		image: Math.round(contentSec.image),
		audio: Math.round(contentSec.audio),
		video: Math.round(contentSec.video),
	};

	const total = playedFacts.length;

	return {
		total,
		plannedTotal: plannedFacts.length,
		questions,
		playSeconds: Math.round(playSeconds),
		avgQuestions: total > 0 ? Math.round(questions / total) : 0,
		avgPlaySeconds: total > 0 ? Math.round(playSeconds / total) : 0,
		avgTake: takeRated > 0 ? round1(takeSum / takeRated) : null,
		avgRight: rightRated > 0 ? round1(rightSum / rightRated) : null,
		takeRated,
		levels,
		takeBuckets,
		topics,
		playSecondsByTopic: roundedByTopic,
		playSecondsByMedia,
		contentMix,
		planned: {
			total: plannedFacts.length,
			questions: plannedQuestions,
			playSeconds: Math.round(plannedPlaySeconds),
			buckets: plannedBuckets,
		},
	};
}

/**
 * Сводка автора по его уникальным ok-пакам: охват, доигрываемость, подаренное
 * время игры, состав контента, тематики и фактическая сложность.
 */
export function computeAuthorSummary(facts, durationsMap = null) {
	const levels = {};
	const takeBuckets = emptyTakeBuckets();
	const topics = {};
	const contentMix = { text: 0, image: 0, audio: 0, video: 0 };
	const contentSec = { text: 0, image: 0, audio: 0, video: 0, answer: 0 };
	const specialStat = {};

	let questions = 0;
	let rounds = 0;
	let themes = 0;
	let known = 0;
	let games = 0;
	let completedGames = 0;
	let compStarted = 0;
	let compCompleted = 0;
	let shown = 0;
	let answered = 0;
	let correct = 0;
	let wrong = 0;
	let takeSum = 0;
	let takeRated = 0;
	let rightSum = 0;
	let rightRated = 0;
	let totalPlaySeconds = 0;
	let giftedSeconds = 0;
	let specialCount = 0;
	let firstAt = null;
	let lastAt = null;

	for (const row of facts) {
		const questionCount = Number(row.question_count) || 0;
		questions += questionCount;
		rounds += Number(row.round_count) || 0;
		themes += Number(row.theme_count) || 0;

		if (row.vk_ts) {
			if (firstAt === null || row.vk_ts < firstAt) firstAt = row.vk_ts;
			if (lastAt === null || row.vk_ts > lastAt) lastAt = row.vk_ts;
		}

		const { playSeconds: packSec, breakdown } = resolvePackDuration(row, durationsMap);
		totalPlaySeconds += packSec;

		const twins = Math.max(1, Number(row.stats_twins) || 1);

		if (row.stats_found === 1) {
			known++;

			const started = Number(row.started_games) || 0;
			const completed = Math.min(started, Number(row.completed_games) || 0);

			if (started > 0) {
				const perPackGames = started / twins;
				games += perPackGames;
				completedGames += completed / twins;

				let compRate = DEFAULT_LIBRARY_BASELINE.avgComp / 100;

				if (started >= 10 && twins === 1) {
					compStarted += started;
					compCompleted += completed;
					compRate = Math.min(1, Math.max(0, completed / started));
				}

				giftedSeconds += perPackGames * packSec * (0.5 + 0.5 * compRate);
			}

			shown += (Number(row.shown) || 0) / twins;
			answered += (Number(row.answered) || 0) / twins;
			correct += (Number(row.correct) || 0) / twins;
			wrong += (Number(row.wrong) || 0) / twins;

			if (row.take_percent !== null && row.take_percent !== undefined) {
				const take = Number(row.take_percent);

				if (Number.isFinite(take)) {
					takeSum += take;
					takeRated++;
					const bucket = takeBucketOf(take);

					if (bucket) {
						takeBuckets[bucket]++;
					} else {
						takeBuckets.noStats++;
					}
				} else {
					takeBuckets.noStats++;
				}
			} else {
				takeBuckets.noStats++;
			}

			if (row.right_percent !== null && row.right_percent !== undefined) {
				const right = Number(row.right_percent);

				if (Number.isFinite(right)) {
					rightSum += right;
					rightRated++;
				}
			}
		} else {
			takeBuckets.noStats++;
		}

		if (row.level) {
			levels[row.level] = (levels[row.level] ?? 0) + 1;
		}

		const topic = row.primary_topic ?? 'unknown';
		topics[topic] = (topics[topic] ?? 0) + 1;

		addMedia(contentMix, contentSec, row, breakdown);
		specialCount += addSpecialStat(specialStat, row);
	}

	const packs = facts.length;
	const rawGiftedHours = giftedSeconds / 3600;
	const giftedHours = rawGiftedHours >= 100
		? Math.round(rawGiftedHours)
		: round1(rawGiftedHours);

	const contentMinutes = {
		text: round1(contentSec.text / 60),
		image: round1(contentSec.image / 60),
		audio: round1(contentSec.audio / 60),
		video: round1(contentSec.video / 60),
		answer: round1(contentSec.answer / 60),
	};

	return {
		packs,
		known,
		questions,
		rounds,
		themes,
		firstAt,
		lastAt,
		games: Math.round(games),
		completedGames: Math.round(completedGames),
		avgComp: compStarted > 0 ? round1((compCompleted / compStarted) * 100) : null,
		shown: Math.round(shown),
		answered: Math.round(answered),
		correct: Math.round(correct),
		wrong: Math.round(wrong),
		avgTake: takeRated > 0 ? round1(takeSum / takeRated) : null,
		avgRight: rightRated > 0 ? round1(rightSum / rightRated) : null,
		takeRated,
		totalPlaySeconds: Math.round(totalPlaySeconds),
		avgPlaySeconds: packs > 0 ? Math.round(totalPlaySeconds / packs) : 0,
		avgQuestions: packs > 0 ? Math.round(questions / packs) : 0,
		giftedHours,
		levels,
		takeBuckets,
		topics,
		contentMix,
		contentMinutes,
		specialCount,
		specialStat,
	};
}
