// Декларативные правила и справочники системы достижений:
//   - PLAYER_GENERAL_DEFS (28), PLAYER_TOPIC_DEFS (10), PLAYER_FORMAT_DEFS (1),
//     PLAYER_GENRE_DEFS (36), PLAYER_KIND_DEFS (11), PLAYER_ERA_DEFS (10),
//     PLAYER_COMMUNITY_DEFS (10), PLAYER_SPECIAL_DEFS (12) → 118 статических + франшизы + авторы;
//   - AUTHOR_ACHIEVEMENT_DEFS: 42 авторских достижения в 6 категориях;
//   - нормализация и склейка дублей франшиз + отсечка общих слов для пула франшиз;
//   - расчёт тиров (I–IV), очков достижений (AP), процентов прогресса и динамических порогов.
//
// Общий модуль для Cloudflare Worker (cf/src/**), домашнего сервера (src/server/**)
// и сборки (scripts/build-web.js): ничего Node-специфичного здесь нет и быть не может.
//
// Строгие исключения спецификации (Раздел 0):
//   никаких watched_streams, blacklist, hyx_files, media_offsite;
//   стримы считаются нейтрально суммарно по всем площадкам (без привязки к Twitch).

import { READY_ACHIEVEMENT_ICONS } from './achievement-icons-ready.js';

/** Римские обозначения уровней достижений. */
export const TIER_ROMAN = ['', 'I', 'II', 'III', 'IV'];

/** Путь к готовой 128×128 AVIF-эмблеме достижения (0 запросов 404 для ещё не сгенерированных). */
export function staticAchievementCover(def) {
	if (!def) return null;
	if (def.cover) return def.cover;
	if (def.icon === 'steam') return null;
	return READY_ACHIEVEMENT_ICONS.has(def.id) ? `/achievement-icons/${def.id}.avif` : null;
}

/** Очки достижений (AP) за достигнутый уровень многоуровневого достижения. */
export const TIER_AP = [0, 10, 25, 50, 100];

/** Очки достижений (AP) за одноуровневое особое/секретное достижение. */
export const SPECIAL_AP = 50;

/** Маска для неоткрытых секретных достижений. */
export const SECRET_MASK_TITLE = 'Секретное достижение';
export const SECRET_MASK_RULE = 'Условия откроются после выполнения';

/** Посчитать очки достижений (AP) для одной карточки. */
export function achievementPoints(item) {
	const level = Math.max(0, Math.trunc(Number(item?.level) || 0));

	if (level <= 0) {
		return 0;
	}

	const maxLevel = Math.max(1, Math.trunc(Number(item?.maxLevel) || 1));

	if (maxLevel === 1) {
		return SPECIAL_AP;
	}

	return TIER_AP[Math.min(level, TIER_AP.length - 1)] ?? 0;
}

/** Нормализация названия франшизы (регистр, «ё» → «е», кавычки, лишние пробелы). */
export function normalizeFranchiseBase(name) {
	return String(name ?? '')
		.trim()
		.toLowerCase()
		.replace(/ё/g, 'е')
		.replace(/[«»"'`]/g, '')
		.replace(/\s+/g, ' ');
}

/**
 * Словарь склейки очевидных дублей франшиз в `packages.franchises`
 * (проверено на реальной базе D1/SQLite, Раздел 6.2 и 8.5 отчёта).
 * Ключ — нормализованный алиас; значение — нормализованный канонический ключ.
 */
export const FRANCHISE_ALIASES = {
	'невероятное приключение джоджо': 'невероятные приключения джоджо',
	'джоджо': 'невероятные приключения джоджо',
	"jojo's bizarre adventure": 'невероятные приключения джоджо',
	'дота 2': 'dota 2',
	'naruto': 'наруто',
	'one piece': 'ван-пис',
	'ван пис': 'ван-пис',
	'sword art online': 'мастера меча онлайн',
	'counter-strike: global offensive': 'counter-strike',
	'counter-strike 2': 'counter-strike',
	'cs:go': 'counter-strike',
	'grand theft auto v': 'grand theft auto',
	'grand theft auto: san andreas': 'grand theft auto',
	'grand theft auto: vice city': 'grand theft auto',
	'grand theft auto iv': 'grand theft auto',
	'gta': 'grand theft auto',
	'ведьмак 3: дикая охота': 'ведьмак',
	'the witcher': 'ведьмак',
	'the witcher 3: wild hunt': 'ведьмак',
	'the elder scrolls v: skyrim': 'the elder scrolls',
	'skyrim': 'the elder scrolls',
	'star wars': 'звездные войны',
	'майнкрафт': 'minecraft',
	'хантер х хантер': 'hunter x hunter',
	'охотник х охотник': 'hunter x hunter',
	're:zero. жизнь с нуля в другом мире': 're:zero',
	'konosuba': 'коносуба',
	'overlord': 'повелитель',
	'судьба': 'fate',
	'fate/stay night': 'fate',
	'half-life 2': 'half-life',
	'far cry 3': 'far cry',
	'metal gear solid': 'metal gear',
	'metal gear rising: revengeance': 'metal gear',
	'warcraft iii': 'warcraft',
	'bioshock infinite': 'bioshock',
	'mafia ii': 'mafia',
	'batman': 'бэтмен',
	'темный рыцарь': 'бэтмен',
	"tom clancy's rainbow six siege": 'rainbow six siege',
	'оксимирон': 'oxxxymiron',
	'morgenshtern': 'моргенштерн',
};

/**
 * Общие темы, жанры и праздники, которые ИИ иногда кладёт в `franchises`,
 * но которые живут в `other_kinds` / `holidays` / `topics`, а не во вселенных.
 */
export const FRANCHISE_STOPWORDS = new Set([
	'мемы', 'мем', 'мемы и интернет', 'интернет-мемы', 'интернет',
	'история', 'история россии', 'география', 'география россии', 'знаменитости', 'наука', 'еда', 'кулинария',
	'футбол', 'спорт', 'реслинг', 'рестлинг', 'формула-1', 'формула 1', 'автоспорт', 'баскетбол', 'хоккей', 'бокс', 'мма', 'mma',
	'автомобили', 'животные', 'биология', 'химия', 'физика',
	'астрономия', 'математика', 'медицина', 'философия', 'лингвистика', 'программирование', 'информатика', 'информатика и it',
	'блогеры', 'ютуберы', 'стримеры', 'виртуальные стримеры',
	'новый год', 'хэллоуин', '8 марта', '23 февраля', 'день святого валентина', '1 апреля', 'день победы', 'пасха',
	'мифология', 'религия и мифология', 'скандинавская мифология', 'славянская мифология',
	'рок-музыка', 'русский рок', 'русский рэп', 'рэп-музыка', 'популярная музыка', 'поп-музыка',
	'русская музыка', 'зарубежная музыка', 'русская поп-музыка', 'эстрада', 'рэп', 'музыкальные клипы', 'караоке',
	'мэшапы', 'музыкальные инструменты', 'музыка', 'игры', 'аниме', 'кино',
	'оружие', 'бренды', 'техника', 'технологии', 'искусство', 'живопись',
	'архитектура', 'политика', 'телевидение', 'русский язык', 'юмор', 'анекдоты',
	'актеры', 'киноактеры', 'реклама', 'быт', 'школьная программа', 'киберспорт',
	'алкоголь', 'алкогольные напитки', 'вторая мировая война', 'великая отечественная война', 'великая русская война',
	'флаги', 'разное', 'солянка', 'россия', 'ссср', 'москва', 'волейбол', 'шахматы', 'космос',
]);

/** Латинские ключи праздничных тем (совпадают с HOLIDAYS в src/names.js) — праздники не являются вселенными. */
export const HOLIDAY_SUBJECT_KEYS = new Set([
	'novyi god',
	'8 marta',
	'den svyatogo valentina',
	'1 aprelya',
	'hellouin',
	'23 fevralya',
	'den pobedy',
	'pasha',
]);

/** Канонический ключ франшизы с учётом алиасов (или пустая строка для стоп-слов). */
export function canonicalFranchiseKey(name) {
	const base = normalizeFranchiseBase(name);

	if (!base || base.length < 2) {
		return '';
	}

	const aliased = FRANCHISE_ALIASES[base] ?? base;

	if (FRANCHISE_STOPWORDS.has(aliased) || FRANCHISE_STOPWORDS.has(base)) {
		return '';
	}

	return aliased;
}

/**
 * Оценка многоуровневого достижения по возрастающим порогам.
 * Возвращает { level, maxLevel, nextTarget, prevTarget, pct, maxed }.
 */
export function evalTiers(rawValue, thresholds) {
	const value = Math.max(0, Number(rawValue) || 0);
	const list = Array.isArray(thresholds) ? thresholds : [];
	const maxLevel = list.length;

	if (maxLevel === 0) {
		return { level: 0, maxLevel: 0, nextTarget: null, prevTarget: 0, pct: 0, maxed: false };
	}

	let level = 0;

	for (let i = 0; i < maxLevel; i++) {
		if (value >= list[i]) {
			level = i + 1;
		} else {
			break;
		}
	}

	if (level >= maxLevel) {
		return {
			level: maxLevel,
			maxLevel,
			nextTarget: list[maxLevel - 1],
			prevTarget: maxLevel > 1 ? list[maxLevel - 2] : 0,
			pct: 100,
			maxed: true,
		};
	}

	const nextTarget = list[level];
	const prevTarget = level > 0 ? list[level - 1] : 0;
	const pct = nextTarget > 0
		? Math.min(99, Math.max(0, Math.floor((value / nextTarget) * 100)))
		: 0;

	return { level, maxLevel, nextTarget, prevTarget, pct, maxed: false };
}

/**
 * Оценка достижения «чем меньше, тем лучше» (например, место в рейтинге авторов:
 * Топ-100 / Топ-25 / Топ-10 / Топ-3). Пороги заданы по убыванию [100, 25, 10, 3].
 */
export function evalRankTiers(place, thresholds) {
	const list = Array.isArray(thresholds) ? thresholds : [];
	const maxLevel = list.length;
	const p = Number(place);

	if (!Number.isFinite(p) || p <= 0 || maxLevel === 0) {
		return { level: 0, maxLevel, nextTarget: list[0] ?? null, prevTarget: null, pct: 0, maxed: false };
	}

	let level = 0;

	for (let i = 0; i < maxLevel; i++) {
		if (p <= list[i]) {
			level = i + 1;
		} else {
			break;
		}
	}

	if (level >= maxLevel) {
		return { level: maxLevel, maxLevel, nextTarget: list[maxLevel - 1], prevTarget: null, pct: 100, maxed: true };
	}

	const nextTarget = list[level];
	const ceiling = level > 0 ? list[level - 1] : nextTarget * 2.5;
	const span = Math.max(1, ceiling - nextTarget);
	const pct = p >= ceiling
		? 0
		: Math.min(99, Math.max(1, Math.round(((ceiling - p) / span) * 100)));

	return { level, maxLevel, nextTarget, prevTarget: level > 0 ? list[level - 1] : null, pct, maxed: false };
}

/**
 * Пороги коллекции автора (Раздел 6.2, Категория 4):
 *   Ур. I:   MAX(3, MIN(5,  CEIL(packs * 0.30)))
 *   Ур. II:  MAX(5, MIN(12, CEIL(packs * 0.60)))
 *   Ур. III: MAX(8, MIN(25, CEIL(packs * 0.85)))
 */
export function authorCollectionThresholds(totalPacks) {
	const n = Math.max(1, Math.trunc(Number(totalPacks) || 0));
	const t1 = Math.min(n, Math.max(3, Math.min(5, Math.ceil(n * 0.30))));
	const t2 = Math.min(n, Math.max(t1 + 1, Math.max(5, Math.min(12, Math.ceil(n * 0.60)))));
	const t3 = Math.min(n, Math.max(t2 + 1, Math.max(8, Math.min(25, Math.ceil(n * 0.85)))));
	return [t1, t2, t3];
}

/**
 * Пороги франшизы по размеру пула посвящённых ей паков (от subjectPackShare = 50% вопросов).
 */
export function franchiseThresholds(totalPacks) {
	const n = Math.max(1, Math.trunc(Number(totalPacks) || 0));

	if (n >= 30) {
		return [3, 8, 20];
	}

	if (n >= 12) {
		return [2, 5, 10];
	}

	const t1 = 1;
	const t2 = Math.min(n, 3);
	const t3 = Math.min(n, 5);
	return [t1, Math.max(t1 + 1, t2), Math.max(t2 + 1, t3)].map(v => Math.min(n, v));
}

// ————— Категории достижений игрока (5 основных + 2 коллекционных) —————

export const PLAYER_CATEGORIES = [
	{ key: 'general', title: 'Вехи и стиль' },
	{ key: 'topics', title: 'Тематики и жанры' },
	{ key: 'eras', title: 'Эпохи и праздники' },
	{ key: 'community', title: 'Сообщество' },
	{ key: 'special', title: 'Особые и секретные' },
	{ key: 'franchises', title: 'Франшизы', isCollection: true },
	{ key: 'authors', title: 'Авторы', isCollection: true },
];

/** Категория 1: Вехи и стиль игры (28 достижений). */
export const PLAYER_GENERAL_DEFS = [
	{
		id: 'p_veteran',
		category: 'general',
		icon: 'trophy',
		title: 'Ветеран SIGame',
		rule: 'Сыграно паков из библиотеки FirePacks',
		unit: 'паков',
		thresholds: [10, 50, 150, 400],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_encyclopedist',
		category: 'general',
		icon: 'book',
		title: 'Энциклопедист',
		rule: 'Суммарное количество вопросов во всех сыгранных паках',
		unit: 'вопросов',
		thresholds: [1500, 10000, 30000, 75000],
		huntUrl: '/?sort=questions&dir=desc&hidePlayed=1',
	},
	{
		id: 'p_sprinter',
		category: 'general',
		icon: 'zap',
		title: 'Спринтер',
		rule: 'Сыграно коротких паков длительностью до 30 минут',
		unit: 'паков',
		thresholds: [5, 15, 40, 100],
		huntUrl: '/?duration=under30&hidePlayed=1',
	},
	{
		id: 'p_marathoner',
		category: 'general',
		icon: 'clock',
		title: 'Марафонец',
		rule: 'Сыграно длинных паков от 2 часов и дольше',
		unit: 'паков',
		thresholds: [3, 10, 25, 60],
		huntUrl: '/?duration=120-180,180plus&hidePlayed=1',
	},
	{
		id: 'p_hardcore',
		category: 'general',
		icon: 'flame',
		title: 'Покоритель хардкора',
		rule: 'Сыграно сложных паков (взятие < 45% при ≥ 20 играх SIGame)',
		unit: 'паков',
		thresholds: [5, 15, 40, 100],
		huntUrl: '/?levels=1,2&hidePlayed=1',
	},
	{
		id: 'p_chill',
		category: 'general',
		icon: 'spark',
		title: 'На чилле',
		rule: 'Сыграно лёгких паков (взятие ≥ 70% при ≥ 20 играх SIGame)',
		unit: 'паков',
		thresholds: [5, 15, 40, 100],
		huntUrl: '/?levels=4&hidePlayed=1',
	},
	{
		id: 'p_berserk',
		category: 'general',
		icon: 'flame',
		title: 'Берсерк',
		rule: 'Сыграно ультра-хардкорных паков (взятие < 35% при ≥ 20 играх SIGame)',
		unit: 'паков',
		thresholds: [3, 8, 20, 50],
		huntUrl: '/?levels=1&hidePlayed=1',
	},
	{
		id: 'p_giant_packs',
		category: 'general',
		icon: 'layers',
		title: 'Гигантомания',
		rule: 'Сыграно мегапаков с ≥ 200 вопросами в одном файле',
		unit: 'паков',
		thresholds: [3, 10, 30, 80],
		huntUrl: '/?sort=questions&dir=desc&hidePlayed=1',
	},
	{
		id: 'p_heavyweight',
		category: 'general',
		icon: 'shield',
		title: 'Тяжеловес',
		rule: 'Сыграно медиа-гигантов весом от 100 МБ',
		unit: 'паков',
		thresholds: [3, 10, 25, 60],
		huntUrl: '/?sort=size&dir=desc&hidePlayed=1',
	},
	{
		id: 'p_visual',
		category: 'general',
		icon: 'image',
		title: 'Визуал',
		rule: 'Сыграно паков, где доля вопросов с картинками ≥ 60%',
		unit: 'паков',
		thresholds: [10, 35, 100, 250],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_audiophile',
		category: 'general',
		icon: 'music',
		title: 'Аудиофил',
		rule: 'Сыграно паков, где доля аудио-вопросов ≥ 50%',
		unit: 'паков',
		thresholds: [5, 15, 40, 100],
		huntUrl: '/?topic=music&hidePlayed=1',
	},
	{
		id: 'p_cinema_operator',
		category: 'general',
		icon: 'film',
		title: 'Киномеханик',
		rule: 'Сыграно паков, где доля видео-вопросов ≥ 40%',
		unit: 'паков',
		thresholds: [3, 10, 25, 60],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_bookworm',
		category: 'general',
		icon: 'text',
		title: 'Книжный червь',
		rule: 'Сыграно паков, где доля текстовых вопросов ≥ 70%',
		unit: 'паков',
		thresholds: [10, 30, 80, 200],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_multimedia',
		category: 'general',
		icon: 'grid',
		title: 'Мультимедиа-гуру',
		rule: 'Сыграно паков, где одновременно есть все 4 вида медиа (текст, картинки, аудио и видео)',
		unit: 'паков',
		thresholds: [10, 35, 100, 250],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_gambler',
		category: 'general',
		icon: 'spark',
		title: 'Азартный игрок',
		rule: 'Сыграно паков с 10 и более спецвопросами (Коты, Аукционы, Ставки)',
		unit: 'паков',
		thresholds: [10, 35, 100, 250],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_pure_classic',
		category: 'general',
		icon: 'balance',
		title: 'Чистая классика',
		rule: 'Сыграно паков без единого спецвопроса',
		unit: 'паков',
		thresholds: [5, 20, 60, 150],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_cat_lover',
		category: 'general',
		icon: 'spark',
		title: 'Кошатник',
		rule: 'Сыграно паков с ≥ 5 вопросами «Кот в мешке»',
		unit: 'паков',
		thresholds: [10, 30, 90, 220],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_auctioneer',
		category: 'general',
		icon: 'award',
		title: 'Король аукционов',
		rule: 'Сыграно паков с ≥ 5 вопросами-аукционами',
		unit: 'паков',
		thresholds: [5, 20, 60, 150],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_mono_subject',
		category: 'general',
		icon: 'compass',
		title: 'Монотематик',
		rule: 'Сыграно паков «целиком про одно» (главная тема ≥ 80% вопросов)',
		unit: 'паков',
		thresholds: [3, 10, 30, 80],
		huntUrl: '/subjects',
	},
	{
		id: 'p_meme_lord',
		category: 'general',
		icon: 'crown',
		title: 'Мемный лорд',
		rule: 'Сыграно мемных паков (с пометкой мемности на FirePacks)',
		unit: 'паков',
		thresholds: [5, 15, 40, 100],
		huntUrl: '/?onlyMemes=1&hidePlayed=1',
	},
	{
		id: 'p_finisher',
		category: 'general',
		icon: 'medal',
		title: 'До самого финала',
		rule: 'Сыграно паков с образцовой доигрываемостью (≥ 65% при ≥ 50 партиях SIGame)',
		unit: 'паков',
		thresholds: [2, 5, 12, 30],
		huntUrl: '/?sort=completion&dir=desc&hidePlayed=1',
	},
	{
		id: 'p_multiround',
		category: 'general',
		icon: 'layers',
		title: 'Многораундовый боец',
		rule: 'Сыграно длинноструктурных паков с ≥ 5 раундами',
		unit: 'паков',
		thresholds: [5, 15, 45, 120],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_no_repeats',
		category: 'general',
		icon: 'feather',
		title: 'Чистый вкус',
		rule: 'Сыграно паков без единого внутреннего повтора тем и вопросов',
		unit: 'паков',
		thresholds: [10, 35, 100, 250],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_hit_hunter',
		category: 'general',
		icon: 'star',
		title: 'Охотник за хитами',
		rule: 'Сыграно популярных паков с ≥ 1 000 игр в SIGame',
		unit: 'паков',
		thresholds: [5, 15, 40, 100],
		huntUrl: '/?sort=games&dir=desc&hidePlayed=1',
	},
	{
		id: 'p_pioneer',
		category: 'general',
		icon: 'compass',
		title: 'Первооткрыватель',
		rule: 'Сыграно редких паков из андерграунда (1–25 игр в SIGame)',
		unit: 'паков',
		thresholds: [10, 30, 100, 250],
		huntUrl: '/?sort=games&dir=asc&hidePlayed=1',
	},
	{
		id: 'p_trailblazer',
		category: 'general',
		icon: 'compass',
		title: 'Первопроходец',
		rule: 'Сыграно «нетронутых» паков с 0 партий в статистике SIGame',
		unit: 'паков',
		thresholds: [3, 10, 30, 80],
		huntUrl: '/?sort=games&dir=asc&hidePlayed=1',
	},
	{
		id: 'p_series_collector',
		category: 'general',
		icon: 'layers',
		title: 'Серийный коллекционер',
		rule: 'Полностью закрыто авторских серий длиной от 3 выпусков',
		unit: 'серий',
		thresholds: [1, 3, 8, 20],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_polyglot',
		category: 'general',
		icon: 'globe',
		title: 'Полиглот',
		rule: 'Сыграно иноязычных паков (язык пака отличный от русского)',
		unit: 'паков',
		thresholds: [1, 5, 15, 40],
		huntUrl: '/?lang=en,uk,be,kk,de,fr,es,pl,ja,tr&hidePlayed=1',
	},
];

/** Категория 2.1: 10 главных тематик игрока. */
export const PLAYER_TOPIC_DEFS = [
	{ id: 'pt_mixed', key: 'mixed', title: 'Мастер солянок', rule: 'Сыграно паков типа «Солянка»', thresholds: [10, 35, 100, 250], icon: 'grid' },
	{ id: 'pt_games', key: 'games', title: 'Геймер', rule: 'Сыграно игропаков', thresholds: [5, 15, 45, 120], icon: 'gamepad' },
	{ id: 'pt_music', key: 'music', title: 'Меломан', rule: 'Сыграно музыкальных паков (музпаков и паков с долей музыки ≥ 50%)', thresholds: [5, 15, 45, 120], icon: 'music' },
	{ id: 'pt_anime', key: 'anime', title: 'Анимешник', rule: 'Сыграно аниме-паков', thresholds: [5, 15, 45, 120], icon: 'spark' },
	{ id: 'pt_movies', key: 'movies', title: 'Киноман', rule: 'Сыграно кинопаков и паков по сериалам', thresholds: [5, 15, 45, 120], icon: 'film' },
	{ id: 'pt_sport', key: 'sport', title: 'Спортсмен', rule: 'Сыграно спортивных паков', thresholds: [3, 10, 25, 60], icon: 'medal' },
	{ id: 'pt_books', key: 'books', title: 'Библиофил', rule: 'Сыграно книжных паков', thresholds: [3, 8, 18, 35], icon: 'book' },
	{ id: 'pt_cartoons', key: 'cartoons', title: 'Мультипликатор', rule: 'Сыграно мультпаков', thresholds: [3, 8, 18, 35], icon: 'tv' },
	{ id: 'pt_manga', key: 'manga', title: 'Мангака', rule: 'Сыграно манга-паков', thresholds: [1, 3, 6, 10], icon: 'book' },
	{ id: 'pt_comics', key: 'comics', title: 'Комикс-фанат', rule: 'Сыграно комикс-паков', thresholds: [1, 3, 7, 12], icon: 'spark' },
];

/** Категория 2.1b: Форматы/носители (1 достижение). */
export const PLAYER_FORMAT_DEFS = [
	{
		id: 'pfm_series',
		key: 'series',
		formTopics: ['movies'],
		title: 'Сериаломан',
		rule: 'Сыграно кинопаков с носителем «Сериалы» (доля ≥ 25% или ≥ 10 вопросов)',
		thresholds: [3, 10, 25, 60],
		icon: 'tv',
		huntUrl: '/?topic=movies&form=series&hidePlayed=1',
	},
];

/**
 * Категория 2.2: 36 жанров игрока (порог попадания пака: share >= 0.15 или questions >= 10).
 * matchTopics — допустимые значения `packages.genre_topic` (null = кросс-тематический жанр).
 */
export const PLAYER_GENRE_DEFS = [
	// Крупные пулы (500–830 паков): 5 / 15 / 40 / 100
	{ id: 'pg_rock', key: 'rock', title: 'Рокер', rule: 'Сыграно паков с жанром «Рок» (доля ≥ 15% или ≥ 10 вопросов)', thresholds: [5, 15, 40, 100], topic: 'music', matchTopics: ['music'] },
	{ id: 'pg_comedy', key: 'comedy', title: 'Комедиант', rule: 'Сыграно паков с жанром «Комедия»', thresholds: [5, 15, 40, 100], topic: '', matchTopics: null },
	{ id: 'pg_drama', key: 'drama', title: 'Драматург', rule: 'Сыграно паков с жанром «Драма»', thresholds: [5, 15, 40, 100], topic: '', matchTopics: null },
	{ id: 'pg_pop', key: 'pop', title: 'Поп-знаток', rule: 'Сыграно паков с жанром «Поп»', thresholds: [5, 15, 40, 100], topic: 'music', matchTopics: ['music'] },
	{ id: 'pg_shounen', key: 'shounen', title: 'Сёнэн-боец', rule: 'Сыграно паков с жанром «Сёнэн и боевые»', thresholds: [5, 15, 40, 100], topic: 'anime', matchTopics: ['anime', 'manga'] },
	{ id: 'pg_shooter', key: 'shooter', title: 'Снайпер', rule: 'Сыграно игропаков с жанром «Шутеры»', thresholds: [5, 15, 40, 100], topic: 'games', matchTopics: ['games'] },
	{ id: 'pg_rpg', key: 'rpg', title: 'Ролевик', rule: 'Сыграно игропаков с жанром «Ролевые (RPG)»', thresholds: [5, 15, 40, 100], topic: 'games', matchTopics: ['games'] },
	{ id: 'pg_scifi', key: 'scifi', title: 'Фантаст', rule: 'Сыграно паков с жанром «Фантастика / Sci-Fi»', thresholds: [5, 15, 40, 100], topic: '', matchTopics: null },
	{ id: 'pg_rap', key: 'rap', title: 'Рэп-эксперт', rule: 'Сыграно паков с жанром «Рэп и хип-хоп»', thresholds: [5, 15, 40, 100], topic: 'music', matchTopics: ['music'] },
	// Средние пулы (110–400 паков): 3 / 10 / 25 / 60
	{ id: 'pg_action', key: 'action', title: 'Герой боевиков', rule: 'Сыграно паков с жанром «Боевики / Экшен»', thresholds: [3, 10, 25, 60], topic: 'movies', matchTopics: null },
	{ id: 'pg_romance', key: 'romance', title: 'Романтик', rule: 'Сыграно паков с жанром «Романтика»', thresholds: [3, 10, 25, 60], topic: '', matchTopics: null },
	{ id: 'pg_electronic', key: 'electronic', title: 'Электронщик', rule: 'Сыграно паков с жанром «Электроника»', thresholds: [3, 10, 25, 60], topic: 'music', matchTopics: ['music'] },
	{ id: 'pg_magic', key: 'magic', title: 'Архимаг', rule: 'Сыграно паков с жанром «Магия и фэнтези»', thresholds: [3, 10, 25, 60], topic: 'anime', matchTopics: ['anime', 'manga'] },
	{ id: 'pg_indie', key: 'indie', title: 'Инди-ценитель', rule: 'Сыграно паков с жанром «Инди»', thresholds: [3, 10, 25, 60], topic: '', matchTopics: null },
	{ id: 'pg_horror', key: 'horror', title: 'Охотник на кошмары', rule: 'Сыграно паков с жанром «Хоррор / Ужасы»', thresholds: [3, 10, 25, 60], topic: '', matchTopics: null },
	{ id: 'pg_mmo', key: 'mmo', title: 'Рейд-лидер', rule: 'Сыграно паков с жанром «Онлайновые и MMO»', thresholds: [3, 10, 25, 60], topic: 'games', matchTopics: ['games'] },
	{ id: 'pg_strategy', key: 'strategy', title: 'Стратег', rule: 'Сыграно паков с жанром «Стратегии»', thresholds: [3, 10, 25, 60], topic: 'games', matchTopics: ['games'] },
	{ id: 'pg_football', key: 'football', title: 'Футбольный аналитик', rule: 'Сыграно паков с жанром «Футбол»', thresholds: [3, 10, 25, 60], topic: 'sport', matchTopics: ['sport'] },
	{ id: 'pg_metal', key: 'metal', title: 'Металлист', rule: 'Сыграно паков с жанром «Метал»', thresholds: [3, 10, 25, 60], topic: 'music', matchTopics: ['music'] },
	{ id: 'pg_esports', key: 'esports', title: 'Киберспортсмен', rule: 'Сыграно паков с жанром «Киберспорт»', thresholds: [3, 10, 25, 60], topic: 'games', matchTopics: ['games'] },
	// Новые жанры (16 штук)
	{ id: 'pg_survival', key: 'survival', title: 'Выживальщик', rule: 'Сыграно игропаков с жанром «Выживание»', thresholds: [2, 6, 15, 35], topic: 'games', matchTopics: ['games'] },
	{ id: 'pg_fantasy', key: 'fantasy', title: 'Хранитель миров', rule: 'Сыграно паков с жанром «Фэнтези» (кино, книги, комиксы)', thresholds: [2, 6, 15, 35], topic: 'movies', matchTopics: ['movies', 'books', 'comics'] },
	{ id: 'pg_soundtrack', key: 'soundtrack', title: 'Саундтрек-гурман', rule: 'Сыграно музпаков с жанром «Саундтреки»', thresholds: [2, 6, 15, 35], topic: 'music', matchTopics: ['music'] },
	{ id: 'pg_quest', key: 'quest', title: 'Мастер квестов', rule: 'Сыграно игропаков с жанром «Квесты и приключения»', thresholds: [2, 6, 15, 35], topic: 'games', matchTopics: ['games'] },
	{ id: 'pg_detective', key: 'detective', title: 'Шерлок', rule: 'Сыграно паков с жанром «Детектив и триллер»', thresholds: [2, 6, 15, 35], topic: '', matchTopics: null },
	{ id: 'pg_platformer', key: 'platformer', title: 'Платформер', rule: 'Сыграно игропаков с жанром «Платформеры и аркады»', thresholds: [2, 5, 12, 28], topic: 'games', matchTopics: ['games'] },
	{ id: 'pg_isekai', key: 'isekai', title: 'Попаданец', rule: 'Сыграно аниме/манга паков с жанром «Исекай»', thresholds: [1, 4, 10, 22], topic: 'anime', matchTopics: ['anime', 'manga'] },
	{ id: 'pg_superhero', key: 'superhero', title: 'Супергерой', rule: 'Сыграно паков с жанром «Супергероика»', thresholds: [1, 4, 10, 22], topic: 'movies', matchTopics: null },
	{ id: 'pg_retro_games', key: 'retro', title: 'Ретро-геймер', rule: 'Сыграно игропаков с жанром «Ретро-игры»', thresholds: [1, 4, 10, 22], topic: 'games', matchTopics: ['games'] },
	{ id: 'pg_soviet', key: 'soviet', title: 'Советская классика', rule: 'Сыграно паков с жанром «Советская классика» (кино, мультики, эстрада)', thresholds: [1, 4, 10, 20], topic: '', matchTopics: null },
	{ id: 'pg_gaming_ost', key: 'gaming', title: 'Игровой меломан', rule: 'Сыграно музпаков с жанром «Игровая музыка»', thresholds: [1, 4, 10, 20], topic: 'music', matchTopics: ['music'] },
	{ id: 'pg_anisong', key: 'anisong', title: 'Опенинг-мастер', rule: 'Сыграно музпаков с жанром «Аниме-музыка и опенинги»', thresholds: [1, 3, 8, 16], topic: 'music', matchTopics: ['music'] },
	{ id: 'pg_slice', key: 'slice', title: 'Уютный слайс', rule: 'Сыграно аниме/манга паков с жанром «Повседневность (Slice of Life)»', thresholds: [1, 3, 7, 14], topic: 'anime', matchTopics: ['anime', 'manga'] },
	{ id: 'pg_mobile', key: 'mobile', title: 'Мобильный геймер', rule: 'Сыграно игропаков с жанром «Мобильные игры»', thresholds: [1, 3, 7, 14], topic: 'games', matchTopics: ['games'] },
	{ id: 'pg_mecha', key: 'mecha', title: 'Пилот мехи', rule: 'Сыграно аниме/манга паков с жанром «Меха»', thresholds: [1, 3, 7, 14], topic: 'anime', matchTopics: ['anime', 'manga'] },
	{ id: 'pg_fighting', key: 'fighting', title: 'Боец файтингов', rule: 'Сыграно игропаков с жанром «Файтинги»', thresholds: [1, 3, 7, 14], topic: 'games', matchTopics: ['games'] },
];

/** Категория 2.3: Подтемы солянок (`other_kinds`, 11 достижений). */
export const PLAYER_KIND_DEFS = [
	{ id: 'pk_memes', keys: ['memes'], title: 'Мемолог', rule: 'Сыграно паков с подтемой «Мемы и интернет»', thresholds: [5, 15, 40, 100], huntKind: 'memes' },
	{ id: 'pk_science', keys: ['science'], title: 'Учёный', rule: 'Сыграно паков с подтемой «Наука»', thresholds: [5, 15, 40, 100], huntKind: 'science' },
	{ id: 'pk_history', keys: ['history'], title: 'Историк', rule: 'Сыграно паков с подтемой «История»', thresholds: [5, 15, 40, 100], huntKind: 'history' },
	{ id: 'pk_geography', keys: ['geography'], title: 'Географ', rule: 'Сыграно паков с подтемой «География»', thresholds: [5, 15, 40, 100], huntKind: 'geography' },
	{ id: 'pk_tech', keys: ['tech'], title: 'Технарь', rule: 'Сыграно паков с подтемой «Техника и IT»', thresholds: [5, 15, 40, 100], huntKind: 'tech' },
	{ id: 'pk_celebrities', keys: ['celebrities'], title: 'Знаток селебрити', rule: 'Сыграно паков с подтемой «Знаменитости»', thresholds: [5, 15, 40, 100], huntKind: 'celebrities' },
	{ id: 'pk_art', keys: ['art'], title: 'Искусствовед', rule: 'Сыграно паков с подтемой «Искусство»', thresholds: [3, 10, 25, 60], huntKind: 'art' },
	{ id: 'pk_food', keys: ['food'], title: 'Гурман', rule: 'Сыграно паков с подтемой «Еда»', thresholds: [3, 10, 25, 60], huntKind: 'food' },
	{ id: 'pk_internet_culture', keys: ['bloggers', 'streamers'], title: 'Культура интернета', rule: 'Сыграно паков с подтемами «Ютуберы и блогеры» или «Стримеры»', thresholds: [3, 10, 25, 60], huntKind: 'bloggers' },
	{ id: 'pk_weapons', keys: ['weapons'], title: 'Оружейник', rule: 'Сыграно паков с подтемой «Оружие и армия»', thresholds: [3, 8, 20, 45], huntKind: 'weapons' },
	{ id: 'pk_life', keys: ['life'], title: 'Знаток быта', rule: 'Сыграно паков с подтемой «Быт и общество»', thresholds: [5, 15, 40, 100], huntKind: 'life' },
];

/** Категория 3: Эпохи и праздники (10 достижений). */
export const PLAYER_ERA_DEFS = [
	{
		id: 'p_retro',
		category: 'eras',
		icon: 'hourglass',
		title: 'Машина времени',
		rule: 'Сыграно ретро-паков, где ≥ 30% вопросов относятся к 1950–1980-м годам',
		unit: 'паков',
		thresholds: [5, 15, 40, 100],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_era_90s',
		category: 'eras',
		icon: 'hourglass',
		title: 'Дитя 90-х',
		rule: 'Сыграно паков, где ≥ 30% вопросов относятся к 1990-м годам',
		unit: 'паков',
		thresholds: [3, 10, 25, 60],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_era_00s',
		category: 'eras',
		icon: 'clock',
		title: 'Нулевые',
		rule: 'Сыграно паков, где ≥ 30% вопросов относятся к 2000-м годам',
		unit: 'паков',
		thresholds: [5, 20, 60, 150],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_era_10s',
		category: 'eras',
		icon: 'clock',
		title: 'Поколение 2010-х',
		rule: 'Сыграно паков, где ≥ 30% вопросов относятся к 2010-м годам',
		unit: 'паков',
		thresholds: [10, 40, 120, 300],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_era_20s',
		category: 'eras',
		icon: 'zap',
		title: 'На волне',
		rule: 'Сыграно современных паков, где ≥ 40% вопросов относятся к 2020-м годам',
		unit: 'паков',
		thresholds: [5, 15, 40, 100],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_origin_su',
		category: 'eras',
		icon: 'tv',
		title: 'Советское наследие',
		rule: 'Сыграно паков, где ≥ 40% вопросов посвящены культуре СССР',
		unit: 'паков',
		thresholds: [3, 8, 20, 50],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_origin_ru',
		category: 'eras',
		icon: 'star',
		title: 'Отечественный ценитель',
		rule: 'Сыграно паков, где ≥ 40% вопросов посвящены российской культуре',
		unit: 'паков',
		thresholds: [5, 15, 40, 100],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_hol_newyear',
		category: 'eras',
		icon: 'spark',
		cover: '/holiday-newyear.avif',
		title: 'Новогоднее настроение',
		rule: 'Сыграно новогодних паков (праздник «Новый год»)',
		unit: 'паков',
		thresholds: [1, 3, 8, 18],
		huntUrl: '/?subject=%D0%9D%D0%BE%D0%B2%D1%8B%D0%B9%20%D0%B3%D0%BE%D0%B4&hidePlayed=1',
	},
	{
		id: 'p_hol_spirit',
		category: 'eras',
		icon: 'spark',
		title: 'Дух праздника',
		rule: 'Сыграно праздничных паков (по любому из 8 праздников библиотеки)',
		unit: 'паков',
		thresholds: [1, 3, 8, 20],
		huntUrl: '/subjects',
	},
	{
		id: 'p_hol_calendar',
		category: 'eras',
		icon: 'medal',
		title: 'Праздничный календарь',
		rule: 'Сыграны паки по разным праздникам из 8 представленных в библиотеке',
		unit: 'праздников',
		thresholds: [2, 3, 5, 7],
		huntUrl: '/subjects',
	},
];

/** Категория 4: Сообщество и активность (10 достижений). */
export const PLAYER_COMMUNITY_DEFS = [
	{
		id: 'p_critic',
		category: 'community',
		icon: 'award',
		title: 'Критик FirePacks',
		rule: 'Количество паков, которым вы поставили оценку на сайте',
		unit: 'оценок',
		thresholds: [5, 20, 50, 150],
		huntUrl: '/profile?tab=played',
	},
	{
		id: 'p_community_voice',
		category: 'community',
		icon: 'chat',
		title: 'Голос сообщества',
		rule: 'Комментарии под паками и на страницах авторов FirePacks',
		unit: 'комментариев',
		thresholds: [3, 15, 40, 100],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_planner',
		category: 'community',
		icon: 'layers',
		title: 'Стратег вечеров',
		rule: 'Количество паков в вашем списке «Запланировано»',
		unit: 'паков',
		thresholds: [5, 15, 40, 100],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_friends_circle',
		category: 'community',
		icon: 'users',
		title: 'Компания в сборе',
		rule: 'Взаимные друзья на FirePacks',
		unit: 'друзей',
		thresholds: [1, 3, 10, 25],
		huntUrl: '/friends',
	},
	{
		id: 'p_shared_evening',
		category: 'community',
		icon: 'gamepad',
		title: 'Командный вечер',
		rule: 'Уникальных ваших сыгранных паков, отмеченных сыгранными хотя бы у одного взаимного друга',
		unit: 'паков',
		thresholds: [3, 10, 30, 100],
		huntUrl: '/friends',
	},
	{
		id: 'p_loyal_sub',
		category: 'community',
		icon: 'heart',
		title: 'Верный подписчик',
		rule: 'Подписки на авторов FirePacks',
		unit: 'авторов',
		thresholds: [3, 10, 25, 50],
		huntUrl: '/authors',
	},
	{
		id: 'p_crowd_favorite',
		category: 'community',
		icon: 'heart',
		title: 'Симпатия зала',
		rule: 'Полученные лайки от других посетителей на ваши комментарии',
		unit: 'лайков',
		thresholds: [1, 10, 35, 100],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_regular_months',
		category: 'community',
		icon: 'clock',
		title: 'Завсегдатай',
		rule: 'Уникальных календарных месяцев с отметками «Сыграно» на сайте',
		unit: 'мес.',
		thresholds: [2, 6, 12, 24],
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'p_old_timer',
		category: 'community',
		icon: 'hourglass',
		title: 'Старожил FirePacks',
		rule: 'Сколько дней вы зарегистрированы на FirePacks',
		unit: 'дн.',
		thresholds: [30, 180, 365, 730],
		huntUrl: '/profile',
	},
	{
		id: 'p_all_linked',
		category: 'community',
		icon: 'shield',
		title: 'Полная синхронизация',
		rule: 'Привязано разных платформ к аккаунту из 4 (Discord, ВК, Steam, Twitch)',
		unit: 'платформ',
		thresholds: [2, 3, 4],
		huntUrl: '/profile?tab=settings',
	},
];

/** Категория 5: Особые и секретные (12 одноуровневых достижений: 6 открытых + 6 секретных). */
export const PLAYER_SPECIAL_DEFS = [
	{
		id: 'ps_first_pack',
		category: 'special',
		icon: 'play',
		title: 'Первая партия',
		rule: 'Отметить свой первый пак сыгранным на FirePacks',
		unit: 'паков',
		thresholds: [1],
		secret: false,
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'ps_first_rate',
		category: 'special',
		icon: 'star',
		title: 'Первый вердикт',
		rule: 'Поставить первую оценку любому сыгранному паку',
		unit: 'оценок',
		thresholds: [1],
		secret: false,
		huntUrl: '/profile?tab=played',
	},
	{
		id: 'ps_all_elements',
		category: 'special',
		icon: 'spark',
		title: 'Собрать все стихии',
		rule: 'Открыть хотя бы Ур. I сразу во всех 4 медиа-достижениях («Визуал», «Аудиофил», «Киномеханик», «Книжный червь»)',
		unit: 'стихий',
		thresholds: [4],
		secret: false,
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'ps_omni_taste',
		category: 'special',
		icon: 'compass',
		title: 'Всеядный знаток',
		rule: 'Сыграть хотя бы по одному паку в 8 из 10 основных тематик библиотеки',
		unit: 'тем',
		thresholds: [8],
		secret: false,
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'ps_universe_keeper',
		category: 'special',
		icon: 'crown',
		title: 'Повелитель вселенных',
		rule: 'Открыть хотя бы Ур. I в 5 разных достижениях из раздела «Франшизы»',
		unit: 'вселенных',
		thresholds: [5],
		secret: false,
		huntUrl: '/subjects',
	},
	{
		id: 'ps_author_scout',
		category: 'special',
		icon: 'users',
		title: 'Ценитель авторства',
		rule: 'Открыть хотя бы Ур. I у 5 разных авторов из раздела «Авторы»',
		unit: 'авторов',
		thresholds: [5],
		secret: false,
		huntUrl: '/authors',
	},
	// ————— 6 секретных пасхалок (скрыты до получения) —————
	{
		id: 'ps_megahit_hunter',
		category: 'special',
		icon: 'crown',
		title: 'Охотник на мегахиты',
		rule: 'Сыграть ≥ 5 паков-легенд с 10 000+ партий в SIGame',
		unit: 'паков',
		thresholds: [5],
		secret: true,
		huntUrl: '/?sort=games&dir=desc&hidePlayed=1',
	},
	{
		id: 'ps_underground_legend',
		category: 'special',
		icon: 'compass',
		title: 'Легенда андеграунда',
		rule: 'Сыграть пак, у которого 0 партий в статистике SIGame',
		unit: 'паков',
		thresholds: [1],
		secret: true,
		huntUrl: '/?sort=games&dir=asc&hidePlayed=1',
	},
	{
		id: 'ps_heavy_metal',
		category: 'special',
		icon: 'shield',
		title: 'Киловатт медиа',
		rule: 'Сыграть мега-тяжёлый пак весом ≥ 200 МБ',
		unit: 'паков',
		thresholds: [1],
		secret: true,
		huntUrl: '/?sort=size&dir=desc&hidePlayed=1',
	},
	{
		id: 'ps_hall_of_fame',
		category: 'special',
		icon: 'trophy',
		title: 'Гость Зала славы',
		rule: 'Сыграть хотя бы по одному паку от 5 разных авторов из Топ-10 рейтинга FirePacks',
		unit: 'авторов',
		thresholds: [5],
		secret: true,
		huntUrl: '/authors',
	},
	{
		id: 'ps_world_tour',
		category: 'special',
		icon: 'globe',
		title: 'Вокруг света',
		rule: 'Сыграть паки на 3 и более разных языках',
		unit: 'языков',
		thresholds: [3],
		secret: true,
		huntUrl: '/?hidePlayed=1',
	},
	{
		id: 'ps_both_sides',
		category: 'special',
		icon: 'balance',
		title: 'По обе стороны стола',
		rule: 'Иметь хотя бы одно открытое достижение игрока и хотя бы одно достижение автора',
		unit: 'ролей',
		thresholds: [1],
		secret: true,
		huntUrl: '/profile?tab=achievements',
	},
];

// ————— Категории достижений автора (6 категорий, 42 достижения) —————

export const AUTHOR_CATEGORIES = [
	{ key: 'reach', title: 'Охват и масштаб' },
	{ key: 'craft', title: 'Мастерство и баланс' },
	{ key: 'output', title: 'Продуктивность' },
	{ key: 'formats', title: 'Форматы и тематика' },
	{ key: 'media', title: 'Steam и медийность' },
	{ key: 'reputation', title: 'Репутация и оформление' },
];

export const AUTHOR_ACHIEVEMENT_DEFS = [
	// Категория 1: Охват и масштаб (7)
	{
		id: 'a_lobby_conqueror',
		category: 'reach',
		icon: 'trophy',
		title: 'Покоритель лобби',
		rule: 'Суммарные партии SIGame по всем пакам автора (с поправкой на stats_twins)',
		unit: 'партий',
		thresholds: [100, 1000, 10000, 50000],
	},
	{
		id: 'a_hitmaker',
		category: 'reach',
		icon: 'star',
		title: 'Хитмейкер',
		rule: 'Максимальное число партий SIGame на одном паке автора',
		unit: 'партий',
		thresholds: [250, 1000, 5000, 25000],
	},
	{
		id: 'a_million_questions',
		category: 'reach',
		icon: 'spark',
		title: 'Миллион вопросов',
		rule: 'Суммарно показано вопросов игрокам в SIGame (stats.shown / twins)',
		unit: 'показов',
		thresholds: [50000, 500000, 2000000, 10000000],
	},
	{
		id: 'a_firepacks_favorite',
		category: 'reach',
		icon: 'heart',
		title: 'Любимец FirePacks',
		rule: 'Уникальных пользователей FirePacks, отметивших паки автора сыгранными',
		unit: 'игроков',
		thresholds: [5, 15, 30, 75],
	},
	{
		id: 'a_peoples_author',
		category: 'reach',
		icon: 'users',
		title: 'Народный автор',
		rule: 'Подписчиков на страницу автора на FirePacks',
		unit: 'подписчиков',
		thresholds: [3, 10, 25, 100],
	},
	{
		id: 'a_wishlisted',
		category: 'reach',
		icon: 'layers',
		title: 'В списке желаний',
		rule: 'Уникальных пользователей FirePacks, добавивших паки автора в «Запланировано»',
		unit: 'игроков',
		thresholds: [5, 15, 40, 100],
	},
	{
		id: 'a_peoples_love',
		category: 'reach',
		icon: 'chat',
		title: 'Народная любовь',
		rule: 'Живые комментарии от других пользователей под паками и на странице автора',
		unit: 'комментариев',
		thresholds: [5, 20, 75, 250],
	},

	// Категория 2: Мастерство, удержание и баланс (5)
	{
		id: 'a_retention_master',
		category: 'craft',
		icon: 'shield',
		title: 'Мастер удержания',
		rule: 'Средняя доигрываемость паков (уникальные паки, ≥ 3 паков и ≥ 500 партий)',
		unit: '%',
		thresholds: [45, 50, 55, 60],
	},
	{
		id: 'a_golden_balance',
		category: 'craft',
		icon: 'balance',
		title: 'Золотой баланс',
		rule: 'Паки в комфортной зоне: взятие 50–75% и точность ≥ 60% (при ≥ 100 игр)',
		unit: 'паков',
		thresholds: [1, 3, 7, 15],
	},
	{
		id: 'a_challenge_maker',
		category: 'craft',
		icon: 'flame',
		title: 'Творец испытаний',
		rule: 'Сложные, но доигрываемые паки: взятие < 45% и доигрываемость ≥ 40% (при ≥ 100 игр)',
		unit: 'паков',
		thresholds: [1, 3, 5, 10],
	},
	{
		id: 'a_party_soul',
		category: 'craft',
		icon: 'spark',
		title: 'Душа компании',
		rule: 'Комфортные лёгкие паки для весёлого вечера: взятие ≥ 70% (при ≥ 100 игр)',
		unit: 'паков',
		thresholds: [1, 3, 5, 10],
	},
	{
		id: 'a_theme_architect',
		category: 'craft',
		icon: 'layers',
		title: 'Архитектор тем',
		rule: 'Паки, где по stats.themes до последнего основного раунда доходит ≥ 70% игроков (при ≥ 200 игр)',
		unit: 'паков',
		thresholds: [1, 3, 8, 15],
	},

	// Категория 3: Продуктивность (9)
	{
		id: 'a_arsenal',
		category: 'output',
		icon: 'grid',
		title: 'Арсенал автора',
		rule: 'Количество опубликованных паков автора в библиотеке',
		unit: 'паков',
		thresholds: [3, 10, 25, 50],
	},
	{
		id: 'a_question_factory',
		category: 'output',
		icon: 'book',
		title: 'Фабрика вопросов',
		rule: 'Суммарно создано вопросов во всех паках автора',
		unit: 'вопросов',
		thresholds: [500, 1500, 5000, 15000],
	},
	{
		id: 'a_showrunner',
		category: 'output',
		icon: 'tv',
		title: 'Шоураннер',
		rule: 'Максимальная длина собственной серии паков',
		unit: 'выпусков',
		thresholds: [3, 5, 10, 25],
	},
	{
		id: 'a_longevity',
		category: 'output',
		icon: 'clock',
		title: 'Долгожитель',
		rule: 'Разных календарных лет с релизами паков',
		unit: 'лет',
		thresholds: [2, 3, 5, 7],
	},
	{
		id: 'a_versatile',
		category: 'output',
		icon: 'compass',
		title: 'Универсал',
		rule: 'Количество разных основных тематик среди паков автора',
		unit: 'тем',
		thresholds: [2, 3, 4, 5],
	},
	{
		id: 'a_perfectionist',
		category: 'output',
		icon: 'wrench',
		title: 'Перфекционист',
		rule: 'Паки, обновлённые автором после первого релиза (более чем через сутки)',
		unit: 'паков',
		thresholds: [1, 3, 7, 15],
	},
	{
		id: 'a_team_player',
		category: 'output',
		icon: 'users',
		title: 'В команде',
		rule: 'Совместные паки с другими авторами (коллаборации)',
		unit: 'коллабов',
		thresholds: [1, 3, 5, 10],
	},
	{
		id: 'a_epic_scale',
		category: 'output',
		icon: 'layers',
		title: 'Эпический размах',
		rule: 'Мегапаки автора с ≥ 200 вопросами',
		unit: 'паков',
		thresholds: [1, 3, 7, 15],
	},
	{
		id: 'a_short_film',
		category: 'output',
		icon: 'zap',
		title: 'Мастер короткого метра',
		rule: 'Динамичные паки автора длительностью до 30 минут',
		unit: 'паков',
		thresholds: [1, 3, 7, 15],
	},

	// Категория 4: Форматы и тематика (9)
	{
		id: 'a_director',
		category: 'formats',
		icon: 'film',
		title: 'Режиссёр',
		rule: 'Видео-паки автора (доля видео-вопросов ≥ 40%)',
		unit: 'паков',
		thresholds: [1, 3, 7, 15],
	},
	{
		id: 'a_sound_engineer',
		category: 'formats',
		icon: 'music',
		title: 'Звукорежиссёр',
		rule: 'Аудио-паки автора (доля аудио-вопросов ≥ 50%)',
		unit: 'паков',
		thresholds: [1, 3, 7, 15],
	},
	{
		id: 'a_visual_artist',
		category: 'formats',
		icon: 'image',
		title: 'Визуальный художник',
		rule: 'Паки автора с долей картинок ≥ 60%',
		unit: 'паков',
		thresholds: [1, 3, 7, 15],
	},
	{
		id: 'a_wordsmith',
		category: 'formats',
		icon: 'text',
		title: 'Мастер слова',
		rule: 'Текстовые паки автора с долей текста ≥ 70%',
		unit: 'паков',
		thresholds: [1, 3, 7, 15],
	},
	{
		id: 'a_multimedia_prod',
		category: 'formats',
		icon: 'grid',
		title: 'Мультимедиа-продюсер',
		rule: 'Паки автора, сочетающие все 4 вида медиа (текст, картинки, аудио и видео)',
		unit: 'паков',
		thresholds: [1, 3, 7, 15],
	},
	{
		id: 'a_mono_author',
		category: 'formats',
		icon: 'compass',
		title: 'Хранитель вселенной',
		rule: 'Паки автора «целиком про одно» (главная тема ≥ 80% вопросов)',
		unit: 'паков',
		thresholds: [1, 3, 7, 15],
	},
	{
		id: 'a_meme_creator',
		category: 'formats',
		icon: 'crown',
		title: 'Мемодел',
		rule: 'Мемные паки автора (с пометкой мемности на FirePacks)',
		unit: 'паков',
		thresholds: [1, 3, 7, 15],
	},
	{
		id: 'a_holiday_host',
		category: 'formats',
		icon: 'spark',
		title: 'Праздничный организатор',
		rule: 'Праздничные паки автора (Новый год, Хэллоуин и другие праздники)',
		unit: 'паков',
		thresholds: [1, 2, 4],
	},
	{
		id: 'a_borderless',
		category: 'formats',
		icon: 'globe',
		title: 'Автор без границ',
		rule: 'Паки автора выходили на нескольких разных языках',
		unit: 'языков',
		thresholds: [2, 3],
	},

	// Категория 5: Steam Workshop и медийность (6; строго суммарно по всем площадкам)
	{
		id: 'a_steam_star',
		category: 'media',
		icon: 'steam',
		title: 'Звезда Мастерской',
		rule: 'Суммарные подписки в Мастерской Steam по основным релизам автора',
		unit: 'подписок',
		thresholds: [100, 500, 2000, 10000],
	},
	{
		id: 'a_cover_magnet',
		category: 'media',
		icon: 'magnet',
		title: 'Магнит обложки',
		rule: 'Паки в Steam с конверсией подписки/просмотры ≥ 40% (при ≥ 1 000 просмотров)',
		unit: 'паков',
		thresholds: [2, 5, 10, 20],
	},
	{
		id: 'a_on_screen',
		category: 'media',
		icon: 'play',
		title: 'На экранах',
		rule: 'Живых записей игр по пакам автора на всех площадках суммарно (YouTube, VK Live, Twitch, RuTube, VK Video)',
		unit: 'записей',
		thresholds: [1, 3, 10, 25],
	},
	{
		id: 'a_streamer_favorite',
		category: 'media',
		icon: 'broadcast',
		title: 'Свой среди стримеров',
		rule: 'Уникальных каналов, сыгравших паки автора (по всем площадкам суммарно)',
		unit: 'каналов',
		thresholds: [3, 5, 15, 30],
	},
	{
		id: 'a_prime_time',
		category: 'media',
		icon: 'clock',
		title: 'В прайм-тайме',
		rule: 'Суммарное эфирное время паков автора на записях стримов и видео',
		unit: 'ч',
		thresholds: [2, 10, 25, 50],
	},
	{
		id: 'a_two_fronts',
		category: 'media',
		icon: 'globe',
		title: 'На два фронта',
		rule: 'Автор публикует паки сразу и во ВКонтакте, и в Мастерской Steam',
		unit: 'площадок',
		thresholds: [1],
	},

	// Категория 6: Репутация и оформление (6)
	{
		id: 'a_original_hand',
		category: 'reputation',
		icon: 'feather',
		title: 'Оригинальный почерк',
		rule: '0 паков с плагиатом и средний процент внутренних повторов ≤ 3% при N паках',
		unit: 'паков',
		thresholds: [3, 5, 10, 20],
	},
	{
		id: 'a_face_to_player',
		category: 'reputation',
		icon: 'image',
		title: 'Лицом к игроку',
		rule: '100% паков автора оформлены собственной обложкой при N опубликованных паках',
		unit: 'паков',
		thresholds: [3, 5, 10, 20],
	},
	{
		id: 'a_business_card',
		category: 'reputation',
		icon: 'text',
		title: 'Визитная карточка',
		rule: 'Оформлен раздел «О себе» и написаны авторские описания к своим пакам на FirePacks',
		unit: 'описаний',
		thresholds: [1, 3, 10, 25],
	},
	{
		id: 'a_cited_classic',
		category: 'reputation',
		icon: 'book',
		title: 'Разошлось на цитаты',
		rule: 'Вопросы из паков автора позже встречались и цитировались в чужих паках',
		unit: 'чужих паков',
		thresholds: [3, 10, 30, 100],
	},
	{
		id: 'a_highest_mark',
		category: 'reputation',
		icon: 'award',
		title: 'Высшая проба',
		rule: 'Паки с высокой оценкой на FirePacks (Ур. I: 1 пак ≥ 8.0 · Ур. II: 3 пака ≥ 8.0 · Ур. III: 5 паков ≥ 8.5)',
		unit: 'паков',
		thresholds: [1, 3, 5],
	},
	{
		id: 'a_top_rating',
		category: 'reputation',
		icon: 'crown',
		title: 'Топ рейтинга FirePacks',
		rule: 'Позиция автора в общем рейтинге авторов FirePacks (Топ-100 / Топ-25 / Топ-10 / Топ-3)',
		unit: 'место',
		thresholds: [100, 25, 10, 3],
		isRank: true,
	},
];

/** Быстрый справочник определений по id (для тостов и фоновой синхронизации). */
export const PLAYER_DEF_BY_ID = new Map([
	...PLAYER_GENERAL_DEFS,
	...PLAYER_TOPIC_DEFS.map(d => ({ ...d, category: 'topics', unit: 'паков' })),
	...PLAYER_FORMAT_DEFS.map(d => ({ ...d, category: 'topics', unit: 'паков' })),
	...PLAYER_GENRE_DEFS.map(d => ({ ...d, category: 'topics', icon: 'tag', unit: 'паков' })),
	...PLAYER_KIND_DEFS.map(d => ({ ...d, category: 'topics', icon: 'spark', unit: 'паков' })),
	...PLAYER_ERA_DEFS,
	...PLAYER_COMMUNITY_DEFS,
	...PLAYER_SPECIAL_DEFS,
].map(def => [def.id, { ...def, cover: staticAchievementCover(def) }]));

export const AUTHOR_DEF_BY_ID = new Map(
	AUTHOR_ACHIEVEMENT_DEFS.map(def => [def.id, { ...def, cover: staticAchievementCover(def) }]),
);
