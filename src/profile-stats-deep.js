// Глубокая аналитика игрока и автора для Фазы 2 вкладки «Статистика»:
//   - 26-бинная гистограмма активности (Shikimori-стиль) с защитой от импорта;
//   - «ДНК вкуса» (взвешенные тематики, эпохи, жанры, подтемы, франшизы,
//     длительность, происхождение, аудитория);
//   - персональные рекорды и архетип игрока;
//   - матрица паков автора, кривая удержания по раундам и «Зал тем» (stats.themes),
//     динамика серий (groupAuthorSeries), почерк, чистота/поддержка и подсказки Кабинета.
//
// Общий модуль для Cloudflare Worker (cf/src/**) и домашнего сервера (src/server/**):
// ничего Node-специфичного (node:fs, node:sqlite и т. д.) сюда тащить нельзя (см. AGENTS.md).
//
// Строгие исключения спецификации: никаких blacklist, watched_streams, hyx_files, media_offsite.

import { jsonOrDefault } from './keys.js';
import { GENRES, OTHER_KINDS, ORIGINS, DECADE_MIN, TOPICS } from './names.js';
import { settings } from './settings.js';
import { packSlug } from './slug.js';
import { groupAuthorSeries, seriesKey, seriesNumber } from './series.js';
import { resolvePackDuration, durationBucketOf, emptyDurationBuckets } from './profile-stats.js';

const round1 = value => Math.round(value * 10) / 10;

const GENERIC_THEME_RE = /^(?:тема|theme|раунд|round|финал|final|бонус|bonus|вопросы|прочее|разное|тест|test|\?+|\.+|—+|-+|\d+)$/iu;

const DAY_MS = 86_400_000;
const IMPORT_WINDOW_MS = 5 * 60_000;
const IMPORT_MIN_BURST = 11;
const ACTIVITY_BINS = 26;

const ROUND_KEYS = ['r1', 'r2', 'r3', 'r4', 'final'];

/** Сквозная карта жанров на случай, если жанр встречается вне своей основной тематики. */
const GENRE_NAME_FALLBACK = (() => {
	const map = new Map();

	for (const group of Object.values(GENRES)) {
		for (const [key, label] of Object.entries(group.list ?? {})) {
			if (!map.has(key)) {
				map.set(key, label);
			}
		}
	}

	return map;
})();

function genreLabel(topic, key) {
	return GENRES[topic]?.list?.[key] ?? GENRE_NAME_FALLBACK.get(key) ?? key;
}

function normalizeTs(raw) {
	const n = Number(raw);

	if (!Number.isFinite(n) || n <= 0) {
		return 0;
	}

	return n < 1e12 ? n * 1000 : n;
}

/**
 * 26-бинная гистограмма активности в стиле Shikimori.
 * При detectImportBatches = true помечает массовые пачки (>10 отметок в 5-минутном окне),
 * чтобы импорты не искажали рекорды и распределение по дням недели.
 */
export function buildActivity26(rawEntries, { detectImportBatches = false, now = Date.now() } = {}) {
	const entries = [];

	for (const item of rawEntries ?? []) {
		const ts = normalizeTs(item?.ts);

		if (ts > 0) {
			entries.push({
				ts,
				hours: Math.max(0, Number(item?.hours) || 0),
				isImport: false,
			});
		}
	}

	if (entries.length === 0) {
		return {
			total: 0,
			importCount: 0,
			bins: [],
			weekdays: detectImportBatches ? [0, 0, 0, 0, 0, 0, 0] : null,
			avgIntervalDays: null,
			firstTs: null,
			lastTs: null,
		};
	}

	entries.sort((a, b) => a.ts - b.ts);

	let importCount = 0;

	if (detectImportBatches && entries.length >= IMPORT_MIN_BURST) {
		let left = 0;

		for (let right = 0; right < entries.length; right++) {
			while (entries[right].ts - entries[left].ts > IMPORT_WINDOW_MS) {
				left++;
			}

			if (right - left + 1 >= IMPORT_MIN_BURST) {
				for (let k = left; k <= right; k++) {
					if (!entries[k].isImport) {
						entries[k].isImport = true;
						importCount++;
					}
				}
			}
		}
	}

	const firstTs = entries[0].ts;
	const lastTs = entries[entries.length - 1].ts;
	const spanEnd = Math.max(lastTs, now);
	const minSpan = ACTIVITY_BINS * 7 * DAY_MS;
	const spanStart = spanEnd - firstTs < minSpan ? spanEnd - minSpan : firstTs;
	const step = Math.max(DAY_MS, (spanEnd - spanStart) / ACTIVITY_BINS);

	const bins = Array.from({ length: ACTIVITY_BINS }, (_, i) => ({
		from: Math.round(spanStart + i * step),
		to: Math.round(i === ACTIVITY_BINS - 1 ? spanEnd : spanStart + (i + 1) * step),
		count: 0,
		importCount: 0,
		hours: 0,
		level: 0,
	}));

	// Пн = 0 .. Вс = 6
	const weekdays = detectImportBatches ? [0, 0, 0, 0, 0, 0, 0] : null;

	for (const entry of entries) {
		const idx = Math.min(ACTIVITY_BINS - 1, Math.max(0, Math.floor((entry.ts - spanStart) / step)));
		const bin = bins[idx];
		bin.count++;
		bin.hours += entry.hours;

		if (entry.isImport) {
			bin.importCount++;
		} else if (weekdays) {
			const dow = (new Date(entry.ts).getUTCDay() + 6) % 7;
			weekdays[dow]++;
		}
	}

	const maxRegular = Math.max(1, ...bins.map(b => b.count - b.importCount));
	const maxAll = Math.max(1, ...bins.map(b => b.count));
	const scaleMax = maxRegular > 0 ? maxRegular : maxAll;

	for (const bin of bins) {
		bin.hours = round1(bin.hours);
		const regular = bin.count - bin.importCount;
		const metric = regular > 0 ? regular : bin.count;

		if (bin.count === 0) {
			bin.level = 0;
		} else {
			const ratio = metric / scaleMax;
			bin.level = ratio >= 0.7 ? 3 : (ratio >= 0.35 ? 2 : 1);
		}
	}

	let avgIntervalDays = null;

	if (!detectImportBatches && entries.length >= 2) {
		const days = (lastTs - firstTs) / DAY_MS;

		if (days >= 1) {
			avgIntervalDays = Math.max(1, Math.round(days / (entries.length - 1)));
		}
	}

	return {
		total: entries.length,
		importCount,
		bins,
		weekdays,
		avgIntervalDays,
		firstTs,
		lastTs,
	};
}

/** Нормализация названия франшизы для мягкой склейки дублей («ё»/«е», регистр, пробелы). */
function normalizeFranchiseKey(name) {
	return String(name ?? '')
		.trim()
		.toLowerCase()
		.replace(/ё/g, 'е')
		.replace(/[«»"'`]/g, '')
		.replace(/\s+/g, ' ');
}

/**
 * «ДНК вкуса» по набору паков (общая функция для игрока и для автора):
 *   - взвешенные вопросы по тематикам (topic_shares);
 *   - эпохи вопросов (decades);
 *   - топ жанров (genres) и подтем солянок (other_kinds);
 *   - топ франшиз (franchises, сортировка по числу паков, с сохранением вопросов);
 *   - корзины длительности (durationBuckets);
 *   - происхождение (origins) и возрастной/гендерный профиль (audience, obscene, repeat_share).
 */
export function aggregateTasteDna(rows, durationsMap = null) {
	const topicWeights = {};
	const decadesMap = new Map();
	const genresMap = new Map();
	const otherKindsMap = new Map();
	const franchisesMap = new Map();
	const originsMap = new Map();
	const durationBuckets = emptyDurationBuckets();
	const specialStat = {};

	let specialCount = 0;
	let audFromSum = 0;
	let audToSum = 0;
	let audAgeCount = 0;
	let audMaleSum = 0;
	let audMaleCount = 0;
	let obsceneCount = 0;
	let repeatSum = 0;
	let repeatCount = 0;
	let durationMeasured = 0;

	for (const row of rows ?? []) {
		const qCount = Math.max(0, Number(row.question_count) || 0);
		const topic = String(row.primary_topic || 'unknown');

		// 1. Взвешенные тематики (topic_shares)
		const shares = row.topic_shares ? jsonOrDefault(row.topic_shares, null) : null;

		if (shares && typeof shares === 'object' && qCount > 0) {
			for (const [k, rawShare] of Object.entries(shares)) {
				const sh = Number(rawShare);

				if (Number.isFinite(sh) && sh > 0) {
					topicWeights[k] = (topicWeights[k] ?? 0) + sh * qCount;
				}
			}
		}

		// 2. Эпохи вопросов (decades)
		const decades = row.decades ? jsonOrDefault(row.decades, []) : [];

		if (Array.isArray(decades)) {
			for (const entry of decades) {
				const rawKey = Number(entry?.key);
				const q = Number(entry?.questions) || 0;

				if (!Number.isFinite(rawKey) || q <= 0) {
					continue;
				}

				const key = rawKey <= DECADE_MIN ? DECADE_MIN : Math.floor(rawKey / 10) * 10;
				decadesMap.set(key, (decadesMap.get(key) ?? 0) + q);
			}
		}

		// 3. Жанры (genres)
		const genres = row.genres ? jsonOrDefault(row.genres, []) : [];

		if (Array.isArray(genres)) {
			const seenPackGenres = new Set();

			for (const entry of genres) {
				const key = String(entry?.key ?? '').trim();
				const q = Number(entry?.questions) || 0;

				if (!key || q <= 0) {
					continue;
				}

				const gId = `${topic}:${key}`;
				const label = genreLabel(topic, key);
				const acc = genresMap.get(gId) ?? { key, topic, name: label, packs: 0, questions: 0 };
				acc.questions += q;

				if (!seenPackGenres.has(gId)) {
					seenPackGenres.add(gId);
					acc.packs++;
				}

				genresMap.set(gId, acc);
			}
		}

		// 4. Подтемы солянок (other_kinds)
		const kinds = row.other_kinds ? jsonOrDefault(row.other_kinds, []) : [];

		if (Array.isArray(kinds)) {
			const seenPackKinds = new Set();

			for (const entry of kinds) {
				const key = String(entry?.key ?? '').trim();
				const q = Number(entry?.questions) || 0;

				if (!key || q <= 0) {
					continue;
				}

				const acc = otherKindsMap.get(key) ?? { key, name: OTHER_KINDS[key] ?? key, packs: 0, questions: 0 };
				acc.questions += q;

				if (!seenPackKinds.has(key)) {
					seenPackKinds.add(key);
					acc.packs++;
				}

				otherKindsMap.set(key, acc);
			}
		}

		// 5. Франшизы / вселенные (franchises)
		const franchises = row.franchises ? jsonOrDefault(row.franchises, []) : [];

		if (Array.isArray(franchises)) {
			const seenPackFran = new Set();

			for (const entry of franchises) {
				const name = String(entry?.name ?? '').trim();
				const q = Number(entry?.questions) || 0;

				if (!name || q <= 0) {
					continue;
				}

				const fKey = normalizeFranchiseKey(name);

				if (!fKey) {
					continue;
				}

				const acc = franchisesMap.get(fKey) ?? { name, packs: 0, questions: 0, bestNameQ: 0 };
				acc.questions += q;

				if (q > acc.bestNameQ) {
					acc.bestNameQ = q;
					acc.name = name;
				}

				if (!seenPackFran.has(fKey)) {
					seenPackFran.add(fKey);
					acc.packs++;
				}

				franchisesMap.set(fKey, acc);
			}
		}

		// 6. Длительность партии (6 корзин)
		const { playSeconds } = resolvePackDuration(row, durationsMap);

		if (playSeconds > 0) {
			durationBuckets[durationBucketOf(playSeconds)]++;
			durationMeasured++;
		}

		// 7. Происхождение (origins)
		const origins = row.origins ? jsonOrDefault(row.origins, []) : [];

		if (Array.isArray(origins)) {
			for (const entry of origins) {
				const key = String(entry?.key ?? '').trim();
				const q = Number(entry?.questions) || 0;

				if (!key || q <= 0) {
					continue;
				}

				originsMap.set(key, (originsMap.get(key) ?? 0) + q);
			}
		}

		// 8. Аудитория, 18+ и повторы
		const aFrom = Number(row.audience_from);
		const aTo = Number(row.audience_to);

		if (Number.isFinite(aFrom) && Number.isFinite(aTo) && aFrom > 0 && aTo >= aFrom) {
			audFromSum += aFrom;
			audToSum += aTo;
			audAgeCount++;
		}

		const aMale = Number(row.audience_male);

		if (Number.isFinite(aMale) && aMale >= 0 && aMale <= 100) {
			audMaleSum += aMale;
			audMaleCount++;
		}

		if (Number(row.obscene) === 1) {
			obsceneCount++;
		}

		if (row.repeat_share !== null && row.repeat_share !== undefined) {
			const rep = Number(row.repeat_share);

			if (Number.isFinite(rep) && rep >= 0) {
				repeatSum += rep;
				repeatCount++;
			}
		}

		// 9. Спецвопросы
		const spec = row.special_stat ? jsonOrDefault(row.special_stat, null) : null;
		let specAdded = 0;

		if (spec && typeof spec === 'object') {
			for (const [k, raw] of Object.entries(spec)) {
				const n = Number(raw) || 0;

				if (n > 0) {
					specialStat[k] = (specialStat[k] ?? 0) + n;
					specAdded += n;
				}
			}
		}

		const explicitSpec = Number(row.special_count);
		specialCount += Number.isFinite(explicitSpec) && explicitSpec > specAdded ? explicitSpec : specAdded;
	}

	const weightedTopics = {};

	for (const [k, v] of Object.entries(topicWeights)) {
		const rounded = Math.round(v);

		if (rounded > 0) {
			weightedTopics[k] = rounded;
		}
	}

	const decades = [...decadesMap.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([decade, q]) => ({ decade, questions: Math.round(q) }))
		.filter(item => item.questions > 0);

	let peakDecade = null;

	for (const d of decades) {
		if (!peakDecade || d.questions > peakDecade.questions) {
			peakDecade = d;
		}
	}

	const genres = [...genresMap.values()]
		.map(g => ({ ...g, questions: Math.round(g.questions) }))
		.sort((a, b) => b.packs - a.packs || b.questions - a.questions)
		.slice(0, 10);

	const otherKinds = [...otherKindsMap.values()]
		.map(k => ({ ...k, questions: Math.round(k.questions) }))
		.sort((a, b) => b.packs - a.packs || b.questions - a.questions)
		.slice(0, 10);

	const minFranchisePacks = (rows?.length ?? 0) >= 6 ? 2 : 1;
	const franchises = [...franchisesMap.values()]
		.filter(f => f.packs >= minFranchisePacks)
		.map(f => ({ name: f.name, packs: f.packs, questions: Math.round(f.questions) }))
		.sort((a, b) => b.packs - a.packs || b.questions - a.questions)
		.slice(0, 16);

	const origins = Object.keys(ORIGINS)
		.map(key => ({ key, name: ORIGINS[key], questions: Math.round(originsMap.get(key) ?? 0) }))
		.filter(item => item.questions > 0);

	return {
		weightedTopics,
		decades,
		peakDecade: peakDecade?.decade ?? null,
		genres,
		otherKinds,
		franchises,
		durationBuckets,
		durationMeasured,
		origins,
		audience: {
			ageFrom: audAgeCount > 0 ? Math.round(audFromSum / audAgeCount) : null,
			ageTo: audAgeCount > 0 ? Math.round(audToSum / audAgeCount) : null,
			malePct: audMaleCount > 0 ? Math.round(audMaleSum / audMaleCount) : null,
			obsceneCount,
			avgRepeatPct: repeatCount > 0 ? round1((repeatSum / repeatCount) * 100) : null,
		},
		specialCount,
		specialStat,
	};
}

/** 5 кликабельных персональных рекордов игрока (в стиле «Зала рекордов» /stats). */
export function computePlayerRecords(rows, durationsMap = null) {
	if (!rows || rows.length === 0) {
		return [];
	}

	let longest = null;
	let hardest = null;
	let biggestHit = null;
	let rareFind = null;
	let oldest = null;

	const packRef = row => {
		const id = Number(row.chosen_id ?? row.id);
		const name = String(row.name || `#${id}`);
		return { id, name, slug: packSlug(name) };
	};

	for (const row of rows) {
		const { playSeconds } = resolvePackDuration(row, durationsMap);

		if (playSeconds > 0 && (!longest || playSeconds > longest.sec)) {
			longest = { ...packRef(row), sec: Math.round(playSeconds), questions: Number(row.question_count) || 0 };
		}

		const twins = Math.max(1, Number(row.stats_twins) || 1);
		const started = row.stats_found === 1 ? (Number(row.started_games) || 0) : 0;
		const games = started > 0 ? Math.round(started / twins) : 0;

		if (row.stats_found === 1 && started >= 50 && row.take_percent !== null && row.take_percent !== undefined) {
			const take = Number(row.take_percent);

			if (Number.isFinite(take) && (!hardest || take < hardest.take)) {
				hardest = { ...packRef(row), take: round1(take), games };
			}
		}

		if (games > 0 && (!biggestHit || games > biggestHit.games)) {
			biggestHit = { ...packRef(row), games };
		}

		const ts = normalizeTs(row.vk_ts);

		if (ts > 0 && (!oldest || ts < oldest.ts)) {
			oldest = { ...packRef(row), ts };
		}
	}

	// Редкая находка — ищем отдельно, чтобы не совпала с главным хитом при >=2 паках
	for (const row of rows) {
		const twins = Math.max(1, Number(row.stats_twins) || 1);
		const started = row.stats_found === 1 ? (Number(row.started_games) || 0) : 0;
		const games = started > 0 ? Math.max(1, Math.round(started / twins)) : 0;
		const id = Number(row.chosen_id ?? row.id);

		if (games > 0 && (rows.length === 1 || id !== biggestHit?.id)) {
			if (!rareFind || games < rareFind.games) {
				rareFind = { ...packRef(row), games };
			}
		}
	}

	const out = [];

	if (longest) out.push({ kind: 'longest', ...longest });
	if (hardest) out.push({ kind: 'hardest', ...hardest });
	if (biggestHit) out.push({ kind: 'hit', ...biggestHit });
	if (rareFind) out.push({ kind: 'rare', ...rareFind });
	if (oldest) out.push({ kind: 'oldest', ...oldest });

	return out;
}

/** Автоматические теги-титулы («Архетип игрока»). */
export function computePlayerArchetype(summary, taste) {
	const total = summary?.total ?? 0;

	if (total < 3) {
		return [];
	}

	const tags = [];
	const topics = summary?.topics ?? {};
	const topTopic = Object.entries(topics)
		.filter(([k, v]) => k !== 'unknown' && v > 0)
		.sort((a, b) => b[1] - a[1])[0];

	if (topTopic) {
		const [tKey, tCount] = topTopic;
		const share = tCount / total;
		const decadeSuffix = taste?.peakDecade ? ` ${taste.peakDecade}-х` : '';
		const topicNames = {
			anime: total >= 50 ? `Аниме-ветеран${decadeSuffix}` : `Анимешник${decadeSuffix}`,
			games: `Геймер${decadeSuffix}`,
			music: `Меломан${decadeSuffix}`,
			movies: `Киноман${decadeSuffix}`,
			cartoons: `Фанат мультфильмов`,
			books: `Книголюб`,
			sport: `Знаток спорта`,
			mixed: `Эрудит-универсал`,
			manga: `Читатель манги`,
			comics: `Знаток комиксов`,
		};

		if (share >= 0.4 && topicNames[tKey]) {
			tags.push(topicNames[tKey]);
		} else if (Object.keys(topics).filter(k => k !== 'unknown' && topics[k] > 0).length >= 5) {
			tags.push('Всеядный игрок');
		}
	}

	const mix = summary?.contentMix ?? {};
	const mediaTotal = (mix.image || 0) + (mix.text || 0) + (mix.audio || 0) + (mix.video || 0);

	if (mediaTotal > 0) {
		if ((mix.image || 0) / mediaTotal >= 0.52) tags.push('Визуал');
		else if ((mix.audio || 0) / mediaTotal >= 0.35) tags.push('Аудиофил');
		else if ((mix.video || 0) / mediaTotal >= 0.22) tags.push('Киномеханик');
		else if ((mix.text || 0) / mediaTotal >= 0.52) tags.push('Текстовик');
	}

	if (summary?.avgTake !== null && summary?.avgTake !== undefined) {
		if (summary.avgTake < 48) tags.push('Покоритель хардкора');
		else if (summary.avgTake >= 66) tags.push('Комфортный темп');
	}

	if (summary?.avgRight !== null && summary?.avgRight !== undefined && summary.avgRight >= 67) {
		tags.push('Точный ответ');
	}

	const avgMin = (summary?.avgPlaySeconds ?? 0) / 60;

	if (avgMin >= 72) tags.push('Марафонец');
	else if (avgMin > 0 && avgMin <= 36) tags.push('Спринтер');

	return tags.slice(0, 5);
}

/**
 * Кривая удержания по раундам (Р1 → Р2 → Р3 → Р4 → Финал) и «Зал тем»
 * из stats.themes + packages.rounds (Раздел 5.2 спецификации).
 * Попутно собирает карту packRetentions (id → доля дошедших до последнего обычного раунда)
 * для технических подсказок приватного «Кабинета автора».
 */
export function computeAuthorThemesAndRounds(facts) {
	const curveAcc = new Map(ROUND_KEYS.map(key => [key, {
		key,
		packs: 0,
		shown: 0,
		answered: 0,
		correct: 0,
		wrong: 0,
		retentionSum: 0,
		retentionCount: 0,
	}]));

	const themePool = [];
	const packRetentions = new Map();

	for (const row of facts ?? []) {
		if (row.stats_found !== 1 || !row.themes || !row.rounds) {
			continue;
		}

		const rounds = jsonOrDefault(row.rounds, null);
		const themes = jsonOrDefault(row.themes, null);

		if (!Array.isArray(rounds) || !Array.isArray(themes) || rounds.length !== themes.length || rounds.length === 0) {
			continue;
		}

		const packId = Number(row.chosen_id ?? row.id);
		const packName = String(row.name || `#${packId}`);
		const pSlug = packSlug(packName);
		const twins = Math.max(1, Number(row.stats_twins) || 1);
		const started = Number(row.started_games) || 0;
		const completed = Math.min(started, Number(row.completed_games) || 0);
		const canCurve = twins === 1 && started >= 10;

		let r1PerQ = 0;
		let regIndex = 0;
		const parsedRounds = [];

		for (let ri = 0; ri < rounds.length; ri++) {
			const rd = rounds[ri];
			const stThemes = themes[ri];

			if (!rd || !Array.isArray(rd.themes) || !Array.isArray(stThemes)) {
				continue;
			}

			const isFinal = rd.type === 'final';
			let shown = 0;
			let answered = 0;
			let correct = 0;
			let wrong = 0;
			let activeQ = 0;

			for (let ti = 0; ti < stThemes.length && ti < rd.themes.length; ti++) {
				const tuple = stThemes[ti];

				if (!Array.isArray(tuple) || tuple.length < 4) {
					continue;
				}

				const sh = Number(tuple[0]) || 0;
				const an = Math.max(0, Number(tuple[1]) || 0);
				const co = Math.max(0, Number(tuple[2]) || 0);
				const wr = Math.max(0, Number(tuple[3]) || 0);

				if (sh <= 0) {
					continue;
				}

				shown += sh;
				answered += an;
				correct += co;
				wrong += wr;

				const rdTheme = rd.themes[ti];
				const qInTheme = Math.max(1, Number(typeof rdTheme === 'object' ? rdTheme?.questions : 5) || 5);
				activeQ += qInTheme;

				// Кандидат в «Зал тем» (порог shown >= 100, без финала и безликих названий)
				if (!isFinal && sh >= 100 && twins === 1) {
					const rawName = typeof rdTheme === 'string' ? rdTheme : String(rdTheme?.name ?? '');
					const cleanName = rawName.trim();

					if (cleanName.length >= 2 && !GENERIC_THEME_RE.test(cleanName)) {
						const take = Math.min(100, (an / sh) * 100);
						const tries = co + wr;
						const right = tries > 0 ? Math.min(100, (co / tries) * 100) : null;

						themePool.push({
							theme: cleanName,
							packId,
							packName,
							packSlug: pSlug,
							shown: Math.round(sh),
							take: round1(take),
							right: right !== null ? round1(right) : null,
						});
					}
				}
			}

			if (shown <= 0) {
				continue;
			}

			let key = null;

			if (isFinal) {
				key = 'final';
			} else {
				regIndex++;

				if (regIndex <= 4) {
					key = `r${regIndex}`;
				}
			}

			if (key === 'r1' && activeQ > 0) {
				r1PerQ = shown / activeQ;
			}

			if (key && canCurve) {
				parsedRounds.push({ key, isFinal, shown, answered, correct, wrong, activeQ });
			}
		}

		if (canCurve && r1PerQ > 0 && parsedRounds.length >= 2) {
			let lastRegRetention = 1;
			let regCount = 0;

			for (const pr of parsedRounds) {
				let retention = null;

				if (pr.key === 'r1') {
					retention = 1;
					lastRegRetention = 1;
					regCount = 1;
				} else if (pr.isFinal) {
					retention = Math.min(lastRegRetention, Math.max(0, completed / r1PerQ));
				} else if (pr.activeQ > 0) {
					retention = Math.min(1, Math.max(0, (pr.shown / pr.activeQ) / r1PerQ));
					lastRegRetention = retention;
					regCount++;
				}

				const bucket = curveAcc.get(pr.key);

				if (bucket && retention !== null) {
					bucket.packs++;
					bucket.shown += pr.shown;
					bucket.answered += pr.answered;
					bucket.correct += pr.correct;
					bucket.wrong += pr.wrong;
					bucket.retentionSum += retention;
					bucket.retentionCount++;
				}
			}

			if (regCount >= 2) {
				packRetentions.set(packId, round1(lastRegRetention * 100));
			}
		}
	}

	const roundCurve = ROUND_KEYS
		.map(key => {
			const item = curveAcc.get(key);
			const tries = item.correct + item.wrong;

			return {
				key,
				packs: item.packs,
				take: item.shown > 0 ? round1((item.answered / item.shown) * 100) : null,
				right: tries > 0 ? round1((item.correct / tries) * 100) : null,
				retention: item.retentionCount > 0
					? round1(Math.min(100, (item.retentionSum / item.retentionCount) * 100))
					: null,
			};
		})
		.filter(item => item.packs > 0);

	// 3 мини-топа «Зала тем»
	const easiest = [...themePool]
		.sort((a, b) => b.take - a.take || (b.right ?? 0) - (a.right ?? 0) || b.shown - a.shown)
		.slice(0, 5);

	const hardest = [...themePool]
		.sort((a, b) => a.take - b.take || (a.right ?? 100) - (b.right ?? 100) || b.shown - a.shown)
		.slice(0, 5);

	let traps = themePool
		.filter(item => item.right !== null && item.take >= 75 && item.right < 60)
		.sort((a, b) => (b.take - b.right) - (a.take - a.right) || b.shown - a.shown)
		.slice(0, 5);

	if (traps.length === 0) {
		traps = themePool
			.filter(item => item.right !== null && item.take >= 65 && item.right < 58 && (item.take - item.right) >= 16)
			.sort((a, b) => (b.take - b.right) - (a.take - a.right) || b.shown - a.shown)
			.slice(0, 5);
	}

	return {
		roundCurve: roundCurve.length >= 2 ? roundCurve : [],
		themeHall: { easiest, hardest, traps },
		packRetentions,
	};
}

/**
 * Глубокая аналитика автора (Фаза 2):
 *   - матрица паков (scatter);
 *   - кривая удержания по раундам и «Зал тем»;
 *   - динамика серий;
 *   - 26-бинная хронология релизов;
 *   - почерк (эпохи, жанры, франшизы, аудитория) и качество/поддержка.
 */
export function computeAuthorDeep(facts, durationsMap = null, { steamByPack = null } = {}) {
	const rows = facts ?? [];

	// 1. Матрица паков (для scatter-диаграммы при >=3 паках со статистикой)
	const packMatrix = [];

	for (const row of rows) {
		if (row.stats_found !== 1 || row.take_percent === null || row.take_percent === undefined) {
			continue;
		}

		const take = Number(row.take_percent);

		if (!Number.isFinite(take)) {
			continue;
		}

		const id = Number(row.chosen_id ?? row.id);
		const name = String(row.name || `#${id}`);
		const twins = Math.max(1, Number(row.stats_twins) || 1);
		const started = Number(row.started_games) || 0;
		const completed = Math.min(started, Number(row.completed_games) || 0);
		const games = Math.round(started / twins);
		const comp = started >= 10 && twins === 1 ? round1((completed / started) * 100) : null;
		const right = row.right_percent !== null && row.right_percent !== undefined && Number.isFinite(Number(row.right_percent))
			? round1(Number(row.right_percent))
			: null;

		packMatrix.push({
			id,
			name,
			slug: packSlug(name),
			topic: row.primary_topic || 'unknown',
			take: round1(take),
			right,
			comp,
			games,
			questions: Number(row.question_count) || 0,
		});
	}

	packMatrix.sort((a, b) => b.games - a.games);

	// 2. Кривая раундов и «Зал тем»
	const { roundCurve, themeHall, packRetentions } = computeAuthorThemesAndRounds(rows);

	// 3. Динамика серий (через существующий groupAuthorSeries + сопоставление по seriesKey)
	const bySeriesKey = new Map();
	const seriesInput = [];

	for (const row of rows) {
		const id = Number(row.chosen_id ?? row.id);
		const rawName = row.name || row.file_name || '';
		const sKey = seriesKey(rawName);

		if (sKey) {
			const bucket = bySeriesKey.get(sKey) ?? [];
			bucket.push(row);
			bySeriesKey.set(sKey, bucket);
		}

		seriesInput.push({
			id,
			name: row.name || '',
			file_name: row.file_name || '',
			vk_ts: row.vk_ts || 0,
			started_games: row.started_games || 0,
			stats_twins: row.stats_twins || 1,
		});
	}

	const rawSeries = groupAuthorSeries(seriesInput);
	const seriesEvolution = [];

	for (const group of rawSeries) {
		const matchedRows = bySeriesKey.get(group?.key) ?? [];

		if (!group || matchedRows.length < 2) {
			continue;
		}

		const isYearNum = num => Number.isInteger(num) && num >= 1990 && num <= 2099;
		const items = matchedRows
			.map(row => {
				const id = Number(row.chosen_id ?? row.id);
				const name = String(row.name || `#${id}`);
				const twins = Math.max(1, Number(row.stats_twins) || 1);
				const started = row.stats_found === 1 ? (Number(row.started_games) || 0) : 0;
				const completed = Math.min(started, Number(row.completed_games) || 0);
				const games = Math.round(started / twins);
				const comp = started >= 10 && twins === 1 ? round1((completed / started) * 100) : null;
				const take = row.stats_found === 1 && row.take_percent != null ? round1(Number(row.take_percent)) : null;
				const steamInfo = steamByPack?.get(id) ?? null;

				return {
					id,
					name,
					slug: packSlug(name),
					num: seriesNumber(name),
					ts: normalizeTs(row.vk_ts),
					games,
					comp,
					take,
					steamSubs: steamInfo?.subscriptions ?? 0,
				};
			});

		// Если в серии смешаны обычные номера и годы (2015, 2020) или есть выпуски без номера —
		// сортируем хронологически по дате публикации, чтобы старые выпуски с годом не улетали вправо.
		const sortByDate = items.some(item => item.num === null || isYearNum(item.num));

		items.sort((a, b) => {
			if (!sortByDate && a.num !== null && b.num !== null && a.num !== b.num) {
				return a.num - b.num;
			}

			if (a.ts && b.ts && a.ts !== b.ts) {
				return a.ts - b.ts;
			}

			if (a.ts && !b.ts) {
				return -1;
			}

			if (!a.ts && b.ts) {
				return 1;
			}

			if (a.num !== null && b.num !== null && a.num !== b.num) {
				return a.num - b.num;
			}

			return a.id - b.id;
		});

		if (items.length >= 2) {
			const totalGames = items.reduce((sum, item) => sum + item.games, 0);
			seriesEvolution.push({
				name: group.name,
				count: items.length,
				totalGames,
				items,
			});
		}
	}

	seriesEvolution.sort((a, b) => b.totalGames - a.totalGames || b.count - a.count);

	// 4. 26-бинная хронология релизов (vk_ts)
	const releaseActivity = buildActivity26(
		rows.map(row => ({ ts: row.vk_ts })),
		{ detectImportBatches: false },
	);

	// 5. Почерк (эпохи, жанры, франшизы, аудитория)
	const taste = aggregateTasteDna(rows, durationsMap);

	// 6. Чистота и поддержка (СТРОГО без hyx_files и без media_offsite!)
	let plagCount = 0;
	let updatedPacks = 0;
	let sizeSum = 0;
	let sizeCount = 0;
	let sizeQuestionsSum = 0;

	for (const row of rows) {
		if (row.plagiarism_kind === 'partial' || row.plagiarism_kind === 'pack' || row.plagiarism_kind === 'compiled') {
			plagCount++;
		}

		const vkTs = normalizeTs(row.vk_ts);
		const fileTs = normalizeTs(row.file_ts);

		if (vkTs > 0 && fileTs > vkTs + DAY_MS) {
			updatedPacks++;
		}

		const size = Number(row.size) || 0;

		if (size > 0) {
			sizeSum += size;
			sizeCount++;
			sizeQuestionsSum += Math.max(0, Number(row.question_count) || 0);
		}
	}

	const totalPacks = rows.length;
	const craft = {
		plagiarismCount: plagCount,
		originalPct: totalPacks > 0 ? round1(((totalPacks - plagCount) / totalPacks) * 100) : 100,
		avgRepeatPct: taste.audience.avgRepeatPct,
		updatedPacks,
		avgSizeMb: sizeCount > 0 ? round1(sizeSum / sizeCount / (1024 * 1024)) : null,
		kbPerQuestion: sizeQuestionsSum > 0 ? Math.round(sizeSum / sizeQuestionsSum / 1024) : null,
	};

	return {
		packMatrix: packMatrix.slice(0, 150),
		roundCurve,
		themeHall,
		seriesEvolution: seriesEvolution.slice(0, 8),
		releaseActivity,
		taste,
		craft,
		packRetentions,
	};
}

// HEVC и AV1 намеренно не считаются минусом: это современные эффективные кодеки сжатия.
const LEGACY_VIDEO_CODECS = new Set(['wmv', 'mpeg4', 'mjpeg', 'theora', 'vp6', 'h263']);
const LEGACY_CONTAINERS = new Set(['avi', 'wmv', 'flv', 'mkv', 'mov']);
const LEGACY_AUDIO = new Set(['wav', 'flac', 'wma', 'aiff']);
const LEGACY_IMAGES = new Set(['bmp', 'tiff', 'tif', 'heic']);

/**
 * Технические подсказки для приватного «Кабинета автора» (только владельцу!).
 * Опирается на те же минусы качества, что и сайт (src/settings.js, src/content.js),
 * плюс проверки на чрезмерно тяжёлые одиночные фото (> 1 МБ) и видео (> 10 МБ).
 * Строго без media_offsite, без hyx_files и без чужого blacklist.
 */
export function computeAuthorCabinetHints(packRows) {
	const hints = [];
	const repeatWarnPct = settings.repeatWarnShare * 100;
	const repeatAlarmPct = settings.repeatAlarmShare * 100;
	const specialWarnPct = settings.specialWarnShare * 100;
	const specialAlarmPct = settings.specialAlarmShare * 100;

	for (const pack of packRows ?? []) {
		const issues = [];

		// 1. Повышенные повторы франшиз (пороги сайта: 10% / 20%)
		if (pack.repeatPct !== null && pack.repeatPct >= repeatWarnPct) {
			issues.push({
				kind: 'repeats',
				severity: pack.repeatPct >= repeatAlarmPct ? 'warn' : 'info',
				text: `Повышенные повторы внутри пака (${pack.repeatPct}%)`,
			});
		}

		// 2. Слишком много спецвопросов (пороги сайта: 5% / 15%)
		if (pack.specialCount > 0 && pack.questions > 0) {
			const specialPct = round1((pack.specialCount / pack.questions) * 100);

			if (specialPct >= specialWarnPct) {
				issues.push({
					kind: 'specials',
					severity: specialPct >= specialAlarmPct ? 'warn' : 'info',
					text: `Много спецвопросов (${specialPct}%, ${pack.specialCount} шт.)`,
				});
			}
		}

		// 3. Слишком долгое медиа (пороги сайта: среднее 30 с / 45 с, макс. 45 с)
		const mediaAvg = Number.isFinite(pack.mediaAvg) ? pack.mediaAvg : null;
		const mediaMax = Number.isFinite(pack.mediaMax) ? pack.mediaMax : null;

		if (mediaAvg !== null && mediaAvg >= settings.mediaWarnSeconds) {
			const avgSec = Math.round(mediaAvg);
			const maxPart = mediaMax !== null && Math.round(mediaMax) > avgSec ? `, макс. ${Math.round(mediaMax)} с` : '';
			issues.push({
				kind: 'long_media',
				severity: mediaAvg >= settings.mediaAlarmSeconds ? 'warn' : 'info',
				text: `Долгое медиа (в среднем ${avgSec} с${maxPart})`,
			});
		} else if (mediaMax !== null && mediaMax >= settings.mediaAlarmSeconds) {
			issues.push({
				kind: 'long_media',
				severity: 'warn',
				text: `Слишком длинный медиафайл (макс. ${Math.round(mediaMax)} с)`,
			});
		}

		// 4. Нет обложки пака (как FLAW.noLogo в src/content.js)
		if (pack.hasLogo === false) {
			issues.push({
				kind: 'no_logo',
				severity: 'info',
				text: 'Нет обложки пака',
			});
		}

		// 5. Совпадения вопросов с другими паками
		if (pack.plagiarismKind === 'pack' || pack.plagiarismKind === 'compiled' || pack.plagiarismKind === 'partial') {
			const qText = pack.plagiarismQuestions > 0 ? ` (${pack.plagiarismQuestions} вопр.)` : '';
			issues.push({
				kind: 'plagiarism',
				severity: 'warn',
				text: `Заметная доля совпадений с другими паками${qText}`,
			});
		} else if (pack.plagiarismKind === 'trace' && pack.plagiarismQuestions > 0) {
			issues.push({
				kind: 'plagiarism',
				severity: 'info',
				text: `Есть совпадения вопросов с другими паками (${pack.plagiarismQuestions} вопр.)`,
			});
		}

		// 6. Тяжёлые одиночные файлы (фото > 1 МБ, видео > 10 МБ) и устаревшие форматы
		if (pack.formats && typeof pack.formats === 'object') {
			const bigImg = pack.formats.bigImages;

			if (bigImg && bigImg.count > 0) {
				const maxMb = round1((Number(bigImg.maxBytes) || 0) / (1024 * 1024));
				issues.push({
					kind: 'big_image',
					severity: bigImg.maxBytes >= 3 * 1024 * 1024 || bigImg.count >= 5 ? 'warn' : 'info',
					text: `Есть фото тяжелее 1 МБ (${bigImg.count} шт.${maxMb > 0 ? `, макс. ${maxMb} МБ` : ''})`,
				});
			}

			const bigVid = pack.formats.bigVideos;

			if (bigVid && bigVid.count > 0) {
				const maxMb = round1((Number(bigVid.maxBytes) || 0) / (1024 * 1024));
				issues.push({
					kind: 'big_video',
					severity: bigVid.maxBytes >= 25 * 1024 * 1024 || bigVid.count >= 3 ? 'warn' : 'info',
					text: `Есть видео тяжелее 10 МБ (${bigVid.count} шт.${maxMb > 0 ? `, макс. ${maxMb} МБ` : ''})`,
				});
			}

			const bad = [];

			for (const codec of Object.keys(pack.formats.video ?? {})) {
				if (LEGACY_VIDEO_CODECS.has(codec)) bad.push(codec.toUpperCase());
			}

			for (const cont of Object.keys(pack.formats.containers ?? {})) {
				if (LEGACY_CONTAINERS.has(cont)) bad.push(cont.toUpperCase());
			}

			for (const aud of Object.keys(pack.formats.audio ?? {})) {
				if (LEGACY_AUDIO.has(aud)) bad.push(aud.toUpperCase());
			}

			for (const img of Object.keys(pack.formats.images ?? {})) {
				if (LEGACY_IMAGES.has(img)) bad.push(img.toUpperCase());
			}

			if (bad.length > 0) {
				issues.push({
					kind: 'formats',
					severity: 'info',
					text: `Устаревшие или несжатые медиаформаты: ${[...new Set(bad)].slice(0, 4).join(', ')}`,
				});
			}
		}

		// 7. Заметный отвал к последнему раунду
		if (pack.lastRegRetention !== null && pack.lastRegRetention < 55 && pack.games >= 50) {
			issues.push({
				kind: 'dropoff',
				severity: pack.lastRegRetention < 40 ? 'warn' : 'info',
				text: `Заметный отвал к последнему раунду (${pack.lastRegRetention}% доходят от Р1)`,
			});
		}

		// 8. Нет привязки к Мастерской Steam
		if (!pack.steamId) {
			issues.push({
				kind: 'no_steam',
				severity: 'info',
				text: 'Нет привязки к Мастерской Steam',
			});
		}

		if (issues.length > 0) {
			hints.push({
				id: pack.id,
				name: pack.name,
				slug: pack.slug,
				issues,
			});
		}
	}

	hints.sort((a, b) => {
		const scoreA = a.issues.reduce((s, i) => s + (i.severity === 'warn' ? 3 : 1), 0);
		const scoreB = b.issues.reduce((s, i) => s + (i.severity === 'warn' ? 3 : 1), 0);
		return scoreB - scoreA;
	});

	return hints.slice(0, 20);
}

/** Текстовое имя тематики (для кросс-блока и архетипа). */
export function topicLabel(key) {
	return TOPICS[key] ?? key;
}
