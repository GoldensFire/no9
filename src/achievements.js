// Движок расчёта достижений игрока и автора:
//   - buildAchievementsPools: предрасчёт динамических пулов франшиз (>= 5 паков,
//     официальные /subject-icons/<slug>.avif) и авторов-коллекций (>= 10 паков или
//     топ-100 с >= 8 паками, приоритет аватара подтверждённого автора) + Топ-10 авторов;
//   - computePlayerAchievements: 5 основных категорий (118 статических, в т.ч. 6 скрытых
//     секретных до открытия) + 2 коллекционные (Франшизы, Авторы), очки AP и честный %;
//   - computeAuthorAchievements: 6 категорий (42 достижения).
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
import { HOLIDAYS } from './names.js';
import { subjectKey, groupSubjects } from './subject.js';
import { isAreaName } from './franchise.js';
import { resolvePackDuration, durationBucketOf } from './profile-stats.js';
import { computeAuthorThemesAndRounds } from './profile-stats-deep.js';
import {
	PLAYER_CATEGORIES,
	PLAYER_GENERAL_DEFS,
	PLAYER_TOPIC_DEFS,
	PLAYER_FORMAT_DEFS,
	PLAYER_GENRE_DEFS,
	PLAYER_KIND_DEFS,
	PLAYER_ERA_DEFS,
	PLAYER_COMMUNITY_DEFS,
	PLAYER_SPECIAL_DEFS,
	AUTHOR_CATEGORIES,
	AUTHOR_ACHIEVEMENT_DEFS,
	FRANCHISE_STOPWORDS,
	HOLIDAY_SUBJECT_KEYS,
	SECRET_MASK_TITLE,
	SECRET_MASK_RULE,
	normalizeFranchiseBase,
	evalTiers,
	evalRankTiers,
	authorCollectionThresholds,
	franchiseThresholds,
	achievementPoints,
	staticAchievementCover,
} from './achievements-data.js';

const DAY_MS = 86_400_000;
const MB = 1024 * 1024;
const SERIOUS_PLAGIARISM = new Set(['partial', 'pack', 'compiled']);
const SAMPLE_LIMIT = 5;
const MIN_FRANCHISE_POOL_PACKS = 5;

const round1 = value => Math.round(value * 10) / 10;

const HOLIDAY_NAME_TO_KEY = new Map(
	Object.entries(HOLIDAYS).map(([key, name]) => [name.toLowerCase(), key]),
);

const HOLIDAY_SUBJECT_TO_KEY = new Map([
	['novyi god', 'newyear'],
	['8 marta', 'mar8'],
	['den svyatogo valentina', 'valentine'],
	['1 aprelya', 'aprilfools'],
	['hellouin', 'halloween'],
	['23 fevralya', 'feb23'],
	['den pobedy', 'may9'],
	['pasha', 'easter'],
]);

function subjectIconPath(key) {
	const slug = String(key ?? '').trim().replace(/[^a-z0-9]+/g, '-');
	return slug ? `/subject-icons/${slug}.avif` : null;
}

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

function mediaInfo(row) {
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
		allFour: text > 0 && image > 0 && audio > 0 && video > 0,
	};
}

function decadeSharesOf(row) {
	const decades = row.decades ? jsonOrDefault(row.decades, []) : [];

	if (!Array.isArray(decades) || decades.length === 0) {
		return null;
	}

	let total = 0;
	let retro = 0;
	let d90 = 0;
	let d00 = 0;
	let d10 = 0;
	let d20 = 0;

	for (const entry of decades) {
		const dec = Number(entry?.key);
		const q = Number(entry?.questions) || 0;

		if (!Number.isFinite(dec) || q <= 0) {
			continue;
		}

		total += q;

		if (dec >= 1950 && dec <= 1980) retro += q;
		else if (dec === 1990) d90 += q;
		else if (dec === 2000) d00 += q;
		else if (dec === 2010) d10 += q;
		else if (dec === 2020) d20 += q;
	}

	if (total <= 0) {
		return null;
	}

	return {
		retro: retro / total,
		d90: d90 / total,
		d00: d00 / total,
		d10: d10 / total,
		d20: d20 / total,
	};
}

function originSharesOf(row) {
	const origins = row.origins ? jsonOrDefault(row.origins, []) : [];

	if (!Array.isArray(origins) || origins.length === 0) {
		return null;
	}

	let su = 0;
	let ru = 0;

	for (const entry of origins) {
		const key = String(entry?.key ?? '');
		const share = Number(entry?.share) || 0;

		if (key === 'su') su = share;
		else if (key === 'ru') ru = share;
	}

	return { su, ru };
}

function packHolidays(row) {
	const minShare = settings.subjectPackShare ?? 0.5;
	const found = new Set();

	const franchises = row.franchises ? jsonOrDefault(row.franchises, []) : [];

	if (Array.isArray(franchises)) {
		for (const item of franchises) {
			const name = String(item?.name ?? '').trim();

			if (!name) continue;

			if (item.kind === 'holiday' && (Number(item.share) || 0) >= minShare) {
				const byName = HOLIDAY_NAME_TO_KEY.get(name.toLowerCase());
				const bySubj = HOLIDAY_SUBJECT_TO_KEY.get(subjectKey(name));
				const key = byName || bySubj;

				if (key) {
					found.add(key);
				}
			}
		}
	}

	// Запасной путь через franchise_top (для паков со старой разметкой без item.kind)
	if (found.size === 0 && (Number(row.franchise_top_share) || 0) >= minShare) {
		const topName = String(row.franchise_top ?? '').trim();

		if (topName) {
			const bySubj = HOLIDAY_SUBJECT_TO_KEY.get(subjectKey(topName));

			if (bySubj) {
				found.add(bySubj);
			}
		}
	}

	return [...found];
}

function packLangCode(row) {
	const full = String(row.language_ai || row.language || '').trim().toLowerCase();

	if (!full || full === 'other' || full === 'unknown' || full === 'und') {
		return '';
	}

	const raw = full.slice(0, 2);

	if (!raw || raw === 'un' || raw === 'ot' || !/^[a-z]{2}$/.test(raw)) {
		return '';
	}

	return raw;
}

function isForeignLanguage(row) {
	const code = packLangCode(row);
	return Boolean(code && code !== 'ru');
}

function isMusicPack(row) {
	if (row.primary_topic === 'music') {
		return true;
	}

	const shares = row.topic_shares ? jsonOrDefault(row.topic_shares, null) : null;
	const musicShare = Number(shares?.music) || 0;
	return musicShare >= 0.50;
}

/**
 * Проверить, является ли пак действительно паком по одной конкретной вселенной/франшизе
 * (доля главного предмета >= settings.subjectPackShare = 50% вопросов пака),
 * исключая праздники, области знаний и общие слова.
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
 *   - franchises: канонические вселенные с >= 5 посвящёнными им ok-паками
 *     (официальный /subject-icons/<slug>.avif + запасная обложка лучшего пака);
 *   - authors: авторы с >= 10 ok-паками + топ-100 по играм с >= 8 паками
 *     (приоритет аватара подтверждённого автора, затем обложка лучшего пака);
 *   - top10AuthorKeys: Топ-10 авторов рейтинга по партиям (для секретного «Гость Зала славы»).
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
			icon: subjectIconPath(group.key),
			logo: resolveCover(best?.bestLogo || '', useThumbName),
		});
	}

	franchises.sort((a, b) => b.packs - a.packs || a.name.localeCompare(b.name, 'ru'));

	// Все авторы для Топ-10 и пула авторов-коллекций
	const allAuthors = [];
	const byAuthor = new Map();

	for (const row of authorRows ?? []) {
		const key = String(row.canon_key ?? '').trim();

		if (!key) {
			continue;
		}

		const packs = Math.trunc(Number(row.packs) || 0);
		const name = String(row.canon_name ?? '').trim();

		if (!name || packs <= 0) {
			continue;
		}

		const games = Math.max(0, Math.round(Number(row.games) || 0));
		const slug = String(row.slug || authorSlug(name));
		const logo = resolveCover(row.best_logo || '', useThumbName);
		const avatar = row.avatar ? String(row.avatar) : null;
		const rec = { key, name, slug, packs, games, logo, avatar };

		allAuthors.push(rec);

		if (packs >= 8) {
			byAuthor.set(key, rec);
		}
	}

	const top10AuthorKeys = [...allAuthors]
		.sort((a, b) => b.games - a.games || b.packs - a.packs)
		.slice(0, 10)
		.map(item => item.key);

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
		top10AuthorKeys,
	};
}

/** Подобрать топ-4 превью открытых и 2–4 «почти открытых» карточки (60–99%, без скрытых секретных). */
function pickPreviewAndNearly(items) {
	const unlocked = items.filter(item => item.level > 0);
	const preview = [...unlocked]
		.sort((a, b) =>
			b.level - a.level
			|| (b.maxed ? 1 : 0) - (a.maxed ? 1 : 0)
			|| (b.secret ? 1 : 0) - (a.secret ? 1 : 0)
			|| b.pct - a.pct
			|| (b.popularity ?? 0) - (a.popularity ?? 0),
		)
		.slice(0, 4)
		.map(item => item.id);

	const previewSet = new Set(preview);
	const notMaxed = items.filter(item =>
		!previewSet.has(item.id)
		&& !item.maxed
		&& !item.blocked
		&& !item.secretLocked
		&& item.nextTarget > 0,
	);
	let nearly = notMaxed.filter(item => item.pct >= 60 && item.pct < 100);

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
			if (nearly.length >= 4) break;
		}
	}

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
	const collectionKeys = new Set(categories.filter(c => c.isCollection).map(c => c.key));
	const byCat = new Map(categories.map(cat => [cat.key, {
		key: cat.key,
		title: cat.title,
		isCollection: Boolean(cat.isCollection),
		unlocked: 0,
		total: 0,
		earnedLevels: 0,
		maxLevels: 0,
	}]));

	let unlocked = 0;
	let earnedLevels = 0;
	let maxLevels = 0;
	let staticUnlocked = 0;
	let staticTotal = 0;
	let franchisesUnlocked = 0;
	let franchisesTotal = 0;
	let authorsUnlocked = 0;
	let authorsTotal = 0;
	let maxedCount = 0;
	let points = 0;

	for (const item of items) {
		const bucket = byCat.get(item.category);
		const isCol = collectionKeys.has(item.category);
		const ap = achievementPoints(item);
		item.points = ap;
		points += ap;

		if (bucket) {
			bucket.total++;
			bucket.earnedLevels += item.level;
			bucket.maxLevels += item.maxLevel;

			if (item.level > 0) {
				bucket.unlocked++;
			}
		}

		if (isCol) {
			if (item.category === 'franchises') {
				franchisesTotal++;
				if (item.level > 0) franchisesUnlocked++;
			} else if (item.category === 'authors') {
				authorsTotal++;
				if (item.level > 0) authorsUnlocked++;
			}
		} else {
			staticTotal++;
			if (item.level > 0) staticUnlocked++;
		}

		if (item.level > 0) {
			unlocked++;
		}

		if (item.maxed) {
			maxedCount++;
		}

		earnedLevels += item.level;
		maxLevels += item.maxLevel;
	}

	const staticPct = staticTotal > 0 ? Math.round((staticUnlocked / staticTotal) * 100) : 0;

	return {
		summary: {
			unlocked,
			total: items.length,
			earnedLevels,
			maxLevels,
			staticUnlocked,
			staticTotal,
			staticPct,
			franchisesUnlocked,
			franchisesTotal,
			authorsUnlocked,
			authorsTotal,
			maxedCount,
			points,
		},
		categories: [...byCat.values()],
	};
}

/**
 * Рассчитать все достижения ИГРОКА за один проход по его сыгранным пакам и счётчикам сообщества.
 */
export function computePlayerAchievements({
	facts = [],
	durationsMap = null,
	pools = null,
	seriesProgress = [],
	ratingsCount = 0,
	commentsCount = 0,
	plannedCount = 0,
	friendsCount = 0,
	sharedEveningCount = 0,
	subsCount = 0,
	commentLikesCount = 0,
	playedMonthsCount = 0,
	accountAgeDays = 0,
	linkedPlatformsCount = 0,
	memePackKeys = null,
	authorUnlockedCount = 0,
	authorPlayedCounts = new Map(),
	authorSamples = new Map(),
} = {}) {
	const samples = new Map();
	const counts = {
		// Вехи и стиль (28)
		p_veteran: 0,
		p_encyclopedist: 0,
		p_sprinter: 0,
		p_marathoner: 0,
		p_hardcore: 0,
		p_chill: 0,
		p_berserk: 0,
		p_giant_packs: 0,
		p_heavyweight: 0,
		p_visual: 0,
		p_audiophile: 0,
		p_cinema_operator: 0,
		p_bookworm: 0,
		p_multimedia: 0,
		p_gambler: 0,
		p_pure_classic: 0,
		p_cat_lover: 0,
		p_auctioneer: 0,
		p_mono_subject: 0,
		p_meme_lord: 0,
		p_finisher: 0,
		p_multiround: 0,
		p_no_repeats: 0,
		p_hit_hunter: 0,
		p_pioneer: 0,
		p_trailblazer: 0,
		p_series_collector: 0,
		p_polyglot: 0,
		// Эпохи и праздники (10)
		p_retro: 0,
		p_era_90s: 0,
		p_era_00s: 0,
		p_era_10s: 0,
		p_era_20s: 0,
		p_origin_su: 0,
		p_origin_ru: 0,
		p_hol_newyear: 0,
		p_hol_spirit: 0,
		p_hol_calendar: 0,
		// Сообщество (10)
		p_critic: Math.max(0, Math.trunc(Number(ratingsCount) || 0)),
		p_community_voice: Math.max(0, Math.trunc(Number(commentsCount) || 0)),
		p_planner: Math.max(0, Math.trunc(Number(plannedCount) || 0)),
		p_friends_circle: Math.max(0, Math.trunc(Number(friendsCount) || 0)),
		p_shared_evening: Math.max(0, Math.trunc(Number(sharedEveningCount) || 0)),
		p_loyal_sub: Math.max(0, Math.trunc(Number(subsCount) || 0)),
		p_crowd_favorite: Math.max(0, Math.trunc(Number(commentLikesCount) || 0)),
		p_regular_months: Math.max(0, Math.trunc(Number(playedMonthsCount) || 0)),
		p_old_timer: Math.max(0, Math.trunc(Number(accountAgeDays) || 0)),
		p_all_linked: Math.max(0, Math.trunc(Number(linkedPlatformsCount) || 0)),
	};

	let megaHits = 0;
	let heavy200 = 0;
	const uniqueHolidays = new Set();
	const uniqueLangs = new Set();

	const topicCounts = new Map();
	const formatCounts = new Map();
	const genreDefCounts = new Map();
	const kindCounts = new Map();
	const franchiseCounts = new Map();

	const validTopicKeys = new Set(PLAYER_TOPIC_DEFS.map(d => d.key));
	const genreDefsByKey = new Map();

	for (const def of PLAYER_GENRE_DEFS) {
		const list = genreDefsByKey.get(def.key) ?? [];
		list.push(def);
		genreDefsByKey.set(def.key, list);
	}

	const validKindKeys = new Set(PLAYER_KIND_DEFS.flatMap(d => d.keys));
	const poolFranchises = pools?.franchises ?? [];
	const poolFranchiseKeys = new Set(poolFranchises.map(f => f.key));

	for (const row of facts) {
		counts.p_veteran++;
		pushSample(samples, 'p_veteran', row);

		const q = Math.max(0, Number(row.question_count) || 0);
		counts.p_encyclopedist += q;

		if (q >= 200) {
			counts.p_giant_packs++;
			pushSample(samples, 'p_giant_packs', row);
		}

		const size = Math.max(0, Number(row.size) || 0);

		if (size >= 100 * MB) {
			counts.p_heavyweight++;
			pushSample(samples, 'p_heavyweight', row);

			if (size >= 200 * MB) {
				heavy200++;
				pushSample(samples, 'ps_heavy_metal', row);
			}
		}

		if ((Number(row.round_count) || 0) >= 5) {
			counts.p_multiround++;
			pushSample(samples, 'p_multiround', row);
		}

		if (row.repeat_share !== null && row.repeat_share !== undefined && Number(row.repeat_share) === 0) {
			counts.p_no_repeats++;
			pushSample(samples, 'p_no_repeats', row);
		}

		if ((Number(row.franchise_top_share) || 0) >= 0.80) {
			counts.p_mono_subject++;
			pushSample(samples, 'p_mono_subject', row);
		}

		const pk = String(row.pack_key ?? '');

		if (row.is_meme === 1 || (memePackKeys instanceof Set && pk && memePackKeys.has(pk))) {
			counts.p_meme_lord++;
			pushSample(samples, 'p_meme_lord', row);
		}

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

		// Игры, сложность и доигрываемость (SIGame)
		const games = effectiveGames(row);
		const twins = Math.max(1, Number(row.stats_twins) || 1);
		const started = Number(row.started_games) || 0;
		const completed = Math.min(started, Number(row.completed_games) || 0);

		if (row.stats_found === 1 && games >= 20 && row.take_percent !== null && row.take_percent !== undefined) {
			const take = Number(row.take_percent);

			if (take < 45) {
				counts.p_hardcore++;
				pushSample(samples, 'p_hardcore', row);
			}

			if (take < 35) {
				counts.p_berserk++;
				pushSample(samples, 'p_berserk', row);
			}

			if (take >= 70) {
				counts.p_chill++;
				pushSample(samples, 'p_chill', row);
			}
		}

		if (row.stats_found === 1 && twins === 1 && started >= 50 && completed / started >= 0.65) {
			counts.p_finisher++;
			pushSample(samples, 'p_finisher', row);
		}

		if (games >= 1000) {
			counts.p_hit_hunter++;
			pushSample(samples, 'p_hit_hunter', row);

			if (games >= 10000) {
				megaHits++;
				pushSample(samples, 'ps_megahit_hunter', row);
			}
		} else if (games >= 1 && games <= 25) {
			counts.p_pioneer++;
			pushSample(samples, 'p_pioneer', row);
		} else if (games === 0) {
			counts.p_trailblazer++;
			pushSample(samples, 'p_trailblazer', row);
			pushSample(samples, 'ps_underground_legend', row);
		}

		// Медиа-рацион
		const media = mediaInfo(row);

		if (media) {
			if (media.image >= 0.60) {
				counts.p_visual++;
				pushSample(samples, 'p_visual', row);
			}

			if (media.audio >= 0.50) {
				counts.p_audiophile++;
				pushSample(samples, 'p_audiophile', row);
			}

			if (media.video >= 0.40) {
				counts.p_cinema_operator++;
				pushSample(samples, 'p_cinema_operator', row);
			}

			if (media.text >= 0.70) {
				counts.p_bookworm++;
				pushSample(samples, 'p_bookworm', row);
			}

			if (media.allFour) {
				counts.p_multimedia++;
				pushSample(samples, 'p_multimedia', row);
			}
		}

		// Спецвопросы
		const specCount = Math.max(0, Number(row.special_count) || 0);

		if (specCount >= 10) {
			counts.p_gambler++;
			pushSample(samples, 'p_gambler', row);
		} else if (specCount === 0) {
			counts.p_pure_classic++;
			pushSample(samples, 'p_pure_classic', row);
		}

		if (row.special_stat) {
			const st = jsonOrDefault(row.special_stat, null);

			if (st && typeof st === 'object') {
				if ((Number(st.cat) || 0) >= 5) {
					counts.p_cat_lover++;
					pushSample(samples, 'p_cat_lover', row);
				}

				if ((Number(st.auction) || 0) >= 5) {
					counts.p_auctioneer++;
					pushSample(samples, 'p_auctioneer', row);
				}
			}
		}

		// Эпохи (десятилетия)
		const decs = decadeSharesOf(row);

		if (decs) {
			if (decs.retro >= 0.30) {
				counts.p_retro++;
				pushSample(samples, 'p_retro', row);
			}

			if (decs.d90 >= 0.30) {
				counts.p_era_90s++;
				pushSample(samples, 'p_era_90s', row);
			}

			if (decs.d00 >= 0.30) {
				counts.p_era_00s++;
				pushSample(samples, 'p_era_00s', row);
			}

			if (decs.d10 >= 0.30) {
				counts.p_era_10s++;
				pushSample(samples, 'p_era_10s', row);
			}

			if (decs.d20 >= 0.40) {
				counts.p_era_20s++;
				pushSample(samples, 'p_era_20s', row);
			}
		}

		// Происхождение (СССР / Россия)
		const orig = originSharesOf(row);

		if (orig) {
			if (orig.su >= 0.40) {
				counts.p_origin_su++;
				pushSample(samples, 'p_origin_su', row);
			}

			if (orig.ru >= 0.40) {
				counts.p_origin_ru++;
				pushSample(samples, 'p_origin_ru', row);
			}
		}

		// Праздники
		const hols = packHolidays(row);

		if (hols.length > 0) {
			counts.p_hol_spirit++;
			pushSample(samples, 'p_hol_spirit', row);

			if (hols.includes('newyear')) {
				counts.p_hol_newyear++;
				pushSample(samples, 'p_hol_newyear', row);
			}

			for (const h of hols) {
				uniqueHolidays.add(h);
			}
		}

		// Языки
		const lang = packLangCode(row);

		if (lang) {
			uniqueLangs.add(lang);

			if (lang !== 'ru') {
				counts.p_polyglot++;
				pushSample(samples, 'p_polyglot', row);
			}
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

		// Носители / форматы (forms)
		const forms = row.forms ? jsonOrDefault(row.forms, []) : [];
		const formTopic = String(row.form_topic || '');

		if (Array.isArray(forms) && forms.length > 0) {
			for (const def of PLAYER_FORMAT_DEFS) {
				if (def.formTopics && !def.formTopics.includes(formTopic)) continue;

				const hit = forms.some(f =>
					String(f?.key ?? '') === def.key
					&& ((Number(f?.share) || 0) >= 0.25 || (Number(f?.questions) || 0) >= 10),
				);

				if (hit) {
					formatCounts.set(def.id, (formatCounts.get(def.id) ?? 0) + 1);
					pushSample(samples, def.id, row);
				}
			}
		}

		// Жанры (с учётом genre_topic — фикс перекрёстных ключей вроде retro/soviet/sport)
		const genres = row.genres ? jsonOrDefault(row.genres, []) : [];
		const genreTopic = String(row.genre_topic || '');

		if (Array.isArray(genres)) {
			const seenDefIds = new Set();

			for (const g of genres) {
				const k = String(g?.key ?? '');
				const defs = genreDefsByKey.get(k);

				if (!defs) continue;

				if ((Number(g?.share) || 0) < 0.15 && (Number(g?.questions) || 0) < 10) {
					continue;
				}

				for (const def of defs) {
					if (seenDefIds.has(def.id)) continue;

					if (Array.isArray(def.matchTopics) && def.matchTopics.length > 0) {
						if (!genreTopic || !def.matchTopics.includes(genreTopic)) {
							continue;
						}
					}

					seenDefIds.add(def.id);
					genreDefCounts.set(def.id, (genreDefCounts.get(def.id) ?? 0) + 1);
					pushSample(samples, def.id, row);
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

		// Франшизы (>= 50% вопросов пака)
		const dedicated = dedicatedFranchiseOf(row);

		if (dedicated && poolFranchiseKeys.has(dedicated.key)) {
			franchiseCounts.set(dedicated.key, (franchiseCounts.get(dedicated.key) ?? 0) + 1);
			pushSample(samples, `pf_${dedicated.key}`, row);
		}
	}

	counts.p_hol_calendar = uniqueHolidays.size;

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
	const tierById = new Map();

	const pushDefGroup = (defs, subkind, basePop, stepPop) => {
		for (let i = 0; i < defs.length; i++) {
			const def = defs[i];
			const val = counts[def.id] ?? 0;
			const tier = evalTiers(val, def.thresholds);
			tierById.set(def.id, tier);

			const item = {
				id: def.id,
				category: def.category,
				subkind,
				icon: def.icon,
				cover: staticAchievementCover(def),
				title: def.title,
				rule: def.rule,
				unit: def.unit,
				value: val,
				thresholds: def.thresholds,
				...tier,
				huntUrl: def.huntUrl,
				popularity: basePop - i * stepPop,
				samples: samples.get(def.id) ?? [],
			};

			if (def.id === 'p_series_collector' && completedSeriesNames.length > 0) {
				item.extraNote = `Закрытые серии: ${completedSeriesNames.join(', ')}`;
			}

			items.push(item);
		}
	};

	// 1. Вехи и стиль (28)
	pushDefGroup(PLAYER_GENERAL_DEFS, 'general', 10000, 60);

	// 2.1 Главные тематики (10)
	for (let i = 0; i < PLAYER_TOPIC_DEFS.length; i++) {
		const def = PLAYER_TOPIC_DEFS[i];
		const val = topicCounts.get(def.key) ?? 0;
		const tier = evalTiers(val, def.thresholds);
		tierById.set(def.id, tier);

		items.push({
			id: def.id,
			category: 'topics',
			subkind: 'topic',
			icon: def.icon,
			cover: staticAchievementCover(def),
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

	// 2.1b Форматы / носители (1)
	for (let i = 0; i < PLAYER_FORMAT_DEFS.length; i++) {
		const def = PLAYER_FORMAT_DEFS[i];
		const val = formatCounts.get(def.id) ?? 0;
		const tier = evalTiers(val, def.thresholds);
		tierById.set(def.id, tier);

		items.push({
			id: def.id,
			category: 'topics',
			subkind: 'format',
			icon: def.icon,
			cover: staticAchievementCover(def),
			title: def.title,
			rule: def.rule,
			unit: 'паков',
			value: val,
			thresholds: def.thresholds,
			...tier,
			huntUrl: def.huntUrl,
			popularity: 8200 - i * 60,
			samples: samples.get(def.id) ?? [],
		});
	}

	// 2.2 Жанры (36)
	for (let i = 0; i < PLAYER_GENRE_DEFS.length; i++) {
		const def = PLAYER_GENRE_DEFS[i];
		const val = genreDefCounts.get(def.id) ?? 0;
		const tier = evalTiers(val, def.thresholds);
		tierById.set(def.id, tier);

		items.push({
			id: def.id,
			category: 'topics',
			subkind: 'genre',
			icon: 'tag',
			cover: staticAchievementCover(def),
			title: def.title,
			rule: def.rule,
			unit: 'паков',
			value: val,
			thresholds: def.thresholds,
			...tier,
			huntUrl: def.topic
				? `/?topic=${encodeURIComponent(def.topic)}&hidePlayed=1`
				: '/?hidePlayed=1',
			popularity: 7500 - i * 40,
			samples: samples.get(def.id) ?? [],
		});
	}

	// 2.3 Подтемы солянок (11)
	for (let i = 0; i < PLAYER_KIND_DEFS.length; i++) {
		const def = PLAYER_KIND_DEFS[i];
		let val = 0;
		let mergedSamples = [];

		if (def.keys.length === 1) {
			val = kindCounts.get(def.keys[0]) ?? 0;
			mergedSamples = samples.get(`pk_${def.keys[0]}`) ?? [];
		} else {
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
		tierById.set(def.id, tier);

		items.push({
			id: def.id,
			category: 'topics',
			subkind: 'kind',
			icon: 'spark',
			cover: staticAchievementCover(def),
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

	// 3. Эпохи и праздники (10)
	pushDefGroup(PLAYER_ERA_DEFS, 'era', 5500, 50);

	// 4. Сообщество и активность (10)
	pushDefGroup(PLAYER_COMMUNITY_DEFS, 'community', 5000, 50);

	// 6. Франшизы (считаем до Особых, чтобы посчитать «Повелитель вселенных»)
	const franchiseSharePct = Math.round((settings.subjectPackShare ?? 0.5) * 100);
	const franchiseItems = [];
	let unlockedFranchiseCount = 0;

	for (const f of poolFranchises) {
		const val = franchiseCounts.get(f.key) ?? 0;
		const thresholds = franchiseThresholds(f.packs);
		const tier = evalTiers(val, thresholds);

		if (tier.level > 0) {
			unlockedFranchiseCount++;
		}

		franchiseItems.push({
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
			cover: f.icon || f.logo || null,
			fallbackCover: f.logo || null,
			isSubjectIcon: Boolean(f.icon),
			huntUrl: `/?subject=${encodeURIComponent(f.name)}&hidePlayed=1`,
			popularity: f.packs,
			samples: val > 0 ? (samples.get(`pf_${f.key}`) ?? []) : [],
		});
	}

	// 7. Авторы-коллекции (считаем до Особых, чтобы посчитать «Ценитель авторства»)
	const authorItems = [];
	let unlockedAuthorColCount = 0;

	for (const a of pools?.authors ?? []) {
		const val = authorPlayedCounts instanceof Map ? (authorPlayedCounts.get(a.key) ?? 0) : 0;
		const thresholds = authorCollectionThresholds(a.packs);
		const tier = evalTiers(val, thresholds);

		if (tier.level > 0) {
			unlockedAuthorColCount++;
		}

		authorItems.push({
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
			cover: a.avatar || a.logo || null,
			fallbackCover: a.avatar ? (a.logo || null) : null,
			isAvatar: Boolean(a.avatar),
			authorSlug: a.slug,
			huntUrl: `/?author=${encodeURIComponent(a.name)}&hidePlayed=1`,
			popularity: a.games || a.packs,
			samples: val > 0 && authorSamples instanceof Map ? (authorSamples.get(a.key) ?? []) : [],
		});
	}

	// 5. Особые и секретные (12 одноуровневых)
	const mediaUnlockedCount = ['p_visual', 'p_audiophile', 'p_cinema_operator', 'p_bookworm']
		.filter(id => (tierById.get(id)?.level ?? 0) >= 1).length;
	const distinctTopicsPlayed = PLAYER_TOPIC_DEFS.filter(d => (topicCounts.get(d.key) ?? 0) >= 1).length;
	const top10HitCount = (pools?.top10AuthorKeys ?? [])
		.filter(k => (authorPlayedCounts instanceof Map ? (authorPlayedCounts.get(k) ?? 0) : 0) >= 1).length;

	const anyStandardPlayerUnlocked = items.some(it => it.level > 0)
		|| unlockedFranchiseCount > 0
		|| unlockedAuthorColCount > 0
		|| counts.p_veteran >= 1
		|| counts.p_critic >= 1;

	const specialValues = {
		ps_first_pack: counts.p_veteran,
		ps_first_rate: counts.p_critic,
		ps_all_elements: mediaUnlockedCount,
		ps_omni_taste: distinctTopicsPlayed,
		ps_universe_keeper: unlockedFranchiseCount,
		ps_author_scout: unlockedAuthorColCount,
		ps_megahit_hunter: megaHits,
		ps_underground_legend: counts.p_trailblazer,
		ps_heavy_metal: heavy200,
		ps_hall_of_fame: top10HitCount,
		ps_world_tour: uniqueLangs.size,
		ps_both_sides: authorUnlockedCount >= 1 && anyStandardPlayerUnlocked ? 1 : 0,
	};

	for (let i = 0; i < PLAYER_SPECIAL_DEFS.length; i++) {
		const def = PLAYER_SPECIAL_DEFS[i];
		const val = specialValues[def.id] ?? 0;
		const tier = evalTiers(val, def.thresholds);
		const isSecretLocked = Boolean(def.secret) && !(tier.level > 0);

		if (isSecretLocked) {
			items.push({
				id: def.id,
				category: 'special',
				subkind: 'special',
				secret: true,
				secretLocked: true,
				icon: 'lock',
				title: SECRET_MASK_TITLE,
				rule: SECRET_MASK_RULE,
				unit: '',
				value: 0,
				thresholds: [],
				level: 0,
				maxLevel: 1,
				nextTarget: null,
				prevTarget: 0,
				pct: 0,
				maxed: false,
				huntUrl: null,
				popularity: 4200 - i * 40,
				samples: [],
			});
			continue;
		}

		items.push({
			id: def.id,
			category: 'special',
			subkind: 'special',
			secret: Boolean(def.secret),
			icon: def.icon,
			cover: staticAchievementCover(def),
			title: def.title,
			rule: def.rule,
			unit: def.unit,
			value: val,
			thresholds: def.thresholds,
			...tier,
			huntUrl: def.huntUrl,
			popularity: 4500 - i * 40,
			samples: samples.get(def.id) ?? [],
		});
	}

	// Добавляем динамические разделы в конец массива
	items.push(...franchiseItems, ...authorItems);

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
 * Рассчитать все достижения АВТОРА (6 категорий, 42 достижения) с защитой от накруток.
 */
export function computeAuthorAchievements({
	facts = [],
	durationsMap = null,
	memePackKeys = null,
	steamByPack = new Map(),
	steamTotals = { subscriptions: 0, views: 0 },
	streams = { total: 0, channels: 0, hours: 0 },
	community = { uniquePlayers: 0, subscribers: 0, wishlisted: 0, comments: 0 },
	profileInfo = { hasAbout: false, packTextsCount: 0 },
	citedPacksCount = 0,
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
	let partySoul = 0;
	let themeArchitect = 0;

	let totalQuestions = 0;
	const years = new Set();
	const topics = new Set();
	const languages = new Set();
	let updatedPacks = 0;
	let epicScale = 0;
	let shortFilm = 0;
	let videoPacks = 0;
	let audioPacks = 0;
	let visualArtist = 0;
	let wordsmith = 0;
	let multimediaProd = 0;
	let monoAuthor = 0;
	let memeCreator = 0;
	let holidayHost = 0;
	let coverMagnet = 0;
	let coveredPacks = 0;
	let hasVkPack = false;
	let hasSteamPack = false;

	let hasSeriousPlagiarism = false;
	let repeatSum = 0;
	let repeatCount = 0;

	let rated80Packs = 0;
	let rated85Packs = 0;
	const minVotes = settings.minRatingsForScore ?? 3;

	for (const row of facts) {
		const pid = Number(row.chosen_id ?? row.id);
		const pk = String(row.pack_key ?? '');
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

		// Платформы (ВК vs Steam) и обложки
		const srcKey = String(row.source_key ?? '');
		const isSteamRow = srcKey.startsWith('steam:') || (steamByPack instanceof Map && steamByPack.has(pid));

		if (srcKey.startsWith('steam:')) {
			hasSteamPack = true;
		} else if (srcKey) {
			hasVkPack = true;

			if (isSteamRow) {
				hasSteamPack = true;
			}
		} else if (isSteamRow) {
			hasSteamPack = true;
		}

		if (row.logo_file && String(row.logo_file).trim()) {
			coveredPacks++;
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

		// Баланс, испытания, душа компании (при >= 100 игр)
		if (row.stats_found === 1 && games >= 100 && row.take_percent !== null && row.take_percent !== undefined) {
			const take = Number(row.take_percent);
			const hasRight = row.right_percent !== null && row.right_percent !== undefined;
			const right = hasRight ? Number(row.right_percent) : 0;

			if (hasRight && take >= 50 && take <= 75 && right >= 60) {
				goldenBalance++;
				pushSample(samples, 'a_golden_balance', row);
			}

			if (take < 45 && packCompPct !== null && packCompPct >= 40) {
				challengeMaker++;
				pushSample(samples, 'a_challenge_maker', row);
			}

			if (take >= 70) {
				partySoul++;
				pushSample(samples, 'a_party_soul', row);
			}
		}

		// Архитектор тем (удержание до последнего основного раунда >= 70% при >= 200 игр)
		const lastRetention = packRetentions.get(pid);

		if (games >= 200 && lastRetention !== undefined && lastRetention >= 70) {
			themeArchitect++;
			pushSample(samples, 'a_theme_architect', row);
		}

		const q = Math.max(0, Number(row.question_count) || 0);
		totalQuestions += q;

		if (q >= 200) {
			epicScale++;
			pushSample(samples, 'a_epic_scale', row);
		}

		const { playSeconds } = resolvePackDuration(row, durationsMap);

		if (playSeconds > 0 && durationBucketOf(playSeconds) === 'under30') {
			shortFilm++;
			pushSample(samples, 'a_short_film', row);
		}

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

		const lang = packLangCode(row);

		if (lang) {
			languages.add(lang);
		}

		// Медиа-форматы
		const media = mediaInfo(row);

		if (media) {
			if (media.video >= 0.40) {
				videoPacks++;
				pushSample(samples, 'a_director', row);
			}

			if (media.audio >= 0.50) {
				audioPacks++;
				pushSample(samples, 'a_sound_engineer', row);
			}

			if (media.image >= 0.60) {
				visualArtist++;
				pushSample(samples, 'a_visual_artist', row);
			}

			if (media.text >= 0.70) {
				wordsmith++;
				pushSample(samples, 'a_wordsmith', row);
			}

			if (media.allFour) {
				multimediaProd++;
				pushSample(samples, 'a_multimedia_prod', row);
			}
		}

		if ((Number(row.franchise_top_share) || 0) >= 0.80) {
			monoAuthor++;
			pushSample(samples, 'a_mono_author', row);
		}

		if (row.is_meme === 1 || (memePackKeys instanceof Set && pk && memePackKeys.has(pk))) {
			memeCreator++;
			pushSample(samples, 'a_meme_creator', row);
		}

		if (packHolidays(row).length > 0) {
			holidayHost++;
			pushSample(samples, 'a_holiday_host', row);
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
	const allCovered = facts.length > 0 && coveredPacks === facts.length;
	const hasAbout = Boolean(profileInfo?.hasAbout);
	const packTextsCount = Math.max(0, Math.trunc(Number(profileInfo?.packTextsCount) || 0));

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
			case 'a_wishlisted':
				value = Math.max(0, Math.trunc(Number(community?.wishlisted) || 0));
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_peoples_love':
				value = Math.max(0, Math.trunc(Number(community?.comments) || 0));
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
			case 'a_party_soul':
				value = partySoul;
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
			case 'a_epic_scale':
				value = epicScale;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_short_film':
				value = shortFilm;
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
			case 'a_visual_artist':
				value = visualArtist;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_wordsmith':
				value = wordsmith;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_multimedia_prod':
				value = multimediaProd;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_mono_author':
				value = monoAuthor;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_meme_creator':
				value = memeCreator;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_holiday_host':
				value = holidayHost;
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_borderless':
				value = languages.size;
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
			case 'a_two_fronts':
				value = hasVkPack && hasSteamPack ? 1 : 0;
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
			case 'a_face_to_player':
				value = allCovered ? facts.length : 0;
				tier = evalTiers(value, def.thresholds);
				if (!allCovered && facts.length > 0) {
					blocked = true;
					extraNote = `С обложкой ${coveredPacks} из ${facts.length} паков (нужно 100%)`;
				}
				break;
			case 'a_business_card':
				value = hasAbout ? packTextsCount : 0;
				tier = evalTiers(value, def.thresholds);
				if (!hasAbout) {
					blocked = true;
					extraNote = 'Сначала заполните раздел «О себе» на странице автора';
				}
				break;
			case 'a_cited_classic':
				value = Math.max(0, Math.trunc(Number(citedPacksCount) || 0));
				tier = evalTiers(value, def.thresholds);
				break;
			case 'a_highest_mark': {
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
			cover: staticAchievementCover(def),
			title: def.title,
			rule: def.rule,
			unit: def.unit,
			isRank: Boolean(def.isRank),
			value,
			thresholds: def.thresholds,
			...tier,
			blocked,
			extraNote: extraNote || undefined,
			popularity: 10000 - i * 80,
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
