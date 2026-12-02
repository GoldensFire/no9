// Корзины длительности партии и возраста целевой аудитории — общие для
// статистики библиотеки (/stats) и фильтров библиотеки (Node и Cloudflare Worker).
//
// Node-специфичного здесь нет и быть не может: файл достижим из cf/src/index.js
// (см. AGENTS.md).

/** Потолок чистой длительности контента (секунды): всё выше — артефакт старых XML. */
export const MAX_CONTENT_SEC = 12 * 3600;

/**
 * Корзины расчётного игрового времени партии (минуты) — те же границы
 * и подписи, что на странице /stats (см. src/library-stats.js и web/stats.js).
 */
export const DURATION_BUCKETS = [
	{ key: 'under30', statsKey: '<30', name: '< 30 мин', min: 0, max: 30 },
	{ key: '30-60', statsKey: '30-60', name: '30–60 мин', min: 30, max: 60 },
	{ key: '60-90', statsKey: '60-90', name: '60–90 мин', min: 60, max: 90 },
	{ key: '90-120', statsKey: '90-120', name: '90–120 мин', min: 90, max: 120 },
	{ key: '120-180', statsKey: '120-180', name: '2–3 часа', min: 120, max: 180 },
	{ key: '180plus', statsKey: '180+', name: '3+ часа', min: 180, max: Infinity },
];

/**
 * Возрастные группы целевой аудитории (середина диапазона audience_from..audience_to) —
 * те же границы и подписи, что на /stats.
 */
export const AGE_BUCKETS = [
	{ key: 'under16', statsKey: '<16', name: 'до 16 лет', min: 0, max: 16 },
	{ key: '16-19', statsKey: '16-19', name: '16–19 лет', min: 16, max: 20 },
	{ key: '20-24', statsKey: '20-24', name: '20–24 года', min: 20, max: 25 },
	{ key: '25-29', statsKey: '25-29', name: '25–29 лет', min: 25, max: 30 },
	{ key: '30plus', statsKey: '30+', name: '30+ лет', min: 30, max: Infinity },
];

const DURATION_BY_KEY = new Map();
for (const bucket of DURATION_BUCKETS) {
	DURATION_BY_KEY.set(bucket.key, bucket);
	DURATION_BY_KEY.set(bucket.statsKey, bucket);
}

const AGE_BY_KEY = new Map();
for (const bucket of AGE_BUCKETS) {
	AGE_BY_KEY.set(bucket.key, bucket);
	AGE_BY_KEY.set(bucket.statsKey, bucket);
}

/** Разобрать список ключей длительности из параметра URL (?duration=30-60,60-90). */
export function parseDurationKeys(raw) {
	const out = [];
	const seen = new Set();

	for (const token of String(raw ?? '').split(',')) {
		const bucket = DURATION_BY_KEY.get(token.trim());

		if (bucket && !seen.has(bucket.key)) {
			seen.add(bucket.key);
			out.push(bucket.key);
		}
	}

	return out;
}

/** Разобрать список ключей возраста из параметра URL (?age=16-19,20-24). */
export function parseAgeKeys(raw) {
	const out = [];
	const seen = new Set();

	for (const token of String(raw ?? '').split(',')) {
		const bucket = AGE_BY_KEY.get(token.trim());

		if (bucket && !seen.has(bucket.key)) {
			seen.add(bucket.key);
			out.push(bucket.key);
		}
	}

	return out;
}

/**
 * SQL-выражение расчётного времени партии в минутах при стандартных настройках
 * SIOnline — зеркало estimatePlayDuration из src/pack-duration.js (99.9%+ точных
 * попаданий в корзину по всей базе).
 *
 * Требует подшитых таблиц `pack_duration pd` и `stats s`.
 */
const Q_SQL = `COALESCE(CAST(json_extract(pd.breakdown, '$.regularQ') AS REAL), COALESCE(p.question_count, 0))`;
const THINK_Q_SQL = `COALESCE(CAST(json_extract(pd.breakdown, '$.thinkQ') AS REAL), ${Q_SQL})`;
const CUSTOM_THINK_SQL = `COALESCE(CAST(json_extract(pd.breakdown, '$.customThinkSec') AS REAL), 0)`;
const FINAL_THEMES_SQL = `COALESCE(CAST(json_extract(pd.breakdown, '$.finalThemes') AS REAL), 0)`;
const FINAL_Q_SQL = `COALESCE(CAST(json_extract(pd.breakdown, '$.finalQ') AS REAL), 0)`;
const TH_SQL = `COALESCE(p.theme_count, 0)`;
const RD_SQL = `COALESCE(p.round_count, 0)`;
const PTAKE_SQL = `(CASE WHEN s.found = 1 AND (s.shown IS NULL OR s.shown >= 30) AND s.take_percent IS NOT NULL THEN MIN(0.98, MAX(0.05, s.take_percent / 100.0)) ELSE 0.59 END)`;
const PRIGHT_SQL = `(CASE WHEN s.found = 1 AND (s.shown IS NULL OR s.shown >= 30) AND s.right_percent IS NOT NULL THEN MIN(0.98, MAX(0.05, s.right_percent / 100.0)) ELSE 0.59 END)`;

const INTROS_SQL = `(CASE WHEN ${TH_SQL} > 0 THEN MAX(3, ${TH_SQL}) + 1 ELSE 0 END + 1.9 * ${TH_SQL} + 4.0 * ${RD_SQL})`;
const SELECTION_SQL = `(3.5 * ${Q_SQL})`;
const THINKING_SQL = `(${THINK_Q_SQL} * ((1.0 - ${PTAKE_SQL}) * 5.0 + ${PTAKE_SQL} * 2.8) + ${CUSTOM_THINK_SQL} * ((1.0 - ${PTAKE_SQL}) + ${PTAKE_SQL} * 0.5))`;
const ANSWERING_SQL = `(${Q_SQL} * ${PTAKE_SQL} * (6.5 + (1.0 - ${PRIGHT_SQL}) * 3.0))`;
const TRANSITIONS_SQL = `(1.5 * ${Q_SQL})`;
const SPECIALS_SQL = `(CASE WHEN p.special_stat IS NOT NULL AND p.special_stat <> '' THEN `
	+ `COALESCE(CAST(json_extract(p.special_stat, '$.cat') AS REAL), 0) * 12.0 + `
	+ `COALESCE(CAST(json_extract(p.special_stat, '$.auction') AS REAL), 0) * 22.0 + `
	+ `COALESCE(CAST(json_extract(p.special_stat, '$.forAll') AS REAL), 0) * 30.0 + `
	+ `COALESCE(CAST(json_extract(p.special_stat, '$.noRisk') AS REAL), 0) * 5.0 + `
	+ `COALESCE(CAST(json_extract(p.special_stat, '$.other') AS REAL), 0) * 10.0 `
	+ `ELSE 0 END)`;
const FINAL_OVERHEAD_SQL = `(CASE WHEN ${FINAL_THEMES_SQL} > 0 OR ${FINAL_Q_SQL} > 0 THEN MAX(0, ${FINAL_THEMES_SQL} - 1) * 5.0 + 62.0 ELSE 0 END)`;

export const PLAY_DURATION_MIN_SQL = `((pd.duration + ${INTROS_SQL} + ${SELECTION_SQL} + ${THINKING_SQL} + ${ANSWERING_SQL} + ${TRANSITIONS_SQL} + ${SPECIALS_SQL} + ${FINAL_OVERHEAD_SQL}) / 60.0)`;

/** Разложение уже посчитанного числа минут по корзинам (без повтора формулы). */
export const durationBucketCase = minsExpr => `(CASE `
	+ `WHEN ${minsExpr} < 30 THEN 'under30' `
	+ `WHEN ${minsExpr} < 60 THEN '30-60' `
	+ `WHEN ${minsExpr} < 90 THEN '60-90' `
	+ `WHEN ${minsExpr} < 120 THEN '90-120' `
	+ `WHEN ${minsExpr} < 180 THEN '120-180' `
	+ `ELSE '180plus' END)`;

/** Ключ корзины длительности в SQL (или NULL, если длительность не измерена / выброс). */
export const DURATION_BUCKET_SQL = `(CASE `
	+ `WHEN pd.bucket IS NOT NULL THEN NULLIF(pd.bucket, '') `
	+ `WHEN pd.duration IS NULL OR pd.duration <= 0 OR pd.duration > ${MAX_CONTENT_SEC} THEN NULL `
	+ `WHEN ${PLAY_DURATION_MIN_SQL} < 30 THEN 'under30' `
	+ `WHEN ${PLAY_DURATION_MIN_SQL} < 60 THEN '30-60' `
	+ `WHEN ${PLAY_DURATION_MIN_SQL} < 90 THEN '60-90' `
	+ `WHEN ${PLAY_DURATION_MIN_SQL} < 120 THEN '90-120' `
	+ `WHEN ${PLAY_DURATION_MIN_SQL} < 180 THEN '120-180' `
	+ `ELSE '180plus' END)`;

/**
 * Запрос подсчёта корзин длительности. Когда заполнено предвычисленное поле
 * pack_duration.bucket, PLAY_DURATION_MIN_SQL не вычисляется вообще (0 json_extract);
 * для редких незаполненных строк формула считается ровно один раз в подзапросе.
 */
export function durationFacetSql(fromClause, whereClause) {
	return `SELECT CASE
			WHEN bucket IS NOT NULL THEN NULLIF(bucket, '')
			WHEN duration IS NULL OR duration <= 0 OR duration > ${MAX_CONTENT_SEC} THEN NULL
			ELSE ${durationBucketCase('mins')}
		END AS b, COUNT(*) AS c
		FROM (
			SELECT pd.bucket AS bucket, pd.duration AS duration,
				CASE WHEN pd.bucket IS NULL AND pd.duration > 0 AND pd.duration <= ${MAX_CONTENT_SEC}
					THEN ${PLAY_DURATION_MIN_SQL} END AS mins
			${fromClause}
			WHERE ${whereClause}
		)
		GROUP BY b`;
}

/** Середина возрастного диапазона целевой аудитории — как в src/library-stats.js. */
export const AGE_MID_SQL = `((p.audience_from + p.audience_to) / 2.0)`;

/** Ключ возрастной корзины в SQL (или NULL, если аудитория не размечена). */
export const AGE_BUCKET_SQL = `(CASE `
	+ `WHEN p.audience_from IS NULL OR p.audience_to IS NULL THEN NULL `
	+ `WHEN ${AGE_MID_SQL} < 16 THEN 'under16' `
	+ `WHEN ${AGE_MID_SQL} < 20 THEN '16-19' `
	+ `WHEN ${AGE_MID_SQL} < 25 THEN '20-24' `
	+ `WHEN ${AGE_MID_SQL} < 30 THEN '25-29' `
	+ `ELSE '30plus' END)`;

/** Условие WHERE для отбора по выбранным корзинам длительности. */
export function durationWhereSql(keys) {
	const quoted = [];
	const parts = [];

	for (const key of keys) {
		const b = DURATION_BY_KEY.get(key);

		if (!b) {
			continue;
		}

		quoted.push(`'${b.key}'`);

		if (b.max === Infinity) {
			parts.push(`${PLAY_DURATION_MIN_SQL} >= ${b.min}`);
		} else if (b.min === 0) {
			parts.push(`${PLAY_DURATION_MIN_SQL} < ${b.max}`);
		} else {
			parts.push(`(${PLAY_DURATION_MIN_SQL} >= ${b.min} AND ${PLAY_DURATION_MIN_SQL} < ${b.max})`);
		}
	}

	if (parts.length === 0) {
		return null;
	}

	return `(pd.bucket IN (${quoted.join(',')}) OR (pd.bucket IS NULL AND pd.duration IS NOT NULL AND pd.duration > 0 AND pd.duration <= ${MAX_CONTENT_SEC} AND (${parts.join(' OR ')})))`;
}

/** Условие WHERE для отбора по выбранным возрастным группам. */
export function ageWhereSql(keys) {
	const parts = [];

	for (const key of keys) {
		const b = AGE_BY_KEY.get(key);

		if (!b) {
			continue;
		}

		if (b.max === Infinity) {
			parts.push(`${AGE_MID_SQL} >= ${b.min}`);
		} else if (b.min === 0) {
			parts.push(`${AGE_MID_SQL} < ${b.max}`);
		} else {
			parts.push(`(${AGE_MID_SQL} >= ${b.min} AND ${AGE_MID_SQL} < ${b.max})`);
		}
	}

	if (parts.length === 0) {
		return null;
	}

	return `(p.audience_from IS NOT NULL AND p.audience_to IS NOT NULL AND (${parts.join(' OR ')}))`;
}
