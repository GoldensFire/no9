// Движок расчёта достижений игрока и автора (Фаза 3):
//   - buildAchievementsPools: предрасчёт динамических пулов франшиз (>= 20 паков)
//     и авторов-коллекций (>= 10 паков или топ-100 по играм с >= 8 паками) + обложки;
//   - computePlayerAchievements: 4 категории (Общие, Тематики и жанры, Франшизы, Авторы);
//   - computeAuthorAchievements: 5 категорий (Охват, Мастерство, Продуктивность,
//     Steam и медийность, Репутация и чистота).
//
// Общий модуль для Cloudflare Worker (cf/src/**), домашнего сервера (src/server/**)
// и сборки (scripts/build-web.js): ничего Node-специфичного здесь нет и быть не может.
//
// Строгие исключения спецификации (Раздел 0):
//   никаких watched_streams, blacklist, hyx_files, media_offsite;
//   стримы суммируются строго нейтрально по всем площадкам.

import { jsonOrDefault } from './keys.js';
import { logoUrl, thumbName } from './logo.js';
import { authorSlug, packSlug } from './slug.js';
import { groupAuthorSeries } from './series.js';
import { settings } from './settings.js';
import { subjectKey, groupSubjects } from './subject.js';
import { isAreaName } from './franchise.js';
import { resolvePackDuration, durationBucketOf } from './profile-stats.js';
import { computeAuthorThemesAndRounds } from './profile-stats-deep.js';
import {
	PLAYER_CATEGORIES,
	PLAYER_GENERAL_DEFS,
	PLAYER_TOPIC_DEFS,
	PLAYER_GENRE_DEFS,
	PLAYER_KIND_DEFS,
	AUTHOR_CATEGORIES,
	AUTHOR_ACHIEVEMENT_DEFS,
	FRANCHISE_STOPWORDS,
	HOLIDAY_SUBJECT_KEYS,
	normalizeFranchiseBase,
	evalTiers,
	evalRankTiers,
	authorCollectionThresholds,
	franchiseThresholds,
} from './achievements-data.js';

const DAY_MS = 86_400_000;
const SERIOUS_PLAGIARISM = new Set(['partial', 'pack', 'compiled']);
const SAMPLE_LIMIT = 5;

const round1 = value => Math.round(value * 10) / 10;

function packRef(row) {
	const id = Number(row.chosen_id ?? row.id);
	const name = String(row.name || row.file_name || `#${id}`);
	return { id, slug: packSlug(name), name };
}

function pushSample(map, key, row) {
	let list = map.get(key);

	if (!list) {
		list = [];
		map.set(key, list);
	}

	if (list.length < SAMPLE_LIMIT) {
		list.push(packRef(row));
	}
}

function resolveCover(logoFile, useThumbName) {
	if (!logoFile) {
		return null;
	}

	return logoUrl(useThumbName ? thumbName(String(logoFile)) : String(logoFile));
}

function effectiveGames(row) {
	if (row.stats_found !== 1) {
		return 0;
	}

	const started = Number(row.started_games) || 0;

	if (started <= 0) {
		return 0;
	}

	return Math.round(started / Math.max(1, Number(row.stats_twins) || 1));
}

function mediaRatios(row) {
	const stat = row.content_stat ? jsonOrDefault(row.content_stat, null) : null;

	if (!stat || typeof stat !== 'object') {
		return null;
	}

	const text = Math.max(0, Number(stat.text) || 0);
	const image = Math.max(0, Number(stat.image) || 0);
	const audio = Math.max(0, Number(stat.audio) || 0);
	const video = Math.max(0, Number(stat.video) || 0);
	const total = text + image + audio + video;

	if (total <= 0) {
		return null;
	}

	return {
		text: text / total,
		image: image / total,
		audio: audio / total,
		video: video / total,
	};
}

function isRetroPack(row) {
	const decades = row.decades ? jsonOrDefault(row.decades, []) : [];

	if (!Array.isArray(decades) || decades.length === 0) {
		return false;
	}

	let total = 0;
	let retro = 0;

	for (const entry of decades) {
		const dec = Number(entry?.key);
		const q = Number(entry?.questions) || 0;

		if (!Number.isFinite(dec) || q <= 0) {
			continue;
		}

		total += q;

		if (dec >= 1950 && dec <= 1980) {
			retro += q;
		}
	}

	return total > 0 && retro / total >= 0.30;
}

function isForeignLanguage(row) {
	const raw = String(row.language_ai || row.language || '').trim().toLowerCase().slice(0, 2);
	return Boolean(raw && raw !== 'ru' && raw !== 'un');
}

function isMusicPack(row) {
	if (row.primary_topic === 'music') {
		return true;
	}

	const shares = row.topic_shares ? jsonOrDefault(row.topic_shares, null) : null;
	const musicShare = Number(shares?.music) || 0;
	return musicShare >= 0.50;
}

const MIN_FRANCHISE_POOL_PACKS = 5;

/**
 * Проверить, является ли пак действительно паком по одной конкретной вселенной/франшизе
 * (доля главного предмета >= settings.subjectPackShare, т.е. >= 50% вопросов пака —
 * то же правило, что у раздела /subjects), исключая праздники, области знаний и общие слова.
 * Возвращает { key, name } или null.
 */
function dedicatedFranchiseOf(row) {
	const rawName = String(row?.franchise_top ?? '').trim();
	const share = Number(row?.franchise_top_share) || 0;
	const minShare = settings.subjectPackShare ?? 0.5;

	if (!rawName || share < minShare) {
		return null;
	}

	const key = subjectKey(rawName);

	if (!key || HOLIDAY_SUBJECT_KEYS.has(key) || isAreaName(rawName)) {
		return null;
	}

	const norm = normalizeFranchiseBase(rawName);

	if (!norm || FRANCHISE_STOPWORDS.has(norm)) {
		return null;
	}

	return { key, name: rawName };
}

/**
 * Построить предрасчитанные динамические пулы достижений игрока:
 *   - franchises: все канонические вселенные с >= 5 посвящёнными им ok-паками
 *     (доля franchise_top_share >= subjectPackShare = 50%), с обложкой самого популярного пака;
 *   - authors: все канонические авторы с >= 10 ok-паками, плюс топ-100 по играм
 *     с >= 8 паками (если ещё не вошли), со slug и обложкой самого популярного пака.
 */
export function buildAchievementsPools(packRows, authorRows, { useThumbName = true } = {}) {
	const rawCounts = new Map();
	const bestByKey = new Map();

	for (const row of packRows ?? []) {
		const hit = dedicatedFranchiseOf(row);

		if (!hit) {
			continue;
		}

		rawCounts.set(hit.name, (rawCounts.get(hit.name) ?? 0) + 1);

		const games = Number(row.started_games) || 0;
		const logo = row.logo_file ? String(row.logo_file) : '';
		let best = bestByKey.get(hit.key);

		if (!best) {
			best = { bestGames: -1, bestLogo: '' };
			bestByKey.set(hit.key, best);
		}

		if (logo && games > best.bestGames) {
			best.bestGames = games;
			best.bestLogo = logo;
		}
	}

	const grouped = groupSubjects(
		[...rawCounts.entries()].map(([name, count]) => ({ name, count })),
	);

	const franchises = [];

	for (const group of grouped) {
		if (group.count < MIN_FRANCHISE_POOL_PACKS || HOLIDAY_SUBJECT_KEYS.has(group.key)) {
			continue;
		}

		const normGroup = normalizeFranchiseBase(group.name);

		if (!normGroup || isAreaName(group.name) || FRANCHISE_STOPWORDS.has(normGroup)) {
			continue;
		}

		const best = bestByKey.get(group.key);
		franchises.push({
			key: group.key,
			name: group.name,
			packs: group.count,
			logo: resolveCover(best?.bestLogo || '', useThumbName),
		});
	}

	franchises.sort((a, b) => b.packs - a.packs || a.name.localeCompare(b.name, 'ru'));

	// Авторы-коллекции: все с >= 10 паками + топ-100 по играм с >= 8 паками
	const byAuthor = new Map();

	for (const row of authorRows ?? []) {
		const key = String(row.canon_key ?? '').trim();

		if (!key) {
			continue;
		}

		const packs = Math.trunc(Number(row.packs) || 0);

		if (packs < 8) {
			continue;
		}

		const name = String(row.canon_name ?? '').trim();

		if (!name) {
			continue;
		}

		const games = Math.max(0, Math.round(Number(row.games) || 0));
		const slug = String(row.slug || authorSlug(name));
		const logo = resolveCover(row.best_logo || '', useThumbName);

		byAuthor.set(key, { key, name, slug, packs, games, logo });
	}

	const allEligible = [...byAuthor.values()];
	const top100Keys = new Set(
		[...allEligible]
			.sort((a, b) => b.games - a.games || b.packs - a.packs)
			.slice(0, 100)
			.map(item => item.key),
	);

	const authors = allEligible
		.filter(item => item.packs >= 10 || top100Keys.has(item.key))
		.sort((a, b) => b.games - a.games || b.packs - a.packs || a.name.localeCompare(b.name, 'ru'));

	return {
		generatedAt: Date.now(),
		franchises,
		authors,
	};
}

/** Подобрать топ-4 превью открытых и 2–4 «почти открытых» карточки (60–99%, с fallback для новичков). */
function pickPreviewAndNearly(items) {
	const unlocked = items.filter(item => item.level > 0);
	const preview = [...unlocked]
		.sort((a, b) =>
			b.level - a.level
			|| (b.maxed ? 1 : 0) - (a.maxed ? 1 : 0)
			|| b.pct - a.pct
			|| (b.popularity ?? 0) - (a.popularity ?? 0),
		)
		.slice(0, 4)
		.map(item => item.id);

	// Сначала кандидаты в «почти открыто»: ещё не на максимуме и не продублированы в preview
	const previewSet = new Set(preview);
	const notMaxed = items.filter(item => !previewSet.has(item.id) && !item.maxed && !item.blocked && item.nextTarget > 0);
	let nearly = notMaxed
		.filter(item => item.pct >= 60 && item.pct < 100)
		.sort((a, b) =>
			(a.level === 0 ? 1 : 0) - (b.level === 0 ? 1 : 0)
			|| b.pct - a.pct
			|| (b.popularity ?? 0) - (a.popularity ?? 0),
		);

	// Для «почти открытых» приоритетнее те, где level === 0 (совсем новая ачивка), затем след. уровень
	nearly.sort((a, b) => {
		const aFresh = a.level === 0 ? 1 : 0;
		const bFresh = b.level === 0 ? 1 : 0;
		if (aFresh !== bFresh) return bFresh - aFresh;
		if (b.pct !== a.pct) return b.pct - a.pct;
		return (b.popularity ?? 0) - (a.popularity ?? 0);
	});

	if (nearly.length < 4) {
		const chosen = new Set(nearly.map(item => item.id));
		const rest = notMaxed
			.filter(item => !chosen.has(item.id) && item.pct > 0)
			.sort((a, b) => b.pct - a.pct || (b.popularity ?? 0) - (a.popularity ?? 0));

		for (const item of rest) {
			nearly.push(item);
			chosen.add(item.id);

			if (nearly.length >= 4) {
				break;
			}
		}
	}

	// Холодный старт (0 паков): показать 4 понятные стартовые цели
	if (nearly.length < 4) {
		const chosen = new Set(nearly.map(item => item.id));

		for (const item of notMaxed) {
			if (chosen.has(item.id)) continue;
			if (item.category === 'franchises' || item.category === 'authors') continue;
			nearly.push(item);
			chosen.add(item.id);
			if (nearly.length >= 4) break;
		}
	}

	return {
		preview,
		nearlyUnlocked: nearly.slice(0, 4).map(item => item.id),
	};
}

function summarizeCategories(categories, items) {
	const byCat = new Map(categories.map(cat => [cat.key, {
		key: cat.key,
		title: cat.title,
		unlocked: 0,
		total: 0,
		earnedLevels: 0,
		maxLevels: 0,
	}]));

	let unlocked = 0;
	let earnedLevels = 0;
	let maxLevels = 0;

	for (const item of items) {
		const bucket = byCat.get(item.category);

		if (bucket) {
			bucket.total++;
			bucket.earnedLevels += item.level;
			bucket.maxLevels += item.maxLevel;

			if (item.level > 0) {
				bucket.unlocked++;
			}
		}

		if (item.level > 0) {
			unlocked++;
		}

		earnedLevels += item.level;
		maxLevels += item.maxLevel;
	}

	return {
		summary: {
			unlocked,
			total: items.length,
			earnedLevels,
			maxLevels,
		},
		categories: [...byCat.values()],
	};
}

/**
 * Рассчитать все достижения ИГРОКА за один проход по его сыгранным пакам.
 */
export function computePlayerAchievements({
	facts = [],
	durationsMap = null,
	pools = null,
	seriesProgress = [],
	ratingsCount = 0,
	commentsCount = 0,
	authorPlayedCounts = new Map(),
	authorSamples = new Map(),
} = {}) {
	const samples = new Map();
	const counts = {
		p_veteran: 0,
		p_encyclopedist: 0,
		p_sprinter: 0,
		p_marathoner: 0,
		p_hardcore: 0,
		p_visual: 0,
		p_audiophile: 0,
		p_cinema_operator: 0,
		p_bookworm: 0,
		p_gambler: 0,
		p_hit_hunter: 0,
		p_pioneer: 0,
		p_retro: 0,
		p_series_collector: 0,
		p_critic: Math.max(0, Math.trunc(Number(ratingsCount) || 0)),
		p_community_voice: Math.max(0, Math.trunc(Number(commentsCount) || 0)),
		p_polyglot: 0,
	};

	let megaHits = 0;
	const topicCounts = new Map();
	const genreCounts = new Map();
	const kindCounts = new Map();
	const franchiseCounts = new Map();

	const validTopicKeys = new Set(PLAYER_TOPIC_DEFS.map(d => d.key));
	const validGenreKeys = new Set(PLAYER_GENRE_DEFS.map(d => d.key));
	const validKindKeys = new Set(PLAYER_KIND_DEFS.flatMap(d => d.keys));
	const poolFranchises = pools?.franchises ?? [];
	const poolFranchiseKeys = new Set(poolFranchises.map(f => f.key));

	for (const row of facts) {
		counts.p_veteran++;
		pushSample(samples, 'p_veteran', row);

		const q = Math.max(0, Number(row.question_count) || 0);
		counts.p_encyclopedist += q;

		// Длительность партии
		const { playSeconds } = resolvePackDuration(row, durationsMap);

		if (playSeconds > 0) {
			const bucket = durationBucketOf(playSeconds);

			if (bucket === 'under30') {
				counts.p_sprinter++;
				pushSample(samples, 'p_sprinter', row);
			} else if (bucket === '120-180' || bucket === '180plus') {
				counts.p_marathoner++;
				pushSample(samples, 'p_marathoner', row);
			}
		}

		// Игры и сложность (SIGame)
		const games = effectiveGames(row);

		if (row.stats_found === 1 && games >= 20 && row.take_percent !== null && row.take_percent !== undefined) {
			if (Number(row.take_percent) < 45) {
				counts.p_hardcore++;
				pushSample(samples, 'p_hardcore', row);
			}
		}

		if (games >= 1000) {
			counts.p_hit_hunter++;
			pushSample(samples, 'p_hit_hunter', row);

			if (games >= 10000) {
				megaHits++;
			}
		} else if (games >= 1 && games <= 25) {
			counts.p_pioneer++;
			pushSample(samples, 'p_pioneer', row);
		}

		// Медиа-рацион
		const ratios = mediaRatios(row);

		if (ratios) {
			if (ratios.image >= 0.60) {
				counts.p_visual++;
				pushSample(samples, 'p_visual', row);
			}

			if (ratios.audio >= 0.50) {
				counts.p_audiophile++;
				pushSample(samples, 'p_audiophile', row);
			}

			if (ratios.video >= 0.40) {
				counts.p_cinema_operator++;
				pushSample(samples, 'p_cinema_operator', row);
			}

			if (ratios.text >= 0.70) {
				counts.p_bookworm++;
				pushSample(samples, 'p_bookworm', row);
			}
		}

		// Спецвопросы
		if ((Number(row.special_count) || 0) >= 10) {
			counts.p_gambler++;
			pushSample(samples, 'p_gambler', row);
		}

		// Ретро (1950–1980-е >= 30%)
		if (isRetroPack(row)) {
			counts.p_retro++;
			pushSample(samples, 'p_retro', row);
		}

		// Не-RU паки
		if (isForeignLanguage(row)) {
			counts.p_polyglot++;
			pushSample(samples, 'p_polyglot', row);
		}

		// Тематики (primary_topic + music_packs)
		const pt = String(row.primary_topic || '');

		if (validTopicKeys.has(pt)) {
			topicCounts.set(pt, (topicCounts.get(pt) ?? 0) + 1);
			pushSample(samples, `pt_${pt}`, row);
		}

		if (pt !== 'music' && isMusicPack(row)) {
			topicCounts.set('music', (topicCounts.get('music') ?? 0) + 1);
			pushSample(samples, 'pt_music', row);
		}

		// Жанры (share >= 0.15 или questions >= 10)
		const genres = row.genres ? jsonOrDefault(row.genres, []) : [];

		if (Array.isArray(genres)) {
			const seenG = new Set();

			for (const g of genres) {
				const k = String(g?.key ?? '');

				if (!validGenreKeys.has(k) || seenG.has(k)) {
					continue;
				}

				if ((Number(g?.share) || 0) >= 0.15 || (Number(g?.questions) || 0) >= 10) {
					seenG.add(k);
					genreCounts.set(k, (genreCounts.get(k) ?? 0) + 1);
					pushSample(samples, `pg_${k}`, row);
				}
			}
		}

		// Подтемы солянок (other_kinds)
		const kinds = row.other_kinds ? jsonOrDefault(row.other_kinds, []) : [];

		if (Array.isArray(kinds)) {
			const seenK = new Set();

			for (const k of kinds) {
				const key = String(k?.key ?? '');

				if (!validKindKeys.has(key) || seenK.has(key)) {
					continue;
				}

				seenK.add(key);
				kindCounts.set(key, (kindCounts.get(key) ?? 0) + 1);
				pushSample(samples, `pk_${key}`, row);
			}
		}

		// Франшизы: засчитываются только паки, действительно посвящённые вселенной
		// (главная тема занимает >= subjectPackShare = 50% вопросов пака)
		const dedicated = dedicatedFranchiseOf(row);

		if (dedicated && poolFranchiseKeys.has(dedicated.key)) {
			franchiseCounts.set(dedicated.key, (franchiseCounts.get(dedicated.key) ?? 0) + 1);
			pushSample(samples, `pf_${dedicated.key}`, row);
		}
	}

	// Полностью закрытые авторские серии (>= 3 выпусков)
	const completedSeriesNames = [];

	for (const ser of seriesProgress ?? []) {
		if ((Number(ser?.total) || 0) >= 3 && (Number(ser?.played) || 0) >= Number(ser.total)) {
			counts.p_series_collector++;

			if (completedSeriesNames.length < SAMPLE_LIMIT) {
				completedSeriesNames.push(`${ser.name} (${ser.author})`);
			}
		}
	}

	const items = [];

	// 1. Общие достижения
	for (let i = 0; i < PLAYER_GENERAL_DEFS.length; i++) {
		const def = PLAYER_GENERAL_DEFS[i];
		const val = counts[def.id] ?? 0;
		const tier = evalTiers(val, def.thresholds);
		const item = {
			id: def.id,
			category: 'general',
			subkind: 'general',
			icon: def.icon,
			title: def.title,
			rule: def.rule,
			unit: def.unit,
			value: val,
			thresholds: def.thresholds,
			...tier,
			huntUrl: def.huntUrl,
			popularity: 10000 - i * 100,
			samples: samples.get(def.id) ?? [],
		};

		if (def.id === 'p_hit_hunter' && megaHits >= 5) {
			item.extraBadge = `Мегахиты: ${megaHits}`;
		}

		if (def.id === 'p_series_collector' && completedSeriesNames.length > 0) {
			item.extraNote = `Закрытые серии: ${completedSeriesNames.join(', ')}`;
		}

		items.push(item);
	}

	// 2.1 Главные тематики
	for (let i = 0; i < PLAYER_TOPIC_DEFS.length; i++) {
		const def = PLAYER_TOPIC_DEFS[i];
		const val = topicCounts.get(def.key) ?? 0;
		const tier = evalTiers(val, def.thresholds);

		items.push({
			id: def.id,
			category: 'topics',
			subkind: 'topic',
			icon: def.icon,
			title: def.title,
			rule: def.rule,
			unit: 'паков',
			value: val,
			thresholds: def.thresholds,
			...tier,
			huntUrl: `/?topic=${encodeURIComponent(def.key)}&hidePlayed=1`,
			popularity: 9000 - i * 80,
			samples: samples.get(def.id) ?? [],
		});
	}

	// 2.2 Топ-20 жанров
	for (let i = 0; i < PLAYER_GENRE_DEFS.length; i++) {
		const def = PLAYER_GENRE_DEFS[i];
		const val = genreCounts.get(def.key) ?? 0;
		const tier = evalTiers(val, def.thresholds);

		items.push({
			id: def.id,
			category: 'topics',
			subkind: 'genre',
			icon: 'tag',
			title: def.title,
			rule: def.rule,
			unit: 'паков',
			value: val,
			thresholds: def.thresholds,
			...tier,
			huntUrl: def.topic
				? `/?topic=${encodeURIComponent(def.topic)}&hidePlayed=1`
				: '/?hidePlayed=1',
			popularity: 7000 - i * 50,
			samples: samples.get(def.id) ?? [],
		});
	}

	// 2.3 Подтемы солянок (other_kinds)
	for (let i = 0; i < PLAYER_KIND_DEFS.length; i++) {
		const def = PLAYER_KIND_DEFS[i];
		let val = 0;
		let mergedSamples = [];

		if (def.keys.length === 1) {
			val = kindCounts.get(def.keys[0]) ?? 0;
			mergedSamples = samples.get(`pk_${def.keys[0]}`) ?? [];
		} else {
			// Для объединённых (bloggers + streamers) считаем уникальные паки
			const uniq = new Set();

			for (const row of facts) {
				const kinds = row.other_kinds ? jsonOrDefault(row.other_kinds, []) : [];

				if (Array.isArray(kinds) && kinds.some(k => def.keys.includes(String(k?.key ?? '')))) {
					uniq.add(row.pack_key ?? row.chosen_id);

					if (mergedSamples.length < SAMPLE_LIMIT) {
						mergedSamples.push(packRef(row));
					}
				}
			}

			val = uniq.size;
		}

		const tier = evalTiers(val, def.thresholds);

		items.push({
			id: def.id,
			category: 'topics',
			subkind: 'kind',
			icon: 'spark',
			title: def.title,
			rule: def.rule,
			unit: 'паков',
			value: val,
			thresholds: def.thresholds,
			...tier,
			huntUrl: `/?kind=${encodeURIComponent(def.huntKind)}&hidePlayed=1`,
			popularity: 6000 - i * 40,
			samples: mergedSamples,
		});
	}

	// 3. Франшизы (динамический пул >= 5 посвящённых вселенной паков)
	const franchiseSharePct = Math.round((settings.subjectPackShare ?? 0.5) * 100);

	for (const f of poolFranchises) {
		const val = franchiseCounts.get(f.key) ?? 0;
		const thresholds = franchiseThresholds(f.packs);
		const tier = evalTiers(val, thresholds);

		items.push({
			id: `pf_${f.key}`,
			category: 'franchises',
			subkind: 'franchise',
			title: f.name,
			rule: `Сыграно паков по вселенной «${f.name}» (от ${franchiseSharePct}% вопросов в паке; всего в библиотеке ${f.packs})`,
			unit: 'паков',
			value: val,
			poolSize: f.packs,
			thresholds,
			...tier,
			cover: f.logo || null,
			huntUrl: `/?subject=${encodeURIComponent(f.name)}&hidePlayed=1`,
			popularity: f.packs,
			samples: val > 0 ? (samples.get(`pf_${f.key}`) ?? []) : [],
		});
	}

	// 4. Авторы-коллекции (динамический пул >= 10 паков или топ-100 с >= 8)
	for (const a of pools?.authors ?? []) {
		const val = authorPlayedCounts instanceof Map ? (authorPlayedCounts.get(a.key) ?? 0) : 0;
		const thresholds = authorCollectionThresholds(a.packs);
		const tier = evalTiers(val, thresholds);

		items.push({
			id: `pa_${a.slug || a.key}`,
			category: 'authors',
			subkind: 'author',
			title: a.name,
			rule: `Сыграно паков автора ${a.name} (всего в библиотеке ${a.packs})`,
			unit: 'паков',
			value: val,
			poolSize: a.packs,
			thresholds,
			...tier,
			cover: a.logo || null,
			authorSlug: a.slug,
			huntUrl: `/?author=${encodeURIComponent(a.name)}&hidePlayed=1`,
			popularity: a.games || a.packs,
			samples: val > 0 && authorSamples instanceof Map ? (authorSamples.get(a.key) ?? []) : [],
		});
	}

	const { summary, categories } = summarizeCategories(PLAYER_CATEGORIES, items);
	const { preview, nearlyUnlocked } = pickPreviewAndNearly(items);

	return {
		role: 'player',
		summary,
		categories,
		preview,
		nearlyUnlocked,
		items,
	};
}

/**
 * Рассчитать все достижения АВТОРА (5 категорий, 26 достижений) с защитой от накруток.
 */
export function computeAuthorAchievements({
	facts = [],
	steamByPack = new Map(),
	steamTotals = { subscriptions: 0, views: 0 },
	streams = { total: 0, channels: 0, hours: 0 },
	community = { uniquePlayers: 0, subscribers: 0 },
	ratingsByPack = new Map(),
	place = null,
	collabPackIds = new Set(),
} = {}) {
	const samples = new Map();
	const themesData = computeAuthorThemesAndRounds(facts);
	const packRetentions = themesData.packRetentions ?? new Map();
	const seriesList = groupAuthorSeries(facts.map(row => ({
		...row,
		id: row.chosen_id ?? row.id,
	})));

	let totalGames = 0;
	let maxPackGames = 0;
	let maxPackRow = null;
	let totalShown = 0;

	let compStarted = 0;
	let compCompleted = 0;
	let compPacks = 0;

	let goldenBalance = 0;
	let challengeMaker = 0;
	let themeArchitect = 0;

	let totalQuestions = 0;
	const years = new Set();
	const topics = new Set();
	let updatedPacks = 0;
	let videoPacks = 0;
	let audioPacks = 0;
	let coverMagnet = 0;

	let hasSeriousPlagiarism = false;
	let repeatSum = 0;
	let repeatCount = 0;

	let rated80Packs = 0;
	let rated85Packs = 0;
	const minVotes = settings.minRatingsForScore ?? 3;

	for (const row of facts) {
		const pid = Number(row.chosen_id ?? row.id);
		const twins = Math.max(1, Number(row.stats_twins) || 1);
		const games = effectiveGames(row);

		totalGames += games;

		if (games > maxPackGames) {
			maxPackGames = games;
			maxPackRow = row;
		}

		if (row.stats_found === 1 && Number(row.shown) > 0) {
			totalShown += Math.round(Number(row.shown) / twins);
		}

		// Доигрываемость (строго twins = 1 и started >= 10)
		const started = Number(row.started_games) || 0;
		const completed = Math.min(started, Number(row.completed_games) || 0);
		let packCompPct = null;

		if (row.stats_found === 1 && twins === 1 && started >= 10) {
			compStarted += started;
			compCompleted += completed;
			compPacks++;
			packCompPct = (completed / started) * 100;
		}

		// Золотой баланс (take 50–75% И right >= 60% при >= 100 игр)
		if (
			row.stats_found === 1 && games >= 100
			&& row.take_percent !== null && row.take_percent !== undefined
			&& row.right_percent !== null && row.right_percent !== undefined
		) {
			const take = Number(row.take_percent);
			const right = Number(row.right_percent);

			if (take >= 50 && take <= 75 && right >= 60) {
				goldenBalance++;
				pushSample(samples, 'a_golden_balance', row);
			}

			// Творец испытаний (take < 45% И completion >= 40% при >= 100 игр)
			if (take < 45 && packCompPct !== null && packCompPct >= 40) {
				challengeMaker++;
				pushSample(samples, 'a_challenge_maker', row);
			}
		}

		// Архитектор тем (удержание до последнего основного раунда >= 70% при >= 200 игр)
		const lastRetention = packRetentions.get(pid);

		if (games >= 200 && lastRetention !== undefined && lastRetention >= 70) {
			themeArchitect++;
			pushSample(samples, 'a_theme_architect', row);
		}

		totalQuestions += Math.max(0, Number(row.question_count) || 0);

		const vkTs = Number(row.vk_ts) || 0;
		const fileTs = Number(row.file_ts) || 0;

		if (vkTs > 0) {
			const ms = vkTs < 1e12 ? vkTs * 1000 : vkTs;
			years.add(new Date(ms).getUTCFullYear());
		}

		if (vkTs > 0 && fileTs > 0) {
			const vMs = vkTs < 1e12 ? vkTs * 1000 : vkTs;
			const fMs = fileTs < 1e12 ? fileTs * 1000 : fileTs;

			if (fMs > vMs + DAY_MS) {
				updatedPacks++;
				pushSample(samples, 'a_perfectionist', row);
			}
		}

		const pt = String(row.primary_topic || '');

		if (pt && pt !== 'unknown' && pt !== 'misc') {
			topics.add(pt);
		}

		// Специализация по медиа (Режиссёр / Звукорежиссёр)
		const ratios = mediaRatios(row);

		if (ratios) {
			if (ratios.video >= 0.40) {
				videoPacks++;
				pushSample(samples, 'a_director', row);
			}

			if (ratios.audio >= 0.50) {
				audioPacks++;
				pushSample(samples, 'a_sound_engineer', row);
			}
		}

		// Коллаборации
		if (collabPackIds.has(pid)) {
			pushSample(samples, 'a_team_player', row);
		}

		// Steam CR >= 40% при views >= 1000
		const st = steamByPack instanceof Map ? steamByPack.get(pid) : null;

		if (st && st.views >= 1000 && st.subscriptions / st.views >= 0.40) {
			coverMagnet++;
			pushSample(samples, 'a_cover_magnet', row);
		}

		// Оригинальность и повторы
		if (SERIOUS_PLAGIARISM.has(String(row.plagiarism_kind || ''))) {
			hasSeriousPlagiarism = true;
		}

		if (row.repeat_share !== null && row.repeat_share !== undefined && Number.isFinite(Number(row.repeat_share))) {
			repeatSum += Number(row.repeat_share);
			repeatCount++;
		}

		// Оценки FirePacks (по правилам minRatingsForScore)
		const pk = String(row.pack_key ?? '');
		const rt = ratingsByPack instanceof Map ? ratingsByPack.get(pk) : null;

		if (rt && rt.count >= minVotes) {
			const avg = rt.sum / rt.count;

			if (avg >= 8.0) {
				rated80Packs++;
				pushSample(samples, 'a_highest_mark', row);
			}

			if (avg >= 8.5) {
				rated85Packs++;
			}
		}
	}

	const maxSeriesLen = seriesList.reduce((best, s) => Math.max(best, Number(s.packs) || 0), 0);
	const avgComp = compStarted > 0 ? round1((compCompleted / compStarted) * 100) : 0;
	const retentionQualified = compPacks >= 3 && compStarted >= 500;
	const avgRepeat = repeatCount > 0 ? repeatSum / repeatCount : 0;
	const cleanEligible = !hasSeriousPlagiarism && avgRepeat <= 0.03;

	const items = [];

	for (let i = 0; i < AUTHOR_ACHIEVEMENT_DEFS.length; i++) {
		const def = AUTHOR_ACHIEVEMENT_DEFS[i];
		let value = 0;
		let tier;
		let extraNote = '';
		let blocked = false;
		let itemSamples = samples.get(def.id) ?? [];

		switch (def.id) {
			case 'a_lobby_conqueror':
				value = totalGames;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_hitmaker':
				value = maxPackGames;
				tier = evalTiers(value, def.thresholds);
				if (maxPackRow && maxPackGames > 0) itemSamples = [packRef(maxPackRow)];
				break;
			case 'a_million_questions':
				value = totalShown;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_firepacks_favorite':
				value = Math.max(0, Math.trunc(Number(community?.uniquePlayers) || 0));
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_peoples_author':
				value = Math.max(0, Math.trunc(Number(community?.subscribers) || 0));
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_retention_master': {
				value = retentionQualified ? avgComp : 0;
				tier = evalTiers(value, def.thresholds);
				if (retentionQualified && tier.level > 0 && !tier.maxed) {
					const span = Math.max(1, tier.nextTarget - tier.prevTarget);
					tier.pct = Math.min(99, Math.max(0, Math.round(((value - tier.prevTarget) / span) * 100)));
				}
				if (!retentionQualified) {
					blocked = true;
					extraNote = `Нужно ≥ 3 паков и ≥ 500 партий (сейчас ${compPacks} / ${compStarted})`;
				}
				break;
			}
			case 'a_golden_balance':
				value = goldenBalance;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_challenge_maker':
				value = challengeMaker;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_theme_architect':
				value = themeArchitect;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_arsenal':
				value = facts.length;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_question_factory':
				value = totalQuestions;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_showrunner':
				value = maxSeriesLen;
				tier = evalTiers(value, def.thresholds);
				if (seriesList.length > 0 && maxSeriesLen > 0) {
					const topSer = [...seriesList].sort((a, b) => (Number(b.packs) || 0) - (Number(a.packs) || 0))[0];
					if (topSer?.name) extraNote = `Серия: «${topSer.name}»`;
				}
				break;
			case 'a_longevity':
				value = years.size;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_versatile':
				value = topics.size;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_perfectionist':
				value = updatedPacks;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_team_player':
				value = collabPackIds.size;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_director':
				value = videoPacks;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_sound_engineer':
				value = audioPacks;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_steam_star':
				value = Math.max(0, Math.trunc(Number(steamTotals?.subscriptions) || 0));
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_cover_magnet':
				value = coverMagnet;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_on_screen':
				value = Math.max(0, Math.trunc(Number(streams?.total) || 0));
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_streamer_favorite':
				value = Math.max(0, Math.trunc(Number(streams?.channels) || 0));
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_prime_time':
				value = round1(Math.max(0, Number(streams?.hours) || 0));
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_original_hand':
				value = cleanEligible ? facts.length : 0;
				tier = evalTiers(value, def.thresholds);
				if (!cleanEligible) {
					blocked = true;
					extraNote = hasSeriousPlagiarism
						? 'Есть паки с признаками заимствования'
						: `Средние повторы ${round1(avgRepeat * 100)}% (порог ≤ 3%)`;
				}
				break;
			case 'a_highest_mark': {
				// Ур. I: 1 пак >= 8.0 · Ур. II: 3 пака >= 8.0 · Ур. III: 5 паков >= 8.5
				let level = 0;
				if (rated80Packs >= 1) level = 1;
				if (rated80Packs >= 3) level = 2;
				if (rated85Packs >= 5) level = 3;
				const nextTarget = level === 0 ? 1 : (level === 1 ? 3 : 5);
				const currentForNext = level >= 2 ? rated85Packs : rated80Packs;
				const maxed = level >= 3;
				const pct = maxed ? 100 : Math.min(99, Math.floor((currentForNext / nextTarget) * 100));
				value = level >= 2 ? rated85Packs : rated80Packs;
				tier = {
					level,
					maxLevel: 3,
					nextTarget,
					prevTarget: 0,
					pct,
					maxed,
					tierLabels: ['1 пак ≥ 8.0', '3 пака ≥ 8.0', '5 паков ≥ 8.5'],
				};
				extraNote = `Минимум ${minVotes} оценок на пак`;
				break;
			}
			case 'a_top_rating':
				value = place ? Math.trunc(Number(place)) : 0;
				tier = evalRankTiers(place, def.thresholds);
				break;
			default:
				tier = evalTiers(0, def.thresholds);
		}

		items.push({
			id: def.id,
			category: def.category,
			icon: def.icon,
			title: def.title,
			rule: def.rule,
			unit: def.unit,
			isRank: Boolean(def.isRank),
			value,
			thresholds: def.thresholds,
			...tier,
			blocked,
			extraNote: extraNote || undefined,
			popularity: 10000 - i * 100,
			samples: itemSamples,
		});
	}

	const { summary, categories } = summarizeCategories(AUTHOR_CATEGORIES, items);
	const { preview, nearlyUnlocked } = pickPreviewAndNearly(items);

	return {
		role: 'author',
		summary,
		categories,
		preview,
		nearlyUnlocked,
		items,
	};
}
