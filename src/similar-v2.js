// Оценка похожести паков v2 (Фазы 1 и 3): исправленный franchiseTop без
// двойного учёта, IDF-взвешенные франшизы, длительность, медиа-профиль,
// формы контента, непрерывная байесовская сложность, доигрываемость,
// баланс Steam / noLogo, контролируемые межтематические мосты, нелинейный
// TF-IDF, семантические эмбеддинги, Co-Play и Anti-Hub демпфирование.
//
// Общее с Worker: используется и ночной сборкой соседей (scripts/build-neighbors.js),
// и колонкой похожих паков в рантайме (cf/src/library/similar.js).
// Node-специфичного здесь нет и быть не должно — файл достижим из cf/src/index.js
// по импортам (см. AGENTS.md).

import { jsonOrDefault, perPackGames } from './keys.js';
import { settings } from './settings.js';
import { audienceGap, flawSteps, memeAffinity, packQuality } from './content.js';

/** Сколько соседей хранится у пака в pack_neighbors.data_v2. */
export const NEIGHBOR_KEEP_V2 = 50;

/** Порядок корзин длительности партии (для расчёта разницы Δ). */
export const DURATION_ORDER = {
	under30: 0,
	'30-60': 1,
	'60-90': 2,
	'90-120': 3,
	'120-180': 4,
	'180plus': 5,
};

/** Короткие подписи длительности для строки похожих. */
export const DURATION_SHORT = {
	under30: '< 30 мин',
	'30-60': '30–60 мин',
	'60-90': '60–90 мин',
	'90-120': '1.5–2 ч',
	'120-180': '2–3 ч',
	'180plus': '3+ ч',
};

const KEEP_FRANCHISES = 8;
const KEEP_KINDS = 6;
const POPULAR_GAMES = 10_000;

/**
 * Базовые заниженные IDF-веса для самых частых общих областей знаний,
 * которые модель кладёт в franchises (фолбэк в Worker, когда под рукой нет
 * полной таблицы df из build-neighbors.js).
 *
 * Редкая франшиза («Hollow Knight», «Konosuba») получает 1.0;
 * «Мемы» (df=10.9%) — 0.35; «История»/«География» (~8.6%) — 0.40.
 */
const COMMON_FRANCHISE_IDF = new Map([
	['мемы', 0.35],
	['мем', 0.35],
	['интернет-мемы', 0.38],
	['история', 0.40],
	['география', 0.40],
	['знаменитости', 0.48],
	['еда', 0.52],
	['еда и напитки', 0.52],
	['наука', 0.54],
	['животные', 0.55],
	['кино', 0.42],
	['фильмы', 0.42],
	['музыка', 0.42],
	['игры', 0.42],
	['видеоигры', 0.45],
	['аниме', 0.42],
	['спорт', 0.50],
	['литература', 0.52],
	['книги', 0.54],
	['природа', 0.56],
	['интернет', 0.48],
	['юмор', 0.50],
	['технологии', 0.58],
	['автомобили', 0.60],
	['искусство', 0.58],
	['математика', 0.62],
	['физика', 0.62],
	['химия', 0.64],
	['биология', 0.62],
	['космос', 0.60],
	['мифология', 0.60],
	['психология', 0.64],
	['политика', 0.60],
	['язык', 0.60],
	['русский язык', 0.62],
	['мультфильмы', 0.50],
	['сериалы', 0.50],
	['россия', 0.52],
	['ссср', 0.55],
	['сша', 0.58],
	['япония', 0.58],
	['футбол', 0.62],
	['рок', 0.55],
	['рэп', 0.55],
	['поп', 0.52],
	['разное', 0.35],
	['прочее', 0.35],
	['общее', 0.35],
	['общие знания', 0.35],
]);

/** Родственные мелкие тематики для контролируемого моста (СТРОГО без cartoons ↔ mixed). */
const RELATED_TOPICS = {
	manga: new Set(['anime']),
	anime: new Set(['manga']),
	comics: new Set(['movies', 'cartoons']),
	cartoons: new Set(['movies', 'anime']),
	misc: new Set(['mixed']),
};

const WEIGHT_V2 = {
	franchiseTop: 6.0,
	franchise: 3.0,
	franchiseCap: 6.0,
	mix: 4.0,
	themes: 6.0,
	emb: 5.5,
	coplay: 4.5,
	genres: 4.0,
	forms: 2.5,
	decades: 2.0,
	origins: 2.0,
	media: 1.5,
	mediaMismatch: -2.5,
	durationSame: 1.5,
	durationNear: 0.6,
	durationFar: -1.2,
	durationVeryFar: -2.5,
	diffSame: 1.8,
	diffNear: 0.7,
	diffFar: -2.0,
	sameLevel: 1.6,
	nearLevel: 0.7,
	farLevel: -2.0,
	sameAudience: 1.5,
	farAudience: -3.0,
	memeMatch: 2.4,
	memeHint: 0.6,
	memeMismatch: -1.8,
	otherLanguage: -8.0,
	obscene: -8.0,
	adult: -8.0,
	popularity: 2.6,
	trending: 0.8,
	completionHigh: 0.9,
	completionMid: 0.4,
	completionLow: -1.5,
	steamOnVk: -1.1,
};

const FLAW_V2 = {
	noLogo: -1.5,
	warn: -4.0,
	alarm: -8.0,
	offsite: -2.0,
	plagiarismTrace: -4.0,
	plagiarismPartial: -8.0,
	plagiarismWhole: -14.0,
};

const FLAW_NAMES = ['special', 'repeat', 'media'];
const PLAGIARISM_FLAW = [0, FLAW_V2.plagiarismTrace, FLAW_V2.plagiarismPartial, FLAW_V2.plagiarismWhole];
const NOTHING = () => {};

const round = value => Math.round(value * 100) / 100;

export const nameKeyV2 = value => String(value ?? '').trim().toLowerCase().replace(/ё/g, 'е');

/**
 * Нормализованное название пака для дедупликации несклеенных копий (VK vs Steam,
 * подчёркивания, кавычки, расширение .siq, эмодзи).
 */
export function normPackName(name) {
	const clean = String(name ?? '')
		.replace(/\.siq$/i, '')
		.toLowerCase()
		.replace(/ё/g, 'е')
		.replace(/[^\p{L}\p{N}]+/gu, ' ')
		.trim();

	return clean.length >= 2 ? clean : '';
}

/** Доли из массива [{key, share}] в {key: share} или null. */
function sharesOf(value) {
	let out = null;

	for (const item of jsonOrDefault(value, [])) {
		if (item?.key !== undefined && item.share > 0) {
			(out ??= {})[item.key] = item.share;
		}
	}

	return out;
}

/** Разбор topic_shares + other_kinds в плоскую карту долей (как mixOf в src/content.js). */
function mixOfRow(row) {
	const shares = jsonOrDefault(row.topic_shares, {});
	const out = {};

	for (const [key, value] of Object.entries(shares)) {
		if (key !== 'other' && value > 0) {
			out[key] = Math.round(value * 1000) / 1000;
		}
	}

	const other = shares.other ?? 0;
	let named = 0;

	for (const kind of jsonOrDefault(row.other_kinds, []).slice(0, KEEP_KINDS)) {
		const share = kind?.share ?? 0;

		if (kind?.key && share > 0) {
			out[`other:${kind.key}`] = Math.round(share * 1000) / 1000;
			named += share;
		}
	}

	if (other - named > 0.005) {
		out.other = Math.round((other - named) * 1000) / 1000;
	}

	return out;
}

/** Пересечение двух карт долей (L1 overlap): от 0 до 1. */
export function shareOverlap(one, two) {
	if (!one || !two) {
		return 0;
	}

	let sum = 0;

	for (const key in one) {
		const other = two[key];

		if (other) {
			sum += Math.min(one[key], other);
		}
	}

	return Math.min(1, sum);
}

/** Разбор content_stat JSON ({text, image, audio, video}) в доли + avShare. */
export function mediaProfileOf(raw) {
	const stat = jsonOrDefault(raw, null);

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
		shares: {
			text: text / total,
			image: image / total,
			audio: audio / total,
			video: video / total,
		},
		avShare: (audio + video) / total,
	};
}

/**
 * Непрерывная байесовски сглаженная сложность пака (effective take percent):
 * охват ~82% базы против 11.6% у дискретного s.level.
 */
export function effectiveTakeOf(row) {
	const shown = Number(row.shown);
	const take = row.take_percent !== null && row.take_percent !== undefined ? Number(row.take_percent) : null;

	if (!Number.isFinite(shown) || shown < 50 || take === null || !Number.isFinite(take)) {
		return null;
	}

	let eff = (shown * take + 100 * 59) / (shown + 100);
	const right = row.right_percent !== null && row.right_percent !== undefined ? Number(row.right_percent) : null;

	if (right !== null && Number.isFinite(right) && right < 45) {
		eff = Math.max(5, eff - (45 - right) * 0.25);
	}

	return round(eff);
}

/** Байесовски сглаженная доигрываемость (только при stats_twins = 1 и started >= 30). */
export function completionRateOf(row) {
	const twins = Math.max(1, Number(row.stats_twins) || 1);
	const started = Number(row.started_games) || 0;

	if (twins > 1 || started < 30) {
		return null;
	}

	const completed = Math.min(started, Math.max(0, Number(row.completed_games) || 0));
	return (completed + 15 * 0.38) / (started + 15);
}

/** Доля внешних медиассылок (offsiteShare). */
export function offsiteShareOf(row) {
	const own = Number(row.media_own) || 0;
	const offsite = Number(row.media_offsite) || 0;
	const total = own + offsite;

	return total > 0 ? offsite / total : 0;
}

/** Объединённая популярность: максимум из игр SIStats и подписок Мастерской Steam (×1.2). */
export function effectiveGamesOf(row) {
	const games = perPackGames(row.started_games, row.stats_twins) ?? 0;
	const subs = Math.max(0, Number(row.steam_subs) || 0);

	return Math.max(games, Math.round(subs * 1.2));
}

/** Быстро набирающий игры свежий пак (моложе 180 дней, ≥1.5 игр/день). */
function isTrendingRow(row, effGames, now) {
	const rawTs = Number(row.vk_ts || row.file_ts || row.steam_created_at || 0);

	if (!Number.isFinite(rawTs) || rawTs <= 0) {
		return false;
	}

	const ts = rawTs < 1e12 ? rawTs * 1000 : rawTs;
	const ageDays = Math.max(1, (now - ts) / 86_400_000);

	return ageDays <= 180 && (effGames / ageDays) >= 1.5;
}

/** Извлечь франшизы с долями и оригинальными названиями. */
function extractFranchises(raw) {
	const shares = {};
	const names = {};
	let count = 0;

	for (const item of jsonOrDefault(raw, [])) {
		if (count >= KEEP_FRANCHISES) {
			break;
		}

		const display = String(item?.name ?? item ?? '').trim();
		const key = nameKeyV2(display);

		if (!key || Object.hasOwn(shares, key)) {
			continue;
		}

		const share = typeof item === 'object' && item !== null && Number.isFinite(Number(item.share))
			? Math.max(0, Number(item.share))
			: 0.10;

		shares[key] = share;
		names[key] = display;
		count++;
	}

	return { shares, names };
}

/** Нормализованный IDF ключа франшизы (0.3..1.0). */
export function franchiseIdf(key, idfMap = null) {
	if (idfMap) {
		const exact = idfMap.get(key);

		if (exact !== undefined) {
			return exact;
		}
	}

	return COMMON_FRANCHISE_IDF.get(key) ?? 1.0;
}

/** Быстрое вычисление разрыва аудитории без аллокаций массивов (0 / 1 / 2 / null). */
function audienceGapFast(mine, theirs) {
	if (!mine || !theirs) {
		return null;
	}

	let worst = -1;

	if (mine.male !== null && mine.male !== undefined && theirs.male !== null && theirs.male !== undefined) {
		const apart = Math.abs(mine.male - theirs.male);
		worst = apart >= 40 ? 2 : (apart >= 20 ? 1 : 0);
	}

	if (mine.from !== null && mine.from !== undefined && mine.to !== null && mine.to !== undefined
		&& theirs.from !== null && theirs.from !== undefined && theirs.to !== null && theirs.to !== undefined) {
		const overlap = Math.min(mine.to, theirs.to) - Math.max(mine.from, theirs.from);
		const ageStep = overlap >= 0 ? 0 : (-overlap <= 3 ? 1 : 2);
		if (ageStep > worst) {
			worst = ageStep;
		}
	}

	return worst < 0 ? null : worst;
}

/**
 * Полный набор признаков пака для алгоритма v2.
 * Используется одинаково в build-neighbors.js и в cf/src/library/similar.js.
 */
export function packFeaturesV2(row, now = Date.now()) {
	const quality = packQuality(row);
	const { shares: franchiseShares, names: franchiseNames } = extractFranchises(row.franchises);
	const durationBucket = row.duration_bucket || row.bucket || null;
	const durationIdx = durationBucket && Object.hasOwn(DURATION_ORDER, durationBucket)
		? DURATION_ORDER[durationBucket]
		: null;
	const effGames = effectiveGamesOf(row);
	const steamOnly = Boolean(row.is_steam_only || (row.url !== undefined && !row.url));
	const completion = completionRateOf(row);
	const offsiteShare = offsiteShareOf(row);
	const trending = isTrendingRow(row, effGames, now);

	// Предвычисленная статическая часть скора (зависит только от самого кандидата):
	// ускоряет полный перебор 70+ млн пар в build-neighbors.js в ~5× без потери точности.
	let staticScore = 0;

	if (effGames > 0) {
		staticScore += round(WEIGHT_V2.popularity
			* Math.min(1, Math.log10(1 + effGames) / Math.log10(1 + POPULAR_GAMES)));
	}
	if (trending) {
		staticScore += WEIGHT_V2.trending;
	}
	if (completion !== null) {
		staticScore += completion >= 0.55 ? WEIGHT_V2.completionHigh
			: completion >= 0.45 ? WEIGHT_V2.completionMid
				: completion < 0.22 ? WEIGHT_V2.completionLow
					: 0;
	}
	if (quality.hasLogo === false) {
		staticScore += FLAW_V2.noLogo;
	}
	for (const step of flawSteps(quality)) {
		if (step === 2) staticScore += FLAW_V2.alarm;
		else if (step === 1) staticScore += FLAW_V2.warn;
	}
	if (offsiteShare >= 0.10) {
		staticScore += FLAW_V2.offsite;
	}
	const stolen = plagiarismStep(quality);
	if (stolen > 0) {
		staticScore += PLAGIARISM_FLAW[stolen];
	}

	const franchiseCount = Object.keys(franchiseShares).length;

	return {
		id: row.id,
		primaryTopic: row.primary_topic ?? null,
		primaryShare: row.primary_share !== null && row.primary_share !== undefined ? Number(row.primary_share) : null,
		normName: normPackName(row.name ?? row.file_name),
		matchKey: row.match_key ?? null,
		franchiseTop: nameKeyV2(row.franchise_top) || null,
		franchiseTopRaw: row.franchise_top ?? null,
		franchiseTopShare: row.franchise_top_share !== null && row.franchise_top_share !== undefined
			? Number(row.franchise_top_share)
			: null,
		franchiseShares,
		franchiseNames,
		hasFranchises: franchiseCount > 0,
		mix: mixOfRow(row),
		lang: nameKeyV2(row.lang_key) || null,
		audience: {
			from: row.audience_from ?? null,
			to: row.audience_to ?? null,
			male: row.audience_male ?? null,
		},
		durationBucket,
		durationIdx,
		media: mediaProfileOf(row.content_stat),
		forms: sharesOf(row.forms),
		genres: sharesOf(row.genres),
		decades: sharesOf(row.decades),
		origins: sharesOf(row.origins),
		obscene: row.obscene === 1,
		adultProhibited: Boolean(row.adult_prohibited),
		memeShare: row.meme_share !== null && row.meme_share !== undefined && Number.isFinite(Number(row.meme_share))
			? Math.round(Math.max(0, Math.min(1, Number(row.meme_share))) * 1000) / 1000
			: null,
		level: row.level ?? null,
		effTake: effectiveTakeOf(row),
		completion,
		offsiteShare,
		steamOnly,
		effGames,
		trending,
		staticScore: round(staticScore),
		...quality,
	};
}

/**
 * Контролируемые межтематические мосты:
 *   0    — та же тематика (primary_topic);
 *  -0.5  — мост А: единый главный предмет (franchiseTop совпадает и minShare >= 0.45);
 *  -1.0  — мост Б: родственные мелкие тематики (manga↔anime, comics→movies/cartoons,
 *          cartoons→movies/anime, misc→mixed — СТРОГО без cartoons↔mixed!);
 *  -1.5  — мост В: пограничный пак (primaryShare < 0.68 и mixOverlap >= 0.65, без cartoons↔mixed);
 *  null  — несовместимые тематики.
 */
export function crossTopicPenalty(source, pack) {
	const tA = source.primaryTopic;
	const tB = pack.primaryTopic;

	if (!tA || !tB) {
		return null;
	}

	if (tA === tB) {
		return 0;
	}

	// Мост А: единый крупный предмет (Гарри Поттер, Игра престолов, Ведьмак, Marvel, Новый год)
	if (source.franchiseTop && pack.franchiseTop && source.franchiseTop === pack.franchiseTop) {
		const minShare = Math.min(source.franchiseTopShare ?? 0, pack.franchiseTopShare ?? 0);

		if (minShare >= 0.45) {
			return -0.5;
		}
	}

	// Мост Б: родственные мелкие разделы (для cartoons штраф выше, чтобы не вытеснять свои мультфильмы)
	if (RELATED_TOPICS[tA]?.has(tB)) {
		return tA === 'cartoons' ? -2.5 : -1.2;
	}

	// Мост В: пограничный состав (кроме cartoons ↔ mixed — доказано симуляцией!)
	const isCartoonsMixed = (tA === 'cartoons' && tB === 'mixed') || (tA === 'mixed' && tB === 'cartoons');

	if (!isCartoonsMixed && source.primaryShare !== null && source.primaryShare < 0.68) {
		if (shareOverlap(source.mix, pack.mix) >= 0.65) {
			return -1.5;
		}
	}

	return null;
}

/**
 * Далеко ли сложность кандидата (для мягкого отсева в similar.js).
 * Опирается на непрерывный effTake, при его отсутствии — на дискретный level.
 */
export function farDifficultyV2(source, pack) {
	if (source.effTake !== null && pack.effTake !== null) {
		return Math.abs(source.effTake - pack.effTake) > 32;
	}

	if (source.level && pack.level) {
		return Math.abs(source.level - pack.level) >= 2;
	}

	return false;
}

function plagiarismStep(pack) {
	if (!(pack.stolenQuestions > 0)) {
		return 0;
	}

	const share = pack.plagiarismShare ?? 0;

	if (share >= settings.plagiarismShare) {
		return 3;
	}

	return share >= settings.plagiarismPartialShare ? 2 : 1;
}

function weighQualityV2(pack, add) {
	let penalty = 0;

	if (pack.hasLogo === false) {
		penalty += FLAW_V2.noLogo;
		add('noLogo', FLAW_V2.noLogo);
	}

	flawSteps(pack).forEach((step, index) => {
		const value = step === 2 ? FLAW_V2.alarm : (step === 1 ? FLAW_V2.warn : 0);

		if (value !== 0) {
			penalty += value;
			add(FLAW_NAMES[index], value, step);
		}
	});

	if ((pack.offsiteShare ?? 0) >= 0.10) {
		penalty += FLAW_V2.offsite;
		add('offsite', FLAW_V2.offsite, Math.round(pack.offsiteShare * 100));
	}

	const stolen = plagiarismStep(pack);

	if (stolen > 0) {
		penalty += PLAGIARISM_FLAW[stolen];
		add('plagiarism', PLAGIARISM_FLAW[stolen], stolen);
	}

	return penalty;
}

/**
 * Основной расчёт v2 с опциональным сбором слагаемых и метаданных причин.
 *
 * @param {object} source packFeaturesV2(исходного пака)
 * @param {object} pack packFeaturesV2(кандидата)
 * @param {object} extras { themes, emb, coplay, feedback, hubPenalty }
 * @param {Map<string, number>|null} idfMap таблица IDF франшиз из сборки
 */
function weighV2(source, pack, extras, idfMap, add) {
	let score = 0;
	const sharedRareFranchises = [];

	// 0. Межтематический мост (если тематики разные)
	const bridge = crossTopicPenalty(source, pack);

	if (bridge !== null && bridge < 0) {
		score += bridge;
		add('crossTopic', bridge);
	}

	// 1. Исправленный franchiseTop: только при min(shareA, shareB) >= 0.30,
	// взвешенный по доле и IDF, без двойного учёта в franchises
	let matchedTopKey = null;

	if (source.franchiseTop && pack.franchiseTop && source.franchiseTop === pack.franchiseTop) {
		const minShare = Math.min(source.franchiseTopShare ?? 0, pack.franchiseTopShare ?? 0);

		if (minShare >= 0.30) {
			matchedTopKey = source.franchiseTop;
			const idf = franchiseIdf(matchedTopKey, idfMap);
			const val = round(WEIGHT_V2.franchiseTop * Math.min(1, minShare / 0.50) * (0.55 + 0.45 * idf));

			if (val > 0) {
				score += val;
				add('franchiseTop', val, Math.round(minShare * 100));
			}

			if (idf >= 0.68 && (pack.franchiseTopRaw || source.franchiseTopRaw)) {
				sharedRareFranchises.push({
					name: pack.franchiseTopRaw || source.franchiseTopRaw,
					weight: val,
				});
			}
		}
	}

	// 2. IDF- и доле-взвешенные общие франшизы (исключая matchedTopKey — ноль двойного счёта!)
	let franSum = 0;
	let franCount = 0;

	for (const key in source.franchiseShares) {
		if (key === matchedTopKey) {
			continue;
		}

		const shB = pack.franchiseShares[key];

		if (shB === undefined) {
			continue;
		}

		const shA = source.franchiseShares[key];
		const idf = franchiseIdf(key, idfMap);
		const shareFactor = 0.45 + 0.55 * Math.min(1, Math.sqrt(shA * shB) / 0.15);
		const w = WEIGHT_V2.franchise * idf * shareFactor;

		franSum += w;
		franCount++;

		if (idf >= 0.72) {
			sharedRareFranchises.push({
				name: pack.franchiseNames[key] || source.franchiseNames[key] || key,
				weight: w,
			});
		}
	}

	if (franSum > 0) {
		const val = round(Math.min(WEIGHT_V2.franchiseCap, franSum));
		score += val;
		add('franchise', val, franCount);
	}

	// 3. Состав по долям тематик и видов «прочего»
	const mix = shareOverlap(source.mix, pack.mix);

	if (mix > 0) {
		const val = round(mix * WEIGHT_V2.mix);
		score += val;
		add('mix', val, Math.round(mix * 100));
	}

	// 4. Улучшенный TF-IDF по темам + summary + названию (нелинейная калибровка cos^0.6)
	const themes = extras?.themes ?? 0;

	if (themes > 0) {
		const val = round(WEIGHT_V2.themes * Math.pow(Math.min(1, themes), 0.6));

		if (val > 0) {
			score += val;
			add('themes', val, Math.round(themes * 100));
		}
	}

	// 5. Семантические эмбеддинги (gemini-embedding-2, 256-dim int8)
	const emb = extras?.emb ?? 0;

	if (emb > 0.38) {
		const norm = Math.min(1, (emb - 0.38) / 0.52);
		const val = round(WEIGHT_V2.emb * norm);

		if (val > 0) {
			score += val;
			add('embedding', val, Math.round(emb * 100));
		}
	}

	// 6. Co-Play коллаборативный сигнал (played+planned + каналы pack_streams)
	const coplay = extras?.coplay ?? 0;

	if (coplay > 0) {
		const val = round(Math.min(WEIGHT_V2.coplay, coplay));
		score += val;
		add('coplay', val);
	}

	// 7. Конверсионный фидбек (similar_feedback)
	const feedback = extras?.feedback ?? 0;

	if (feedback !== 0) {
		const val = round(feedback);
		score += val;
		add('feedback', val);
	}

	// 8. Жанры, формы контента (movies/manga), десятилетия, происхождение
	const shareTrait = (key, one, two) => {
		if (!one || !two) {
			return;
		}

		const common = shareOverlap(one, two);

		if (common > 0) {
			const val = round(common * WEIGHT_V2[key]);
			score += val;
			add(key, val, Math.round(common * 100));
		}
	};

	shareTrait('genres', source.genres, pack.genres);
	shareTrait('forms', source.forms, pack.forms);
	shareTrait('decades', source.decades, pack.decades);
	shareTrait('origins', source.origins, pack.origins);

	// 9. Длительность партии (pack_duration.bucket)
	if (source.durationIdx !== null && pack.durationIdx !== null) {
		const delta = Math.abs(source.durationIdx - pack.durationIdx);
		const val = delta === 0 ? WEIGHT_V2.durationSame
			: delta === 1 ? WEIGHT_V2.durationNear
				: delta === 2 ? WEIGHT_V2.durationFar
					: WEIGHT_V2.durationVeryFar;

		score += val;
		add('duration', val, delta);
	}

	// 10. Медиа-профиль (content_stat) + защита от сюрприза noMusic / heavyAV
	let bothNoAV = false;

	if (source.media && pack.media) {
		const mOverlap = shareOverlap(source.media.shares, pack.media.shares);

		if (mOverlap > 0) {
			const val = round(mOverlap * WEIGHT_V2.media);
			score += val;
			add('mediaProfile', val, Math.round(mOverlap * 100));
		}

		const avA = source.media.avShare;
		const avB = pack.media.avShare;

		if (avA < 0.05 && avB < 0.05) {
			bothNoAV = true;
		} else if ((avA < 0.05 && avB >= 0.35) || (avB < 0.05 && avA >= 0.35)) {
			score += WEIGHT_V2.mediaMismatch;
			add('mediaMismatch', WEIGHT_V2.mediaMismatch);
		}
	}

	// 11. Непрерывная байесовская сложность (take_percent/right_percent) с фолбэком на level
	if (source.effTake !== null && pack.effTake !== null) {
		const diff = Math.abs(source.effTake - pack.effTake);
		const val = diff <= 8 ? WEIGHT_V2.diffSame
			: diff <= 16 ? WEIGHT_V2.diffNear
				: diff > 28 ? WEIGHT_V2.diffFar
					: 0;

		if (val !== 0) {
			score += val;
			add('difficulty', val, Math.round(diff));
		}
	} else if (source.level && pack.level) {
		const gap = Math.abs(source.level - pack.level);
		const val = gap === 0 ? WEIGHT_V2.sameLevel
			: gap === 1 ? WEIGHT_V2.nearLevel
				: WEIGHT_V2.farLevel;

		score += val;
		add('level', val, gap);
	}

	// 12. Язык
	if (source.lang && pack.lang && source.lang !== 'unknown' && pack.lang !== 'unknown' && source.lang !== pack.lang) {
		score += WEIGHT_V2.otherLanguage;
		add('language', WEIGHT_V2.otherLanguage);
	}

	// 13. Целевая аудитория
	const crowd = audienceGap(source, pack);

	if (crowd !== null && crowd !== 1) {
		const val = crowd === 0 ? WEIGHT_V2.sameAudience : WEIGHT_V2.farAudience;
		score += val;
		add('audience', val, crowd);
	}

	// 14. Мат
	if (!source.obscene && pack.obscene) {
		score += WEIGHT_V2.obscene;
		add('obscene', WEIGHT_V2.obscene);
	}

	if (!source.adultProhibited && pack.adultProhibited) {
		score += WEIGHT_V2.adult;
		add('adult', WEIGHT_V2.adult);
	}

	// 14б. Мемность (pack_memes, шаг М6): мемные солянки тянутся к мемным
	const memeDelta = memeAffinity(source.memeShare, pack.memeShare, {
		match: WEIGHT_V2.memeMatch,
		hint: WEIGHT_V2.memeHint,
		mismatch: WEIGHT_V2.memeMismatch,
	});

	if (memeDelta) {
		score += memeDelta.value;
		add(memeDelta.key, memeDelta.value, memeDelta.count);
	}

	const bothMeme = source.memeShare !== null && pack.memeShare !== null
		&& source.memeShare >= 0.25 && pack.memeShare >= 0.25;

	// 15. Объединённая популярность (VK + Steam subs) + свежесть / набор оборотов
	if (pack.effGames > 0) {
		const pop = round(WEIGHT_V2.popularity
			* Math.min(1, Math.log10(1 + pack.effGames) / Math.log10(1 + POPULAR_GAMES)));

		if (pop > 0) {
			score += pop;
			add('popularity', pop);
		}
	}

	if (pack.trending) {
		score += WEIGHT_V2.trending;
		add('trending', WEIGHT_V2.trending);
	}

	// 16. Доигрываемость (прокси качества)
	if (pack.completion !== null) {
		const val = pack.completion >= 0.55 ? WEIGHT_V2.completionHigh
			: pack.completion >= 0.45 ? WEIGHT_V2.completionMid
				: pack.completion < 0.22 ? WEIGHT_V2.completionLow
					: 0;

		if (val !== 0) {
			score += val;
			add('completion', val, Math.round(pack.completion * 100));
		}
	}

	// 17. Мягкий баланс Steam-only на странице VK-пака (пока нет прямой кнопки .siq)
	if (!source.steamOnly && pack.steamOnly) {
		score += WEIGHT_V2.steamOnVk;
		add('steamOnly', WEIGHT_V2.steamOnVk);
	}

	// 18. Anti-Hub демпфирование (посчитано 2-м проходом в build-neighbors.js)
	const hubPen = extras?.hubPenalty ?? 0;

	if (hubPen > 0) {
		const val = round(-hubPen);
		score += val;
		add('hubPenalty', val);
	}

	// 19. Качество пака (noLogo=-1.5, спецвопросы, повторы, длинное медиа, offsite, плагиат)
	score += weighQualityV2(pack, add);

	sharedRareFranchises.sort((a, b) => b.weight - a.weight);

	return {
		score: round(score),
		sharedRareFranchises: sharedRareFranchises.slice(0, 2).map(x => x.name),
		bothNoAV,
		bothMeme,
		crossTopic: bridge !== null && bridge < 0,
	};
}

/**
 * Быстрый расчёт итогового скора v2 без аллокаций (для горячего цикла в build-neighbors.js).
 * Даёт математически тот же результат, что и neighborPartsV2().score.
 */
export function neighborScoreV2(source, pack, extras = null, idfMap = null) {
	let score = pack.staticScore ?? 0;

	if (source.primaryTopic !== pack.primaryTopic) {
		const bridge = crossTopicPenalty(source, pack);
		if (bridge !== null && bridge < 0) {
			score += bridge;
		}
	}

	let matchedTopKey = null;
	if (source.franchiseTop && pack.franchiseTop && source.franchiseTop === pack.franchiseTop) {
		const minShare = Math.min(source.franchiseTopShare ?? 0, pack.franchiseTopShare ?? 0);
		if (minShare >= 0.30) {
			matchedTopKey = source.franchiseTop;
			const idf = franchiseIdf(matchedTopKey, idfMap);
			score += round(WEIGHT_V2.franchiseTop * Math.min(1, minShare / 0.50) * (0.55 + 0.45 * idf));
		}
	}

	if (source.hasFranchises && pack.hasFranchises) {
		let franSum = 0;
		const srcF = source.franchiseShares;
		const dstF = pack.franchiseShares;
		for (const key in srcF) {
			if (key === matchedTopKey) continue;
			const shB = dstF[key];
			if (shB === undefined) continue;
			const idf = franchiseIdf(key, idfMap);
			const shareFactor = 0.45 + 0.55 * Math.min(1, Math.sqrt(srcF[key] * shB) / 0.15);
			franSum += WEIGHT_V2.franchise * idf * shareFactor;
		}
		if (franSum > 0) {
			score += round(franSum > WEIGHT_V2.franchiseCap ? WEIGHT_V2.franchiseCap : franSum);
		}
	}

	const mix = shareOverlap(source.mix, pack.mix);
	if (mix > 0) {
		score += round(mix * WEIGHT_V2.mix);
	}

	if (extras) {
		const themes = extras.themes;
		if (themes > 0) {
			score += round(WEIGHT_V2.themes * Math.pow(themes > 1 ? 1 : themes, 0.6));
		}
		const emb = extras.emb;
		if (emb > 0.38) {
			const norm = (emb - 0.38) / 0.52;
			score += round(WEIGHT_V2.emb * (norm > 1 ? 1 : norm));
		}
		const coplay = extras.coplay;
		if (coplay > 0) {
			score += round(coplay > WEIGHT_V2.coplay ? WEIGHT_V2.coplay : coplay);
		}
		if (extras.feedback) {
			score += round(extras.feedback);
		}
		if (extras.hubPenalty > 0) {
			score -= round(extras.hubPenalty);
		}
	}

	if (source.genres && pack.genres) {
		const c = shareOverlap(source.genres, pack.genres);
		if (c > 0) score += round(c * WEIGHT_V2.genres);
	}
	if (source.forms && pack.forms) {
		const c = shareOverlap(source.forms, pack.forms);
		if (c > 0) score += round(c * WEIGHT_V2.forms);
	}
	if (source.decades && pack.decades) {
		const c = shareOverlap(source.decades, pack.decades);
		if (c > 0) score += round(c * WEIGHT_V2.decades);
	}
	if (source.origins && pack.origins) {
		const c = shareOverlap(source.origins, pack.origins);
		if (c > 0) score += round(c * WEIGHT_V2.origins);
	}

	if (source.durationIdx !== null && pack.durationIdx !== null) {
		const delta = Math.abs(source.durationIdx - pack.durationIdx);
		score += delta === 0 ? WEIGHT_V2.durationSame
			: delta === 1 ? WEIGHT_V2.durationNear
				: delta === 2 ? WEIGHT_V2.durationFar
					: WEIGHT_V2.durationVeryFar;
	}

	if (source.media && pack.media) {
		const mOverlap = shareOverlap(source.media.shares, pack.media.shares);
		if (mOverlap > 0) score += round(mOverlap * WEIGHT_V2.media);
		const avA = source.media.avShare;
		const avB = pack.media.avShare;
		if ((avA < 0.05 && avB >= 0.35) || (avB < 0.05 && avA >= 0.35)) {
			score += WEIGHT_V2.mediaMismatch;
		}
	}

	if (source.effTake !== null && pack.effTake !== null) {
		const diff = Math.abs(source.effTake - pack.effTake);
		if (diff <= 8) score += WEIGHT_V2.diffSame;
		else if (diff <= 16) score += WEIGHT_V2.diffNear;
		else if (diff > 28) score += WEIGHT_V2.diffFar;
	} else if (source.level && pack.level) {
		const gap = Math.abs(source.level - pack.level);
		score += gap === 0 ? WEIGHT_V2.sameLevel : gap === 1 ? WEIGHT_V2.nearLevel : WEIGHT_V2.farLevel;
	}

	if (source.lang && pack.lang && source.lang !== 'unknown' && pack.lang !== 'unknown' && source.lang !== pack.lang) {
		score += WEIGHT_V2.otherLanguage;
	}

	const crowd = audienceGapFast(source.audience, pack.audience);
	if (crowd === 0) score += WEIGHT_V2.sameAudience;
	else if (crowd === 2) score += WEIGHT_V2.farAudience;

	if (!source.obscene && pack.obscene) {
		score += WEIGHT_V2.obscene;
	}

	if (!source.adultProhibited && pack.adultProhibited) {
		score += WEIGHT_V2.adult;
	}

	const memeDelta = memeAffinity(source.memeShare, pack.memeShare, {
		match: WEIGHT_V2.memeMatch,
		hint: WEIGHT_V2.memeHint,
		mismatch: WEIGHT_V2.memeMismatch,
	});
	if (memeDelta) {
		score += memeDelta.value;
	}

	if (!source.steamOnly && pack.steamOnly) {
		score += WEIGHT_V2.steamOnVk;
	}

	return round(score);
}

/** Полный расчёт v2 со слагаемыми и подсказками для UI/админа. */
export function neighborPartsV2(source, pack, extras = null, idfMap = null) {
	const parts = [];
	const meta = weighV2(source, pack, extras, idfMap, (key, value, count) => parts.push(
		count === undefined ? { key, value } : { key, value, count },
	));

	return { ...meta, parts };
}
