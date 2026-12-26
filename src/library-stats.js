// Агрегация статистики по всей библиотеке паков для страницы /stats.
//
// Работает только в Node поверх SQLite (data/sibase.db): вызывается при сборке
// статики (scripts/build-web.js → cf/public/stats.json) и на домашнем сервере
// (src/server.js → GET /stats.json). Из Worker (cf/src/index.js) этот файл
// недостижим и тянуть его туда нельзя.
//
// Все пять правил честности из плана (library-stats-page-plan.md §3.2) зашиты
// здесь одним местом:
//   1. Два среза: `vk` (p.url <> '') и `all` (ВК + эксклюзивы Steam);
//      проценты по AI-разметке считаются от размеченных паков.
//   2. Выбросы pack_duration > 12 ч отбрасываются; рекорды длительности
//      требуют breakdown IS NOT NULL, >= 50 вопросов и >= 50 игр.
//   3. Во всех публичных номинациях «Зала рекордов» строго p.obscene = 0
//      (status = 'ok' и obscene = 0).
//   4. Суммы игр делятся на MAX(1, stats_twins); рекорды по статистике
//      требуют stats_twins = 1 и достаточной выборки.
//   5. Снятые с публикации паки (hidden_packs) отсекаются тем, что сборка
//      передаёт соединение из openLibrary() (где им уже выставлен status='hidden').

import { jsonOrDefault, splitAuthors, authorsOrVk, AUTHOR_NAME_SQL } from './keys.js';
import {
	TOPICS, LEVELS, OTHER_KINDS, GENRES, FORMS, ORIGINS, ORIGIN_KEYS,
	HOLIDAYS, LANGUAGE_NAMES, MUSIC_KEY, DECADE_MIN,
} from './names.js';
import { settings } from './settings.js';
import { estimatePlayDuration } from './pack-duration.js';
import { packSlug, subjectSlug } from './slug.js';
import { logoUrl, thumbName } from './logo.js';
import { groupSubjects, subjectKey } from './subject.js';
import { HIDE_UNPLAYABLE_SQL } from './unplayable.js';
import {
	computeRoundCurveAndThemeRecords, computeFormats,
	computeAuthorsAndSeries, computeCitedRecords, enrichCommunity,
} from './library-stats-deep.js';
import { readOrComputeTopThemes } from './library-stats-themes.js';
import { computeTopQuestions } from './library-stats-questions.js';

/** Потолок чистой длительности контента (секунды): всё выше — артефакт старых XML. */
const MAX_CONTENT_SEC = 12 * 3600;

/** Год старта архива: более ранние кривые метки в графики не попадают. */
const MIN_YEAR = 2017;

/** Ключи тематик, участвующих в сравнении на /stats. */
const MAIN_TOPICS = ['mixed', 'games', 'music', 'anime', 'movies', 'sport', 'books', 'cartoons', 'comics', 'manga'];

/** Тематики, по которым считаем жанры (в порядке показа вкладок). */
const GENRE_TABS = ['music', 'games', 'anime', 'movies', 'sport', 'books', 'cartoons', 'comics', 'manga'];

/** Тематики, по которым раскладываем эпохи (десятилетия). */
const DECADE_TABS = ['all', 'music', 'movies', 'games', 'anime'];

/** Тематики для происхождения контента. */
const ORIGIN_TABS = ['music', 'movies', 'cartoons'];

/** Корзины длительности партии (минуты). */
const DURATION_BUCKETS = [
	{ key: '<30', min: 0, max: 30 },
	{ key: '30-60', min: 30, max: 60 },
	{ key: '60-90', min: 60, max: 90 },
	{ key: '90-120', min: 90, max: 120 },
	{ key: '120-180', min: 120, max: 180 },
	{ key: '180+', min: 180, max: Infinity },
];

/** Корзины числа вопросов (для графика «Почему паки бросают?»). */
const QUESTION_BUCKETS = [
	{ key: '<60', min: 1, max: 60 },
	{ key: '60-99', min: 60, max: 100 },
	{ key: '100-139', min: 100, max: 140 },
	{ key: '140-179', min: 140, max: 180 },
	{ key: '180-219', min: 180, max: 220 },
	{ key: '220+', min: 220, max: Infinity },
];

/** Корзины размера архива (МБ). */
const SIZE_BUCKETS = [
	{ key: '<10', min: 0, max: 10 },
	{ key: '10-30', min: 10, max: 30 },
	{ key: '30-60', min: 30, max: 60 },
	{ key: '60-100', min: 60, max: 100 },
	{ key: '100+', min: 100, max: Infinity },
];

/** Корзины доли спецвопросов (%). */
const SPECIAL_SHARE_BUCKETS = [
	{ key: '0', min: 0, max: 0.0001 },
	{ key: '1-5', min: 0.0001, max: 5 },
	{ key: '5-15', min: 5, max: 15 },
	{ key: '15+', min: 15, max: Infinity },
];

/** Корзины доли повторов франшиз (%). */
const REPEAT_BUCKETS = [
	{ key: '0', min: 0, max: 0.0001 },
	{ key: '1-9', min: 0.0001, max: 10 },
	{ key: '10-19', min: 10, max: 20 },
	{ key: '20+', min: 20, max: Infinity },
];

/** Возрастные группы целевой аудитории. */
const AGE_BUCKETS = [
	{ key: '<16', min: 0, max: 16 },
	{ key: '16-19', min: 16, max: 20 },
	{ key: '20-24', min: 20, max: 25 },
	{ key: '25-29', min: 25, max: 30 },
	{ key: '30+', min: 30, max: Infinity },
];

/** Корзины длины медиафайла media_avg (секунды) — B2. */
const MEDIA_PACE_BUCKETS = [
	{ key: '<10', min: 0.0001, max: 10 },
	{ key: '10-20', min: 10, max: 20 },
	{ key: '20-30', min: 20, max: 30 },
	{ key: '30-45', min: 30, max: 45 },
	{ key: '45+', min: 45, max: Infinity },
];

/** Корзины числа раундов в паке — B3. */
const ROUND_COUNT_BUCKETS = [
	{ key: '1-2', min: 1, max: 3 },
	{ key: '3', min: 3, max: 4 },
	{ key: '4', min: 4, max: 5 },
	{ key: '5', min: 5, max: 6 },
	{ key: '6+', min: 6, max: Infinity },
];

/** Корзины числа вопросов в одной обычной теме — B3. */
const Q_PER_THEME_KEYS = ['<=4', '5', '6', '7', '8-9', '10', '11+'];

/** Потолок вменяемой средней длины медиафайла (секунды): 10 мин. */
const MAX_SANE_MEDIA_AVG = 600;

/** Обратная карта «название праздника → ключ» для разбора franchises. */
const HOLIDAY_BY_NAME = new Map(
	Object.entries(HOLIDAYS).map(([key, name]) => [name.toLowerCase(), key]),
);

const round1 = value => Math.round(value * 10) / 10;

function median(values) {
	if (values.length === 0) {
		return 0;
	}

	const sorted = values.slice().sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);

	return sorted.length % 2 === 1
		? sorted[mid]
		: (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Язык пака тем же правилом, что и LANG_SQL в filters.js. */
function packLang(row) {
	const raw = (row.language_ai || row.language || '').trim().toLowerCase().slice(0, 2);

	return raw && Object.hasOwn(LANGUAGE_NAMES, raw) ? raw : 'unknown';
}

/** Год, месяц, день недели (0=Пн..6=Вс), час и календарный месяц (0..11) по МСК (UTC+3). */
function mskYearMonth(ts) {
	if (!Number.isFinite(ts) || ts <= 0) {
		return null;
	}

	const d = new Date(ts + 3 * 3600 * 1000);
	const year = d.getUTCFullYear();
	const calMonth = d.getUTCMonth();
	const month = String(calMonth + 1).padStart(2, '0');
	const dow = (d.getUTCDay() + 6) % 7; // 0 = Пн … 6 = Вс
	const hour = d.getUTCHours();

	return { year, ym: `${year}-${month}`, calMonth, dow, hour };
}

/** Есть ли указанная таблица в базе (на случай старой локальной копии). */
function hasTable(db, name) {
	return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name));
}

/** Создаёт пустой аккумулятор для одного среза ('vk' или 'all'). */
function createScopeAcc() {
	return {
		packs: 0,
		annotated: 0,
		questions: 0,
		themes: 0,
		rounds: 0,
		sizeBytes: 0,
		games: 0,
		completedGames: 0,
		shown: 0,
		answered: 0,
		correct: 0,
		withStats: 0,
		withLevel: 0,
		durationMeasured: 0,
		playSecSum: 0,
		playMins: [],
		qList: [],
		mbList: [],
		roundList: [],
		takeSum: 0,
		rightSum: 0,
		ratedCount: 0,
		compStarted: 0,
		compCompleted: 0,
		topics: new Map(),
		levels: new Map([4, 3, 2, 1].map(level => [level, {
			level,
			key: LEVELS[level].key,
			packs: 0,
			games: 0,
			compStarted: 0,
			compCompleted: 0,
			takeSum: 0,
			rightSum: 0,
			rated: 0,
		}])),
		contentItems: { text: 0, image: 0, audio: 0, video: 0, html: 0 },
		contentPacksWith: { text: 0, image: 0, audio: 0, video: 0, html: 0 },
		textOnlyPacks: 0,
		otherKinds: new Map(),
		otherKindsAnnotated: 0,
		genres: new Map(GENRE_TABS.map(topic => [topic, { total: 0, counts: new Map() }])),
		forms: new Map(['movies', 'manga'].map(topic => [topic, { total: 0, q: new Map() }])),
		languages: new Map(),
		holidays: new Map(),
		subjectRows: new Map(),
		decades: new Map(DECADE_TABS.map(tab => [tab, { total: 0, q: new Map() }])),
		origins: new Map(ORIGIN_TABS.map(tab => [tab, { total: 0, q: new Map() }])),
		ageTotal: 0,
		age: new Map(AGE_BUCKETS.map(b => [b.key, 0])),
		genderTotal: 0,
		gender: { men: 0, neutral: 0, women: 0 },
		durationBuckets: DURATION_BUCKETS.map(b => ({
			key: b.key, min: b.min, max: b.max, packs: 0, rated: 0, compStarted: 0, compCompleted: 0,
		})),
		questionBuckets: QUESTION_BUCKETS.map(b => ({
			key: b.key, min: b.min, max: b.max, packs: 0, rated: 0, compStarted: 0, compCompleted: 0,
		})),
		sizeBuckets: SIZE_BUCKETS.map(b => ({
			key: b.key, min: b.min, max: b.max, packs: 0, rated: 0, compStarted: 0, compCompleted: 0,
		})),
		mediaPace: {
			sum: 0,
			count: 0,
			list: [],
			buckets: MEDIA_PACE_BUCKETS.map(b => ({
				key: b.key, min: b.min, max: b.max, packs: 0, rated: 0, compStarted: 0, compCompleted: 0,
			})),
			byYear: new Map(), // year -> { sum, count, list }
		},
		structure: {
			roundsTotal: 0,
			roundBuckets: ROUND_COUNT_BUCKETS.map(b => ({ key: b.key, min: b.min, max: b.max, packs: 0 })),
			qptTotal: 0,
			qptCounts: new Map(Q_PER_THEME_KEYS.map(k => [k, 0])),
			finalMeasured: 0,
			withFinal: { packs: 0, compStarted: 0, compCompleted: 0 },
			withoutFinal: { packs: 0, compStarted: 0, compCompleted: 0 },
			ctrlWithFinal: { packs: 0, compStarted: 0, compCompleted: 0 },
			ctrlWithoutFinal: { packs: 0, compStarted: 0, compCompleted: 0 },
		},
		authorDiff: new Map([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(diff => [diff, {
			diff, packs: 0, leveled: 0, takeSum: 0, rightSum: 0,
		}])),
		specials: { auction: 0, cat: 0, noRisk: 0, forAll: 0, other: 0 },
		specialsKnown: 0,
		specialsWith: 0,
		specialBuckets: SPECIAL_SHARE_BUCKETS.map(b => ({
			key: b.key, min: b.min, max: b.max, packs: 0, rated: 0, compStarted: 0, compCompleted: 0,
		})),
		repeatKnown: 0,
		repeatBuckets: REPEAT_BUCKETS.map(b => ({ key: b.key, min: b.min, max: b.max, packs: 0 })),
		logoEffect: {
			with: { packs: 0, games: 0, compStarted: 0, compCompleted: 0 },
			without: { packs: 0, games: 0, compStarted: 0, compCompleted: 0 },
		},
		plagiarism: { clean: 0, trace: 0, partial: 0, compiled: 0, pack: 0 },
		evolution: new Map(),
		rhythm: {
			dow: new Array(7).fill(0),
			hours: new Array(24).fill(0),
			calMonths: new Array(12).fill(0),
		},
		scatterGrid: new Array(100).fill(0),
		years: new Map(),
		months: new Map(),
		franchisesAll: new Map(),
		franchisesRecent: new Map(),
		recentPacks: 0,
	};
}

function getTopicAcc(acc, key) {
	let item = acc.topics.get(key);

	if (!item) {
		item = {
			key,
			packs: 0,
			games: 0,
			qSum: 0,
			qCount: 0,
			mbSum: 0,
			mbCount: 0,
			takeSum: 0,
			rightSum: 0,
			rated: 0,
			compStarted: 0,
			compCompleted: 0,
			levels: [0, 0, 0, 0], // [l4 (easy), l3 (medium), l2 (hard), l1 (veryHard)]
		};
		acc.topics.set(key, item);
	}

	return item;
}

/** Добавить один пак в аккумулятор среза. */
function feedScope(acc, pack, recentCutoff) {
	acc.packs++;

	const isAnnotated = Boolean(pack.primary_topic && pack.primary_topic !== 'unknown');

	if (isAnnotated) {
		acc.annotated++;
	}

	const q = pack.question_count > 0 ? pack.question_count : 0;
	const th = pack.theme_count > 0 ? pack.theme_count : 0;
	const rd = pack.round_count > 0 ? pack.round_count : 0;
	const sz = pack.size > 0 ? pack.size : 0;

	acc.questions += q;
	acc.themes += th;
	acc.rounds += rd;
	acc.sizeBytes += sz;

	if (q > 0) acc.qList.push(q);
	if (sz > 0) acc.mbList.push(sz / 1024 / 1024);
	if (rd > 0) acc.roundList.push(rd);

	const twins = Math.max(1, pack.stats_twins || 1);
	const games = pack.started_games > 0 ? pack.started_games / twins : 0;
	const completed = pack.completed_games > 0 ? pack.completed_games / twins : 0;

	if (pack.found === 1) {
		acc.withStats++;
		acc.games += games;
		acc.completedGames += completed;
		acc.shown += (pack.shown || 0) / twins;
		acc.answered += (pack.answered || 0) / twins;
		acc.correct += (pack.correct || 0) / twins;
	}

	const hasReliableComp = pack.started_games >= 10 && twins === 1;

	if (hasReliableComp) {
		acc.compStarted += pack.started_games;
		acc.compCompleted += Math.min(pack.started_games, pack.completed_games || 0);
	}

	const hasLevel = pack.level >= 1 && pack.level <= 4;

	if (hasLevel) {
		acc.withLevel++;

		if (Number.isFinite(pack.take_percent) && Number.isFinite(pack.right_percent)) {
			acc.takeSum += pack.take_percent;
			acc.rightSum += pack.right_percent;
			acc.ratedCount++;

			// 10×10 фоновая плотность карты сложности
			const gx = Math.min(9, Math.max(0, Math.floor(pack.take_percent / 10)));
			const gy = Math.min(9, Math.max(0, Math.floor(pack.right_percent / 10)));
			acc.scatterGrid[gy * 10 + gx]++;
		}

		const lv = acc.levels.get(pack.level);

		if (lv) {
			lv.packs++;
			lv.games += games;

			if (hasReliableComp) {
				lv.compStarted += pack.started_games;
				lv.compCompleted += Math.min(pack.started_games, pack.completed_games || 0);
			}

			if (Number.isFinite(pack.take_percent) && Number.isFinite(pack.right_percent)) {
				lv.takeSum += pack.take_percent;
				lv.rightSum += pack.right_percent;
				lv.rated++;
			}
		}
	}

	// Длительность
	if (pack.playSec !== null) {
		const playMin = pack.playSec / 60;
		acc.durationMeasured++;
		acc.playSecSum += pack.playSec;
		acc.playMins.push(playMin);

		for (const bucket of acc.durationBuckets) {
			if (playMin >= bucket.min && playMin < bucket.max) {
				bucket.packs++;

				if (hasReliableComp) {
					bucket.rated++;
					bucket.compStarted += pack.started_games;
					bucket.compCompleted += Math.min(pack.started_games, pack.completed_games || 0);
				}

				break;
			}
		}
	}

	// Тематика
	if (pack.primary_topic && MAIN_TOPICS.includes(pack.primary_topic)) {
		const t = getTopicAcc(acc, pack.primary_topic);
		t.packs++;
		t.games += games;

		if (q > 0) {
			t.qSum += q;
			t.qCount++;
		}

		if (sz > 0) {
			t.mbSum += sz / 1024 / 1024;
			t.mbCount++;
		}

		if (hasLevel) {
			t.levels[4 - pack.level]++;

			if (Number.isFinite(pack.take_percent) && Number.isFinite(pack.right_percent)) {
				t.takeSum += pack.take_percent;
				t.rightSum += pack.right_percent;
				t.rated++;
			}
		}

		if (hasReliableComp) {
			t.compStarted += pack.started_games;
			t.compCompleted += Math.min(pack.started_games, pack.completed_games || 0);
		}
	}

	// Состав контента
	const cs = pack.contentStat;
	let hasAnyMedia = false;

	for (const kind of ['text', 'image', 'audio', 'video', 'html']) {
		const count = Number(cs[kind]) || 0;

		if (count > 0) {
			acc.contentItems[kind] += count;
			acc.contentPacksWith[kind]++;

			if (kind !== 'text') {
				hasAnyMedia = true;
			}
		}
	}

	if ((Number(cs.text) || 0) > 0 && !hasAnyMedia) {
		acc.textOnlyPacks++;
	}

	// Из чего делают солянки: основные тематики (доля >= otherKindShare) + виды «прочего»
	if (pack.primary_topic === 'mixed') {
		acc.otherKindsAnnotated++;
		const minShare = settings.otherKindShare ?? 0.1;

		for (const topicKey of ['anime', 'manga', 'games', 'movies', 'cartoons', 'books', 'comics', 'music']) {
			if ((pack.topicShares?.[topicKey] ?? 0) >= minShare) {
				acc.otherKinds.set(topicKey, (acc.otherKinds.get(topicKey) ?? 0) + 1);
			}
		}

		for (const item of pack.otherKinds) {
			if (item?.key && Object.hasOwn(OTHER_KINDS, item.key)) {
				acc.otherKinds.set(item.key, (acc.otherKinds.get(item.key) ?? 0) + 1);
			}
		}
	}

	// Жанры
	if (pack.genre_topic && acc.genres.has(pack.genre_topic) && pack.genres.length > 0) {
		const gAcc = acc.genres.get(pack.genre_topic);
		const validList = GENRES[pack.genre_topic]?.list ?? {};
		let counted = false;

		for (const item of pack.genres) {
			if (item?.key && Object.hasOwn(validList, item.key)) {
				gAcc.counts.set(item.key, (gAcc.counts.get(item.key) ?? 0) + 1);
				counted = true;
			}
		}

		if (counted) {
			gAcc.total++;
		}
	}

	// Носители (FORMS)
	if (pack.form_topic && acc.forms.has(pack.form_topic)
		&& (pack.form_coverage ?? 0) >= settings.formCoverage && pack.forms.length > 0) {
		const fAcc = acc.forms.get(pack.form_topic);
		const validList = FORMS[pack.form_topic]?.list ?? {};
		let counted = false;

		for (const item of pack.forms) {
			const weight = Number(item?.questions) || 0;
			// Вебтун — разновидность манхвы/маньхуа, не отдельный носитель
			const key = (pack.form_topic === 'manga' && item?.key === 'webtoon') ? 'manhwa' : item?.key;

			if (key && Object.hasOwn(validList, key) && weight > 0) {
				fAcc.q.set(key, (fAcc.q.get(key) ?? 0) + weight);
				counted = true;
			}
		}

		if (counted) {
			fAcc.total++;
		}
	}

	// Язык
	acc.languages.set(pack.lang, (acc.languages.get(pack.lang) ?? 0) + 1);

	// Предметы («Паки про одно»): считаем по тому же срезу, что и /subjects
	// (играбельные VK-паки с p.url <> ''), чтобы число «Все N тем» и счётчики
	// на чипах совпадали со страницей /subjects и разделами /subjects/<slug>.
	if (pack.isVk && pack.franchise_top && (pack.franchise_top_share ?? 0) >= settings.subjectPackShare) {
		acc.subjectRows.set(pack.franchise_top, (acc.subjectRows.get(pack.franchise_top) ?? 0) + 1);
	}

	// Десятилетия
	if ((pack.decade_coverage ?? 0) >= settings.decadeCoverage && pack.decades.length > 0) {
		const tabs = ['all'];
		const isMusic = pack.primary_topic === MUSIC_KEY || (pack.topicShares[MUSIC_KEY] ?? 0) >= settings.musicThreshold;

		if (isMusic) tabs.push('music');
		if (pack.primary_topic === 'movies') tabs.push('movies');
		if (pack.primary_topic === 'games') tabs.push('games');
		if (pack.primary_topic === 'anime') tabs.push('anime');

		for (const tab of tabs) {
			const dAcc = acc.decades.get(tab);
			let counted = false;

			for (const item of pack.decades) {
				const decade = Math.trunc(Number(item?.key));
				const weight = Number(item?.questions) || 0;

				if (Number.isFinite(decade) && decade >= DECADE_MIN && decade <= 2030 && weight > 0) {
					dAcc.q.set(decade, (dAcc.q.get(decade) ?? 0) + weight);
					counted = true;
				}
			}

			if (counted) {
				dAcc.total++;
			}
		}
	}

	// Происхождение
	if ((pack.origin_coverage ?? 0) >= settings.originCoverage && pack.origins.length > 0) {
		const isMusic = pack.primary_topic === MUSIC_KEY || (pack.topicShares[MUSIC_KEY] ?? 0) >= settings.musicThreshold;
		const tabs = [];

		if (isMusic) tabs.push('music');
		if (pack.primary_topic === 'movies') tabs.push('movies');
		if (pack.primary_topic === 'cartoons') tabs.push('cartoons');

		for (const tab of tabs) {
			const oAcc = acc.origins.get(tab);
			let counted = false;

			for (const item of pack.origins) {
				const weight = Number(item?.questions) || 0;

				if (item?.key && Object.hasOwn(ORIGINS, item.key) && weight > 0) {
					oAcc.q.set(item.key, (oAcc.q.get(item.key) ?? 0) + weight);
					counted = true;
				}
			}

			if (counted) {
				oAcc.total++;
			}
		}
	}

	// Аудитория
	if (Number.isFinite(pack.audience_from) && Number.isFinite(pack.audience_to)) {
		const mid = (pack.audience_from + pack.audience_to) / 2;

		for (const b of AGE_BUCKETS) {
			if (mid >= b.min && mid < b.max) {
				acc.age.set(b.key, (acc.age.get(b.key) ?? 0) + 1);
				acc.ageTotal++;
				break;
			}
		}
	}

	if (Number.isFinite(pack.audience_male)) {
		const edge = Math.round(settings.audienceGenderShare * 100);
		acc.genderTotal++;

		if (pack.audience_male >= edge) {
			acc.gender.men++;
		} else if (pack.audience_male <= 100 - edge) {
			acc.gender.women++;
		} else {
			acc.gender.neutral++;
		}
	}

	// Корзины числа вопросов и размера файла (для «Почему паки бросают?»)
	if (q > 0) {
		for (const bucket of acc.questionBuckets) {
			if (q >= bucket.min && q < bucket.max) {
				bucket.packs++;
				if (hasReliableComp) {
					bucket.rated++;
					bucket.compStarted += pack.started_games;
					bucket.compCompleted += Math.min(pack.started_games, pack.completed_games || 0);
				}
				break;
			}
		}
	}

	if (sz > 0) {
		const mb = sz / 1024 / 1024;
		for (const bucket of acc.sizeBuckets) {
			if (mb >= bucket.min && mb < bucket.max) {
				bucket.packs++;
				if (hasReliableComp) {
					bucket.rated++;
					bucket.compStarted += pack.started_games;
					bucket.compCompleted += Math.min(pack.started_games, pack.completed_games || 0);
				}
				break;
			}
		}
	}

	// Авторская сложность 1–10 vs реальность
	const aDiff = Math.trunc(Number(pack.author_difficulty));
	if (Number.isFinite(aDiff) && aDiff >= 1 && aDiff <= 10) {
		const ad = acc.authorDiff.get(aDiff);
		ad.packs++;
		if (hasLevel && Number.isFinite(pack.take_percent) && Number.isFinite(pack.right_percent)) {
			ad.leveled++;
			ad.takeSum += pack.take_percent;
			ad.rightSum += pack.right_percent;
		}
	}

	// Качество: спецвопросы, повторы, обложка, оригинальность
	if (pack.special_count !== null && pack.special_count !== undefined) {
		acc.specialsKnown++;
		const spCount = Math.max(0, Number(pack.special_count) || 0);
		if (spCount > 0) {
			acc.specialsWith++;
			const spObj = pack.specialStat;
			if (spObj && typeof spObj === 'object') {
				for (const key of ['auction', 'cat', 'noRisk', 'forAll', 'other']) {
					acc.specials[key] += Number(spObj[key]) || 0;
				}
			}
		}

		if (q > 0) {
			const spPct = (spCount / q) * 100;
			for (const bucket of acc.specialBuckets) {
				if (spPct >= bucket.min && spPct < bucket.max) {
					bucket.packs++;
					if (hasReliableComp) {
						bucket.rated++;
						bucket.compStarted += pack.started_games;
						bucket.compCompleted += Math.min(pack.started_games, pack.completed_games || 0);
					}
					break;
				}
			}
		}
	}

	if (Number.isFinite(pack.repeat_share)) {
		acc.repeatKnown++;
		const repPct = Math.max(0, pack.repeat_share * 100);
		for (const bucket of acc.repeatBuckets) {
			if (repPct >= bucket.min && repPct < bucket.max) {
				bucket.packs++;
				break;
			}
		}
	}

	const hasLogo = pack.logo_state === 'ok' && Boolean(pack.logo_file);
	const logoSlot = hasLogo ? acc.logoEffect.with : acc.logoEffect.without;
	logoSlot.packs++;
	logoSlot.games += games;
	if (hasReliableComp) {
		logoSlot.compStarted += pack.started_games;
		logoSlot.compCompleted += Math.min(pack.started_games, pack.completed_games || 0);
	}

	const plag = pack.plagiarism_kind;
	if (plag && Object.hasOwn(acc.plagiarism, plag)) {
		acc.plagiarism[plag]++;
	} else {
		acc.plagiarism.clean++;
	}

	// Таймлайн, эволюция и ритм публикаций (МСК)
	const ym = mskYearMonth(pack.vk_ts);

	// B2: Эффект клипового темпа (media_avg и его эволюция по годам)
	const mediaAvg = Number(pack.media_avg);
	if (Number.isFinite(mediaAvg) && mediaAvg > 0 && mediaAvg <= MAX_SANE_MEDIA_AVG) {
		acc.mediaPace.sum += mediaAvg;
		acc.mediaPace.count++;
		acc.mediaPace.list.push(mediaAvg);

		for (const bucket of acc.mediaPace.buckets) {
			if (mediaAvg >= bucket.min && mediaAvg < bucket.max) {
				bucket.packs++;
				if (hasReliableComp) {
					bucket.rated++;
					bucket.compStarted += pack.started_games;
					bucket.compCompleted += Math.min(pack.started_games, pack.completed_games || 0);
				}
				break;
			}
		}

		if (ym && ym.year >= MIN_YEAR) {
			let yMp = acc.mediaPace.byYear.get(ym.year);
			if (!yMp) {
				yMp = { sum: 0, count: 0, list: [] };
				acc.mediaPace.byYear.set(ym.year, yMp);
			}
			yMp.sum += mediaAvg;
			yMp.count++;
			yMp.list.push(mediaAvg);
		}
	}

	// B3: Анатомия структуры пака (раунды, вопросов в теме, эффект Финала)
	if (rd > 0) {
		acc.structure.roundsTotal++;
		for (const b of acc.structure.roundBuckets) {
			if (rd >= b.min && rd < b.max) {
				b.packs++;
				break;
			}
		}
	}

	const bd = pack.durBreakdown;
	const hasFinalKnown = Boolean(bd && typeof bd === 'object' && Number.isFinite(Number(bd.finalThemes)));
	const finalThemes = hasFinalKnown ? Math.max(0, Number(bd.finalThemes) || 0) : 0;
	const finalQ = hasFinalKnown ? Math.max(0, Number(bd.finalQ) || 0) : 0;
	const regularQ = hasFinalKnown && Number.isFinite(Number(bd.regularQ)) ? Math.max(0, Number(bd.regularQ)) : q;
	const regularThemes = hasFinalKnown ? Math.max(0, th - finalThemes) : th;

	if (regularThemes > 0 && regularQ > 0) {
		const qpt = Math.round(regularQ / regularThemes);
		if (qpt >= 1 && qpt <= 40) {
			acc.structure.qptTotal++;
			const qKey = qpt <= 4 ? '<=4'
				: qpt === 5 ? '5'
				: qpt === 6 ? '6'
				: qpt === 7 ? '7'
				: qpt <= 9 ? '8-9'
				: qpt === 10 ? '10'
				: '11+';
			acc.structure.qptCounts.set(qKey, (acc.structure.qptCounts.get(qKey) ?? 0) + 1);
		}
	}

	if (hasFinalKnown) {
		const hasFinal = finalThemes > 0 || finalQ > 0;
		acc.structure.finalMeasured++;
		const slot = hasFinal ? acc.structure.withFinal : acc.structure.withoutFinal;
		slot.packs++;
		if (hasReliableComp) {
			slot.compStarted += pack.started_games;
			slot.compCompleted += Math.min(pack.started_games, pack.completed_games || 0);
		}
		if (pack.isVk && q >= 80 && q <= 160) {
			const cSlot = hasFinal ? acc.structure.ctrlWithFinal : acc.structure.ctrlWithoutFinal;
			cSlot.packs++;
			if (hasReliableComp) {
				cSlot.compStarted += pack.started_games;
				cSlot.compCompleted += Math.min(pack.started_games, pack.completed_games || 0);
			}
		}
	}

	if (ym && ym.year >= MIN_YEAR) {
		const yEntry = acc.years.get(ym.year) ?? { year: ym.year, vk: 0, steamOnly: 0 };
		if (pack.isVk) yEntry.vk++; else yEntry.steamOnly++;
		acc.years.set(ym.year, yEntry);

		const mEntry = acc.months.get(ym.ym) ?? { month: ym.ym, vk: 0, steamOnly: 0 };
		if (pack.isVk) mEntry.vk++; else mEntry.steamOnly++;
		acc.months.set(ym.ym, mEntry);

		const ev = acc.evolution.get(ym.year) ?? {
			year: ym.year, packs: 0, qSum: 0, qCount: 0, mbSum: 0, mbCount: 0,
			text: 0, image: 0, audio: 0, video: 0,
		};
		ev.packs++;
		if (q > 0) { ev.qSum += q; ev.qCount++; }
		if (sz > 0) { ev.mbSum += sz / 1024 / 1024; ev.mbCount++; }
		ev.text += Number(cs.text) || 0;
		ev.image += Number(cs.image) || 0;
		ev.audio += Number(cs.audio) || 0;
		ev.video += Number(cs.video) || 0;
		acc.evolution.set(ym.year, ev);

		acc.rhythm.dow[ym.dow]++;
		acc.rhythm.hours[ym.hour]++;
		acc.rhythm.calMonths[ym.calMonth]++;
	}

	// Франшизы и праздники
	const isRecent = pack.vk_ts >= recentCutoff;

	if (isRecent && isAnnotated) {
		acc.recentPacks++;
	}

	const seenHolidays = new Set();
	const seenFranchises = new Set();

	for (const item of pack.franchises) {
		const name = String(item?.name ?? '').trim();

		if (!name) {
			continue;
		}

		if (item.kind === 'holiday' && (item.share ?? 0) >= settings.subjectPackShare) {
			const hKey = HOLIDAY_BY_NAME.get(name.toLowerCase());

			if (hKey && !seenHolidays.has(hKey)) {
				seenHolidays.add(hKey);
				acc.holidays.set(hKey, (acc.holidays.get(hKey) ?? 0) + 1);
			}

			continue;
		}

		if (item.kind === 'work' || item.kind === 'area') {
			const key = subjectKey(name);

			if (!key || seenFranchises.has(key)) {
				continue;
			}

			seenFranchises.add(key);

			const entry = acc.franchisesAll.get(key) ?? { key, name, packs: 0 };
			entry.packs++;
			// Предпочитаем более короткое/опрятное имя с заглавной
			if (name.length < entry.name.length && name[0] === name[0].toUpperCase()) {
				entry.name = name;
			}
			acc.franchisesAll.set(key, entry);

			if (isRecent) {
				const rEntry = acc.franchisesRecent.get(key) ?? { key, name: entry.name, packs: 0 };
				rEntry.packs++;
				acc.franchisesRecent.set(key, rEntry);
			}
		}
	}
}

/** Превращает аккумулятор среза в финальный компактный объект для stats.json. */
function finalizeScope(acc, authorCounts, now) {
	const topics = [...acc.topics.values()]
		.sort((a, b) => b.packs - a.packs)
		.map(item => ({
			key: item.key,
			packs: item.packs,
			games: Math.round(item.games),
			avgQ: item.qCount > 0 ? Math.round(item.qSum / item.qCount) : 0,
			avgMb: item.mbCount > 0 ? round1(item.mbSum / item.mbCount) : 0,
			avgTake: item.rated > 0 ? round1(item.takeSum / item.rated) : null,
			avgRight: item.rated > 0 ? round1(item.rightSum / item.rated) : null,
			avgComp: item.compStarted > 0 ? round1(item.compCompleted / item.compStarted * 100) : null,
			levels: item.levels,
		}));

	const levels = [4, 3, 2, 1].map(level => {
		const item = acc.levels.get(level);

		return {
			level,
			key: item.key,
			packs: item.packs,
			games: Math.round(item.games),
			avgComp: item.compStarted > 0 ? round1(item.compCompleted / item.compStarted * 100) : null,
			avgTake: item.rated > 0 ? round1(item.takeSum / item.rated) : null,
			avgRight: item.rated > 0 ? round1(item.rightSum / item.rated) : null,
		};
	});

	const otherKinds = [...acc.otherKinds.entries()]
		.map(([key, packs]) => ({ key, packs }))
		.sort((a, b) => b.packs - a.packs);

	const genres = {};

	for (const topic of GENRE_TABS) {
		const gAcc = acc.genres.get(topic);
		const items = [...gAcc.counts.entries()]
			.map(([key, packs]) => ({ key, packs }))
			.sort((a, b) => b.packs - a.packs);

		if (items.length > 0) {
			genres[topic] = { total: gAcc.total, items };
		}
	}

	const forms = {};

	for (const topic of ['movies', 'manga']) {
		const fAcc = acc.forms.get(topic);
		const items = [...fAcc.q.entries()]
			.map(([key, q]) => ({ key, q: Math.round(q) }))
			.sort((a, b) => b.q - a.q);

		if (items.length > 0) {
			forms[topic] = { total: fAcc.total, items };
		}
	}

	const languages = [...acc.languages.entries()]
		.map(([key, packs]) => ({ key, packs }))
		.sort((a, b) => (a.key === 'unknown') - (b.key === 'unknown') || b.packs - a.packs);

	const holidays = [...acc.holidays.entries()]
		.map(([key, packs]) => ({ key, packs }))
		.sort((a, b) => b.packs - a.packs);

	const groupedSubjects = groupSubjects(
		[...acc.subjectRows.entries()].map(([name, count]) => ({ name, count })),
	);
	const subjectSet = new Map(
		groupedSubjects.filter(g => g.count >= 2).map(g => [g.key, { name: g.name, slug: subjectSlug(g.key) }]),
	);
	const subjects = groupedSubjects.slice(0, 12).map(g => ({
		name: g.name,
		slug: subjectSlug(g.key),
		count: g.count,
	}));

	const decades = {};

	for (const tab of DECADE_TABS) {
		const dAcc = acc.decades.get(tab);
		const items = [...dAcc.q.entries()]
			.map(([decade, q]) => ({ decade, q: Math.round(q) }))
			.sort((a, b) => a.decade - b.decade);
		decades[tab] = { total: dAcc.total, items };
	}

	const origins = {};

	for (const tab of ORIGIN_TABS) {
		const oAcc = acc.origins.get(tab);
		const items = ORIGIN_KEYS
			.map(key => ({ key, q: Math.round(oAcc.q.get(key) ?? 0) }))
			.filter(item => item.q > 0);
		origins[tab] = { total: oAcc.total, items };
	}

	const age = AGE_BUCKETS.map(b => ({ key: b.key, packs: acc.age.get(b.key) ?? 0 }));
	const topAge = age.slice().sort((a, b) => b.packs - a.packs)[0]?.key ?? '20-24';

	const finalizeCompBuckets = list => list.map(b => ({
		key: b.key,
		packs: b.packs,
		rated: b.rated,
		avgComp: b.compStarted > 0 ? round1(b.compCompleted / b.compStarted * 100) : null,
	}));

	const durationBuckets = finalizeCompBuckets(acc.durationBuckets);
	const questionBuckets = finalizeCompBuckets(acc.questionBuckets);
	const sizeBuckets = finalizeCompBuckets(acc.sizeBuckets);

	// B2: Эффект клипового темпа
	const mediaPaceByYear = [];
	const nowYmForPace = mskYearMonth(now);
	const maxYearForPace = nowYmForPace?.year ?? new Date(now).getUTCFullYear();
	for (let y = MIN_YEAR; y <= maxYearForPace; y++) {
		const item = acc.mediaPace.byYear.get(y);
		if (item && item.count >= 15) {
			mediaPaceByYear.push({
				year: y,
				avg: round1(item.sum / item.count),
				median: round1(median(item.list)),
				packs: item.count,
			});
		}
	}
	const mediaPace = {
		measured: acc.mediaPace.count,
		avgSec: acc.mediaPace.count > 0 ? round1(acc.mediaPace.sum / acc.mediaPace.count) : null,
		medianSec: acc.mediaPace.count > 0 ? round1(median(acc.mediaPace.list)) : null,
		buckets: finalizeCompBuckets(acc.mediaPace.buckets),
		byYear: mediaPaceByYear,
	};

	// B3: Анатомия структуры пака и эффект Финала
	const finSide = (slot, denom) => ({
		packs: slot.packs,
		share: denom > 0 ? round1((slot.packs / denom) * 100) : 0,
		avgComp: slot.compStarted > 0 ? round1((slot.compCompleted / slot.compStarted) * 100) : null,
	});
	const ctrlDenom = acc.structure.ctrlWithFinal.packs + acc.structure.ctrlWithoutFinal.packs;
	const structure = {
		roundsTotal: acc.structure.roundsTotal,
		rounds: acc.structure.roundBuckets.map(b => ({
			key: b.key,
			packs: b.packs,
			share: acc.structure.roundsTotal > 0 ? round1((b.packs / acc.structure.roundsTotal) * 100) : 0,
		})),
		qptTotal: acc.structure.qptTotal,
		qPerTheme: Q_PER_THEME_KEYS.map(key => {
			const packs = acc.structure.qptCounts.get(key) ?? 0;
			return {
				key,
				packs,
				share: acc.structure.qptTotal > 0 ? round1((packs / acc.structure.qptTotal) * 100) : 0,
			};
		}),
		finalMeasured: acc.structure.finalMeasured,
		finalEffect: {
			withFinal: finSide(acc.structure.withFinal, acc.structure.finalMeasured),
			withoutFinal: finSide(acc.structure.withoutFinal, acc.structure.finalMeasured),
			controlled: {
				withFinal: finSide(acc.structure.ctrlWithFinal, ctrlDenom),
				withoutFinal: finSide(acc.structure.ctrlWithoutFinal, ctrlDenom),
			},
		},
	};

	const authorDiff = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(diff => {
		const item = acc.authorDiff.get(diff);

		return {
			diff,
			packs: item.packs,
			leveled: item.leveled,
			avgTake: item.leveled > 0 ? round1(item.takeSum / item.leveled) : null,
			avgRight: item.leveled > 0 ? round1(item.rightSum / item.leveled) : null,
		};
	});

	const logoSide = slot => ({
		packs: slot.packs,
		avgGames: slot.packs > 0 ? round1(slot.games / slot.packs) : 0,
		avgComp: slot.compStarted > 0 ? round1(slot.compCompleted / slot.compStarted * 100) : null,
	});

	const quality = {
		specialsKnown: acc.specialsKnown,
		specialsWith: acc.specialsWith,
		specials: acc.specials,
		specialBuckets: finalizeCompBuckets(acc.specialBuckets),
		repeatKnown: acc.repeatKnown,
		repeatBuckets: acc.repeatBuckets.map(b => ({ key: b.key, packs: b.packs })),
		logoEffect: {
			withLogo: logoSide(acc.logoEffect.with),
			withoutLogo: logoSide(acc.logoEffect.without),
		},
		plagiarism: ['clean', 'trace', 'partial', 'compiled', 'pack'].map(key => ({
			key,
			packs: acc.plagiarism[key],
		})),
	};

	// Таймлайн: все годы от MIN_YEAR до текущего и последние 24 месяца
	const nowYm = mskYearMonth(now);
	const maxYear = nowYm?.year ?? new Date(now).getUTCFullYear();
	const years = [];
	const evolution = [];

	for (let y = MIN_YEAR; y <= maxYear; y++) {
		years.push(acc.years.get(y) ?? { year: y, vk: 0, steamOnly: 0 });
		const ev = acc.evolution.get(y);
		if (ev && ev.packs > 0) {
			const mTot = ev.text + ev.image + ev.audio + ev.video || 1;
			evolution.push({
				year: y,
				packs: ev.packs,
				avgMb: ev.mbCount > 0 ? round1(ev.mbSum / ev.mbCount) : 0,
				avgQ: ev.qCount > 0 ? Math.round(ev.qSum / ev.qCount) : 0,
				text: round1((ev.text / mTot) * 100),
				image: round1((ev.image / mTot) * 100),
				audio: round1((ev.audio / mTot) * 100),
				video: round1((ev.video / mTot) * 100),
			});
		}
	}

	const months = [];
	const curDate = new Date(now + 3 * 3600 * 1000);
	const curY = curDate.getUTCFullYear();
	const curM = curDate.getUTCMonth(); // 0-based

	for (let offset = 23; offset >= 0; offset--) {
		const d = new Date(Date.UTC(curY, curM - offset, 1));
		const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
		months.push(acc.months.get(key) ?? { month: key, vk: 0, steamOnly: 0 });
	}

	// Франшизы: всего, за 90 дней и растущие (в тренде)
	const decorateFranchise = entry => {
		const subj = subjectSet.get(entry.key);

		return {
			name: subj?.name ?? entry.name,
			slug: subj?.slug ?? null,
			packs: entry.packs,
		};
	};

	const franchisesAll = [...acc.franchisesAll.values()]
		.sort((a, b) => b.packs - a.packs)
		.slice(0, 18)
		.map(decorateFranchise);

	const franchisesRecent = [...acc.franchisesRecent.values()]
		.sort((a, b) => b.packs - a.packs)
		.slice(0, 15)
		.map(decorateFranchise);

	const rising = [];

	if (acc.recentPacks >= 20 && acc.annotated >= 100) {
		for (const r of acc.franchisesRecent.values()) {
			if (r.packs < 3) {
				continue;
			}

			const total = acc.franchisesAll.get(r.key)?.packs ?? r.packs;
			const recentShare = r.packs / acc.recentPacks;
			const histShare = total / acc.annotated;
			const lift = histShare > 0 ? recentShare / histShare : 0;

			if (lift >= 1.7) {
				const subj = subjectSet.get(r.key);
				rising.push({
					name: subj?.name ?? r.name,
					slug: subj?.slug ?? null,
					recent: r.packs,
					all: total,
					lift: round1(lift),
				});
			}
		}

		rising.sort((a, b) => b.lift - a.lift || b.recent - a.recent);
	}

	return {
		summary: {
			packs: acc.packs,
			annotated: acc.annotated,
			questions: acc.questions,
			themes: acc.themes,
			rounds: acc.rounds,
			authors: authorCounts.authors,
			signatures: authorCounts.signatures,
			sizeBytes: acc.sizeBytes,
			games: Math.round(acc.games),
			completedGames: Math.round(acc.completedGames),
			shown: Math.round(acc.shown),
			answered: Math.round(acc.answered),
			correct: Math.round(acc.correct),
			withStats: acc.withStats,
			withLevel: acc.withLevel,
			durationMeasured: acc.durationMeasured,
			playHours: Math.round(acc.playSecSum / 3600),
			medianPlayMin: Math.round(median(acc.playMins)),
			medianQuestions: Math.round(median(acc.qList)),
			medianSizeMb: round1(median(acc.mbList)),
			medianRounds: Math.round(median(acc.roundList)),
			avgTake: acc.ratedCount > 0 ? round1(acc.takeSum / acc.ratedCount) : null,
			avgRight: acc.ratedCount > 0 ? round1(acc.rightSum / acc.ratedCount) : null,
			avgCompletion: acc.compStarted > 0 ? round1(acc.compCompleted / acc.compStarted * 100) : null,
			topTopic: topics[0]?.key ?? 'mixed',
			topAge,
		},
		topics,
		levels,
		content: {
			items: acc.contentItems,
			packsWith: acc.contentPacksWith,
			textOnlyPacks: acc.textOnlyPacks,
		},
		otherKinds: {
			annotated: acc.otherKindsAnnotated,
			items: otherKinds,
		},
		genres,
		forms,
		languages,
		holidays,
		subjects: {
			total: groupedSubjects.length,
			items: subjects,
		},
		decades,
		origins,
		audience: {
			ageTotal: acc.ageTotal,
			age,
			genderTotal: acc.genderTotal,
			gender: acc.gender,
		},
		durationBuckets,
		questionBuckets,
		sizeBuckets,
		mediaPace,
		structure,
		authorDiff,
		quality,
		timeline: { years, months },
		evolution,
		rhythm: acc.rhythm,
		scatterGrid: acc.scatterGrid,
		franchises: {
			all: franchisesAll,
			recent90: franchisesRecent,
			rising: rising.slice(0, 12),
		},
	};
}

/**
 * Посчитать полный срез статистики библиотеки по открытой SQLite-базе.
 *
 * @param {import('node:sqlite').DatabaseSync} db база (из openLibrary() при сборке или src/db.js дома)
 * @param {object} [options]
 * @param {number} [options.now] текущее время (мс)
 * @param {object|null} [options.community] снимок из D1 (.wrangler/community-stats.json), если есть
 * @param {boolean} [options.useThumbName=true] true для Cloudflare (AVIF thumbName), false для localhost
 */
export function computeLibraryStats(db, options = {}) {
	const now = options.now ?? Date.now();
	const community = options.community ?? null;
	const useThumbName = options.useThumbName !== false;
	const recentCutoff = now - 90 * 24 * 3600 * 1000;

	const hasDuration = hasTable(db, 'pack_duration');
	const hasSteam = hasTable(db, 'pack_steam');
	const hasUnplayable = hasTable(db, 'pack_unplayable');
	const unplayableFilter = hasUnplayable ? ` AND ${HIDE_UNPLAYABLE_SQL}` : '';

	// Подсчёт авторов в общей базе одним проходом SQL
	const authorRowAll = db.prepare(`
		SELECT COUNT(DISTINCT a.canon_key) AS authors, COUNT(DISTINCT a.author_key) AS signatures
		FROM pack_authors a JOIN packages p ON p.id = a.package_id
		WHERE p.status = 'ok'${unplayableFilter}
	`).get() ?? { authors: 0, signatures: 0 };

	// Канонические имена авторов для подписей в «Зале рекордов»
	const authorDisplay = new Map();

	for (const row of db.prepare(`
		WITH best AS (${AUTHOR_NAME_SQL})
		SELECT a.package_id, COALESCE(best.name, a.canon_name, a.author) AS name
		FROM pack_authors a LEFT JOIN best ON best.k = a.canon_key
		JOIN packages p ON p.id = a.package_id
		WHERE p.status = 'ok' AND p.obscene = 0${unplayableFilter}
	`).all()) {
		if (!authorDisplay.has(row.package_id)) {
			authorDisplay.set(row.package_id, row.name);
		}
	}

	// Справочник Steam (подписки и просмотры по target_package_id)
	const steamByTarget = new Map();
	let steamSubscriptions = 0;
	let steamViews = 0;

	if (hasSteam) {
		for (const row of db.prepare(`
			SELECT target_package_id, is_primary, subscriptions, views, created_at
			FROM pack_steam
			WHERE state = 'ok'
		`).all()) {
			steamSubscriptions += row.subscriptions || 0;
			steamViews += row.views || 0;

			if (row.is_primary === 1) {
				steamByTarget.set(row.target_package_id, {
					subscriptions: row.subscriptions || 0,
					views: row.views || 0,
					createdAt: row.created_at || 0,
				});
			}
		}
	}

	const durationJoin = hasDuration
		? `LEFT JOIN pack_duration d ON d.package_id = p.id`
		: '';
	const durationCols = hasDuration
		? `d.duration AS dur_sec, d.breakdown AS dur_breakdown`
		: `NULL AS dur_sec, NULL AS dur_breakdown`;

	const rows = db.prepare(`
		SELECT
			p.id, p.name, p.file_name, p.url, p.vk_ts, p.authors, p.vk_author,
			p.size, p.question_count, p.round_count, p.theme_count, p.author_difficulty,
			p.primary_topic, p.topic_shares, p.content_stat, p.special_count, p.special_stat,
			p.other_kinds, p.genres, p.genre_topic, p.forms, p.form_topic, p.form_coverage,
			p.decades, p.decade_coverage, p.origins, p.origin_coverage,
			p.franchises, p.franchise_top, p.franchise_top_share, p.repeat_share,
			p.audience_from, p.audience_to, p.audience_male,
			p.language, p.language_ai, p.logo_state, p.logo_file, p.media_avg,
			p.stats_twins, p.obscene, p.plagiarism_kind, p.plagiarism_sources,
			s.started_games, s.completed_games, s.shown, s.answered, s.correct,
			s.take_percent, s.right_percent, s.level, s.found,
			${durationCols}
		FROM packages p
		LEFT JOIN stats s ON s.package_id = p.id
		${durationJoin}
		WHERE p.status = 'ok'${unplayableFilter}
	`).all();

	const allAcc = createScopeAcc();
	const packMap = new Map();
	const scatterCandidates = [];

	// Для блока сравнения ВК vs Steam (без дублирования полного прохода vkAcc)
	let vkPacks = 0;
	let vkQSum = 0;
	let vkQCount = 0;
	let vkMbSum = 0;
	let vkMbCount = 0;
	let vkOnlyCount = 0;
	let bothCount = 0;
	let steamOnlyCount = 0;
	let vkRecent90 = 0;
	let steamRecent90 = 0;
	let steamQSum = 0;
	let steamQCount = 0;
	let steamMbSum = 0;
	let steamMbCount = 0;

	// Пулы кандидатов для «Зала рекордов» (strictly obscene = 0 и открыты гостю)
	const recPools = {
		mostPlayed: [],
		mostCompleted: [],
		mostDeceptive: [],
		hardest: [],
		easiest: [],
		longestPlay: [],
		mostQuestions: [],
		shortestPlay: [],
		topSteam: [],
	};

	const recordCard = (row, value, extra = null) => {
		const name = row.name ?? row.file_name ?? `#${row.id}`;
		const rawAuthor = authorDisplay.get(row.id)
			?? splitAuthors(authorsOrVk(jsonOrDefault(row.authors, []), row.vk_author))[0]
			?? '';
		const logo = row.logo_state === 'ok' && row.logo_file
			? logoUrl(useThumbName ? thumbName(row.logo_file) : row.logo_file)
			: null;

		return {
			id: row.id,
			slug: packSlug(name),
			name,
			topic: row.primary_topic ?? 'unknown',
			logo,
			author: rawAuthor,
			value,
			...(extra ? { extra } : {}),
		};
	};

	for (const row of rows) {
		const isVk = Boolean(row.url);
		const steamInfo = steamByTarget.get(row.id) ?? null;

		if (isVk) {
			vkPacks++;
			if (steamInfo) bothCount++; else vkOnlyCount++;
			if (row.vk_ts >= recentCutoff) vkRecent90++;
			if (row.question_count > 0) {
				vkQSum += row.question_count;
				vkQCount++;
			}
			if (row.size > 0) {
				vkMbSum += row.size / 1024 / 1024;
				vkMbCount++;
			}
		} else {
			steamOnlyCount++;
			if (row.vk_ts >= recentCutoff) steamRecent90++;
			if (row.question_count > 0) {
				steamQSum += row.question_count;
				steamQCount++;
			}
			if (row.size > 0) {
				steamMbSum += row.size / 1024 / 1024;
				steamMbCount++;
			}
		}

		// Длительность партии с защитой от выбросов (> 12 ч чистого контента)
		let playSec = null;
		let hasBreakdown = false;
		let durBreakdown = null;

		if (row.dur_sec > 0 && row.dur_sec <= MAX_CONTENT_SEC) {
			const breakdown = row.dur_breakdown ? jsonOrDefault(row.dur_breakdown, null) : null;
			durBreakdown = breakdown;
			hasBreakdown = Boolean(breakdown);
			const est = estimatePlayDuration(
				breakdown,
				{
					contentSec: row.dur_sec,
					questionCount: row.question_count,
					roundCount: row.round_count,
					themeCount: row.theme_count,
					specialStat: jsonOrDefault(row.special_stat, null),
				},
				row.found === 1 ? {
					takePercent: row.take_percent,
					rightPercent: row.right_percent,
					shown: row.shown,
				} : null,
			);

			if (est && est.total > 0) {
				playSec = est.total;
			}
		}

		const parsed = {
			...row,
			isVk,
			playSec,
			durBreakdown,
			lang: packLang(row),
			contentStat: jsonOrDefault(row.content_stat, {}),
			specialStat: jsonOrDefault(row.special_stat, null),
			topicShares: jsonOrDefault(row.topic_shares, {}),
			otherKinds: jsonOrDefault(row.other_kinds, []),
			genres: jsonOrDefault(row.genres, []),
			forms: jsonOrDefault(row.forms, []),
			decades: jsonOrDefault(row.decades, []),
			origins: jsonOrDefault(row.origins, []),
			franchises: jsonOrDefault(row.franchises, []),
		};

		packMap.set(row.id, parsed);

		feedScope(allAcc, parsed, recentCutoff);

		// Отбор в «Зал рекордов»: строго obscene = 0
		const safeForRecords = row.obscene === 0;

		if (!safeForRecords) {
			continue;
		}

		const twins = Math.max(1, row.stats_twins || 1);
		const started = row.started_games || 0;
		const completed = Math.min(started, row.completed_games || 0);
		const shown = row.shown || 0;
		const q = row.question_count || 0;

		if (isVk && twins === 1 && started > 0) {
			recPools.mostPlayed.push({ row, score: started });
		}

		if (twins === 1 && started >= 300 && q >= 50) {
			recPools.mostCompleted.push({ row, score: completed / started * 100, started });
		}

		if (twins === 1 && started >= 200 && shown >= 1000
			&& Number.isFinite(row.take_percent) && Number.isFinite(row.right_percent)) {
			if (row.take_percent >= 55) {
				recPools.mostDeceptive.push({ row, score: row.take_percent - row.right_percent });
			}

			recPools.hardest.push({ row, score: row.take_percent });
			recPools.easiest.push({ row, score: row.take_percent * row.right_percent });
		}

		if (hasBreakdown && playSec !== null && q >= 50 && started >= 50 && twins === 1) {
			recPools.longestPlay.push({ row, score: playSec });
			recPools.shortestPlay.push({ row, score: playSec });
		}

		if (q > 0) {
			recPools.mostQuestions.push({ row, score: q });
		}

		if (steamInfo && steamInfo.subscriptions > 0) {
			recPools.topSteam.push({ row, score: steamInfo.subscriptions, views: steamInfo.views });
		}

		// Точка для карты сложности (Scatter Plot): безопасные паки с надёжной статистикой
		if (twins === 1 && started >= 100 && shown >= 1000
			&& Number.isFinite(row.take_percent) && Number.isFinite(row.right_percent)) {
			scatterCandidates.push(parsed);
		}
	}

	const all = finalizeScope(allAcc, authorRowAll, now);
	all.summary.vkPacks = vkPacks;
	all.summary.steamOnlyPacks = steamOnlyCount;

	// Глубокая аналитика (этап 2): раунды/темы, кодеки, Парето/серии, цитируемость, сообщество
	const deepRounds = computeRoundCurveAndThemeRecords(db, packMap);
	const deepFormats = computeFormats(db);
	const deepAuthors = computeAuthorsAndSeries(db, packMap);
	const topThemes = readOrComputeTopThemes(db, packMap);
	const topQuestions = computeTopQuestions(db);
	const mostCited = computeCitedRecords(rows, packMap, recordCard);
	const enriched = enrichCommunity(community, packMap, recordCard);

	all.roundCurve = deepRounds.roundCurve;
	all.formats = deepFormats;
	all.authors = deepAuthors.authors;
	all.series = deepAuthors.series;

	const scatterPoints = scatterCandidates
		.sort((a, b) => (b.started_games || 0) - (a.started_games || 0))
		.slice(0, 280)
		.map(p => {
			const name = p.name ?? p.file_name ?? `#${p.id}`;
			const author = authorDisplay.get(p.id)
				?? splitAuthors(authorsOrVk(jsonOrDefault(p.authors, []), p.vk_author))[0]
				?? '';
			const started = p.started_games || 0;
			const comp = started > 0
				? round1(Math.min(started, p.completed_games || 0) / started * 100)
				: null;

			return {
				id: p.id,
				s: packSlug(name),
				n: name,
				t: p.primary_topic ?? 'unknown',
				a: author,
				tk: round1(p.take_percent),
				rt: round1(p.right_percent),
				g: started,
				c: comp,
				v: p.isVk ? 1 : 0,
			};
		});

	const topN = (list, cmp, mapFn, limit = 5) => list
		.sort(cmp)
		.slice(0, limit)
		.map(mapFn);

	const records = {
		mostPlayed: topN(
			recPools.mostPlayed,
			(a, b) => b.score - a.score,
			item => recordCard(item.row, item.score, {
				comp: item.row.started_games > 0
					? round1(Math.min(item.row.started_games, item.row.completed_games || 0) / item.row.started_games * 100)
					: null,
			}),
		),
		mostCompleted: topN(
			recPools.mostCompleted,
			(a, b) => b.score - a.score || b.started - a.started,
			item => recordCard(item.row, round1(item.score), { games: item.started }),
		),
		mostDeceptive: topN(
			recPools.mostDeceptive,
			(a, b) => b.score - a.score,
			item => recordCard(item.row, round1(item.score), {
				take: round1(item.row.take_percent),
				right: round1(item.row.right_percent),
			}),
		),
		hardest: topN(
			recPools.hardest,
			(a, b) => a.score - b.score || (b.row.started_games - a.row.started_games),
			item => recordCard(item.row, round1(item.score), {
				right: round1(item.row.right_percent),
				games: item.row.started_games,
			}),
		),
		easiest: topN(
			recPools.easiest,
			(a, b) => b.score - a.score,
			item => recordCard(item.row, round1(item.row.take_percent), {
				right: round1(item.row.right_percent),
				games: item.row.started_games,
			}),
		),
		longestPlay: topN(
			recPools.longestPlay,
			(a, b) => b.score - a.score,
			item => recordCard(item.row, Math.round(item.score), { q: item.row.question_count }),
		),
		mostQuestions: topN(
			recPools.mostQuestions,
			(a, b) => b.score - a.score,
			item => recordCard(item.row, item.score, { rounds: item.row.round_count }),
		),
		shortestPlay: topN(
			recPools.shortestPlay,
			(a, b) => a.score - b.score || b.row.question_count - a.row.question_count,
			item => recordCard(item.row, Math.round(item.score), { q: item.row.question_count }),
		),
		topSteam: topN(
			recPools.topSteam,
			(a, b) => b.score - a.score,
			item => recordCard(item.row, item.score, { views: item.views }),
		),
		topStreamed: enriched.topStreamed,
		mostCited,
		veterans: deepAuthors.veterans,
		hardestThemes: deepRounds.hardestThemes,
		easiestThemes: deepRounds.easiestThemes,
	};

	const vkAvgQ = vkQCount > 0 ? Math.round(vkQSum / vkQCount) : 0;
	const vkAvgMb = vkMbCount > 0 ? round1(vkMbSum / vkMbCount) : 0;

	return {
		generatedAt: now,
		// Минимальная заглушка scopes.vk.summary.packs для обратной совместимости
		scopes: { vk: { summary: { packs: vkPacks } }, all },
		scatter: { points: scatterPoints },
		steam: {
			vkOnly: vkOnlyCount,
			both: bothCount,
			steamOnly: steamOnlyCount,
			subscriptions: steamSubscriptions,
			views: steamViews,
			vkDailyRate: round1(vkRecent90 / 90),
			steamDailyRate: round1(steamRecent90 / 90),
			vkAvgQ,
			steamAvgQ: steamQCount > 0 ? Math.round(steamQSum / steamQCount) : 0,
			vkAvgMb,
			steamAvgMb: steamMbCount > 0 ? round1(steamMbSum / steamMbCount) : 0,
		},
		community: enriched.community,
		records,
		topThemes,
		topQuestions,
	};
}
