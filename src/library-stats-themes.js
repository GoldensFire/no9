// Агрегация «Самых частых тем» для страницы «Статистика библиотеки» (/stats).
//
// Работает только в Node поверх SQLite: зовётся из src/library-stats.js и
// недостижим из Worker. Использует общий словарь алиасов из src/theme-search.js,
// чтобы клики по темам на /stats и фильтр `/?theme=…` работали по одним правилам.
//
// Закрытые ловушки (library-stats-expansion-report-2026-12-23.md §3.3):
//   1. Одноавторный серийный спам («29 минут 15 секунд» × 572 у 1 автора) —
//      ранжирование строго по уникальным авторам (ведущий canon_key пака).
//   2. Системные заглушки SIQuester («Тема 5/6/7», «1/2/3», «Разное», «Рандом»).
//   3. Раздвоение ед./мн. ч. в Финале и бесспорные синонимы (canonicalThemeKey).
//   4. Нецензурные и рискованные для РСЯ темы (isObsceneName + стоп-лист витрины
//      + исключение тем, живущих преимущественно внутри p.obscene = 1 паков).

import { jsonOrDefault } from './keys.js';
import { isObsceneName } from './obscene.js';
import { canonicalThemeKey, normalizeThemeName } from './theme-search.js';

const round1 = value => Math.round(value * 10) / 10;

/** Заглушки SIQuester и слишком общие технические названия тем. */
const PLACEHOLDER_THEME_RE = /^(?:(?:тема|theme|раунд|round|финал|final|бонус|bonus|вопрос|вопросы|категория|тур|часть|блок|пакет|пак|тест|test)\s*\d*|\d+|[^\p{L}\p{N}]+|[\p{L}]|разное|прочее|рандом|random|всякое|обо\s+всем|обо\s+всём|общие\s+вопросы|общие\s+знания|без\s+названия|своя\s+игра|свояк|вопросы\s+sigame|финальный\s+раунд|кот\s+в\s+мешке|аукцион|вопрос\s+с\s+аукционом|секрет|секретная\s+тема|супер\s+игра|суперигра)$/iu;

/** Мягкий стоп-лист витрины /stats (политика РСЯ). */
const SHOWCASE_STOP_RE = /(?:трап\s+или\s+тян|тян\s+или\s+трап|трап\s+или\s+девушка|порно|onlyfans|онлифанс|хентай|эротик|18\s*\+|nsfw|bdsm|бдсм|фетиш|вебкам|webcam)/iu;

/** Срезы по типам паков + отдельный срез «Финал». */
const TOPIC_SLICES = ['mixed', 'games', 'anime', 'movies', 'music', 'sport'];

const RECENT_START = Date.UTC(2025, 0, 1);
const OLD_START = Date.UTC(2017, 0, 1);
const OLD_END = Date.UTC(2022, 0, 1);

/** Очистить видимое название темы для красивого показа (убрать крайние декоративные символы). */
function cleanDisplayTheme(raw) {
	return String(raw ?? '')
		.replace(/\s+/g, ' ')
		.replace(/^[\s•·—–\-:|#*•🔥🎵🎬🎮⚽📚🎨❓❗👉➡️📌⭐✨💀😈🃏🎰]+/u, '')
		.replace(/[\s•·—–\-:|#*]+$/u, '')
		.trim();
}

function dominantMediaOfPack(pack) {
	const cs = pack?.contentStat;

	if (!cs || typeof cs !== 'object') {
		return 'text';
	}

	let bestKind = 'text';
	let bestVal = 0;

	for (const kind of ['image', 'audio', 'video', 'text']) {
		const val = Number(cs[kind]) || 0;

		if (val > bestVal) {
			bestVal = val;
			bestKind = kind;
		}
	}

	return bestKind;
}

function createThemeEntry(key, firstAuthor, firstPackId, firstDisplay) {
	return {
		key,
		firstAuthor,
		firstPackId,
		firstDisplay,
		authors: null,         // Set<string> — создаётся только при 2-м появлении
		packs: null,           // Set<number>
		occ: 0,
		obsceneOcc: 0,
		finalOcc: 0,
		finalAuthors: null,
		finalPacks: null,
		recentAuthors: null,
		oldAuthors: null,
		displayCounts: null,   // Map<string, number>
		normCounts: null,      // Map<string, { count, bestDisplay, bestCount }>
		media: { image: 0, audio: 0, video: 0, text: 0 },
		shown: 0,
		answered: 0,
		correct: 0,
		wrong: 0,
		byTopic: null,         // Map<topicKey, { authors: Set, packs: Set, occ: number }>
	};
}

function addSet(entry, field, value) {
	let set = entry[field];
	if (!set) {
		set = new Set();
		entry[field] = set;
	}
	set.add(value);
}

function pickDisplay(entry) {
	if (!entry.displayCounts) {
		return { name: entry.firstDisplay || entry.key, aliases: [] };
	}

	let bestName = entry.firstDisplay || entry.key;
	let bestCount = -1;

	for (const [name, count] of entry.displayCounts) {
		if (count > bestCount || (count === bestCount && name.length < bestName.length)) {
			bestName = name;
			bestCount = count;
		}
	}

	const mainNorm = normalizeThemeName(bestName);
	const aliases = entry.normCounts
		? [...entry.normCounts.entries()]
			.filter(([norm]) => norm !== mainNorm)
			.sort((a, b) => b[1].count - a[1].count)
			.slice(0, 3)
			.map(([, info]) => info.bestDisplay)
		: [];

	return { name: bestName, aliases };
}

function pickMedia(media) {
	let best = 'text';
	let max = -1;

	for (const kind of ['image', 'audio', 'video', 'text']) {
		if ((media[kind] ?? 0) > max) {
			max = media[kind] ?? 0;
			best = kind;
		}
	}

	return best;
}

function formatEntry(entry, { authorsCount = null, packsCount = null, occCount = null, extra = null, compact = false } = {}) {
	const { name, aliases } = pickDisplay(entry);
	const tries = entry.correct + entry.wrong;
	const take = entry.shown >= 1000 ? round1(Math.min(100, (entry.answered / entry.shown) * 100)) : null;
	const right = entry.shown >= 1000 && tries >= 50 ? round1(Math.min(100, (entry.correct / tries) * 100)) : null;

	return {
		key: entry.key,
		name,
		authors: authorsCount ?? (entry.authors ? entry.authors.size : 1),
		packs: packsCount ?? (entry.packs ? entry.packs.size : 1),
		occ: occCount ?? entry.occ,
		media: pickMedia(entry.media),
		...(take !== null ? { take } : {}),
		...(right !== null ? { right } : {}),
		...(!compact && aliases.length > 0 ? { aliases } : {}),
		...(extra ?? {}),
	};
}

/**
 * Посчитать «Самые частые темы» (общий топ, срезы по типам паков и Финалу,
 * тренды 2025–2026 vs 2017–2021, самые сложные и ловушки среди массовых тем).
 */
export function computeTopThemes(db, packMap) {
	// Ведущий canon_key на пак — 1 голос на автора (защита от одноавторного спама)
	const primaryAuthorByPack = new Map();

	for (const row of db.prepare(`
		SELECT a.package_id, a.canon_key
		FROM pack_authors a
		JOIN packages p ON p.id = a.package_id
		WHERE p.status = 'ok' AND a.canon_key IS NOT NULL AND a.canon_key <> ''
	`).all()) {
		if (!primaryAuthorByPack.has(row.package_id)) {
			primaryAuthorByPack.set(row.package_id, row.canon_key);
		}
	}

	const stmt = db.prepare(`
		SELECT p.id, p.rounds, s.themes AS st_themes
		FROM packages p
		LEFT JOIN stats s ON s.package_id = p.id AND p.stats_twins = 1
		WHERE p.status = 'ok' AND p.rounds IS NOT NULL
	`);

	const map = new Map();
	const recentAllAuthors = new Set();
	const oldAllAuthors = new Set();
	// Кэш по сырой строке: для повторяющихся названий не гоняем regex повторно
	const rawCache = new Map();
	let totalThemes = 0;

	for (const row of stmt.iterate()) {
		const pack = packMap.get(row.id);

		if (!pack) {
			continue;
		}

		const rounds = jsonOrDefault(row.rounds, null);

		if (!Array.isArray(rounds) || rounds.length === 0) {
			continue;
		}

		const stThemes = row.st_themes ? jsonOrDefault(row.st_themes, null) : null;
		const validStats = Array.isArray(stThemes) && stThemes.length === rounds.length;

		const authorKey = primaryAuthorByPack.get(row.id) ?? `pack:${row.id}`;
		const topic = pack.primary_topic ?? '';
		const trackTopic = TOPIC_SLICES.includes(topic);
		const isObscenePack = pack.obscene === 1;
		const mediaKind = dominantMediaOfPack(pack);
		const ts = Number(pack.vk_ts) || 0;
		const isRecent = ts >= RECENT_START;
		const isOld = ts >= OLD_START && ts < OLD_END;

		if (isRecent) recentAllAuthors.add(authorKey);
		if (isOld) oldAllAuthors.add(authorKey);

		for (let ri = 0; ri < rounds.length; ri++) {
			const rd = rounds[ri];

			if (!rd || !Array.isArray(rd.themes)) {
				continue;
			}

			const isFinal = rd.type === 'final';
			const rdStats = validStats && Array.isArray(stThemes[ri]) ? stThemes[ri] : null;

			for (let ti = 0; ti < rd.themes.length; ti++) {
				const rawName = typeof rd.themes[ti] === 'string' ? rd.themes[ti] : rd.themes[ti]?.name;

				if (!rawName || rawName.length < 2) {
					continue;
				}

				let resolved = rawCache.get(rawName);
				if (resolved === undefined) {
					const display = cleanDisplayTheme(rawName);
					if (!display || display.length < 2 || display.length > 64) {
						resolved = null;
					} else {
						const norm = normalizeThemeName(display);
						if (!norm || norm.length < 2 || PLACEHOLDER_THEME_RE.test(norm) || PLACEHOLDER_THEME_RE.test(display)) {
							resolved = null;
						} else {
							const key = canonicalThemeKey(display);
							resolved = !key || PLACEHOLDER_THEME_RE.test(key) ? null : { display, norm, key };
						}
					}
					rawCache.set(rawName, resolved);
				}

				if (resolved === null) {
					continue;
				}

				totalThemes++;

				const { display, norm, key } = resolved;

				let entry = map.get(key);

				if (!entry) {
					entry = createThemeEntry(key, authorKey, row.id, display);
					map.set(key, entry);
				} else if (entry.occ === 1) {
					// Ленивое выделение Set/Map только для тем, встретившихся >= 2 раз
					entry.authors = new Set([entry.firstAuthor]);
					entry.packs = new Set([entry.firstPackId]);
					entry.displayCounts = new Map([[entry.firstDisplay, 1]]);
					const fn = normalizeThemeName(entry.firstDisplay);
					entry.normCounts = new Map([[fn, { count: 1, bestDisplay: entry.firstDisplay, bestCount: 1 }]]);
				}

				entry.occ++;
				if (isObscenePack) entry.obsceneOcc++;
				if (entry.authors) {
					entry.authors.add(authorKey);
					entry.packs.add(row.id);

					const dc = (entry.displayCounts.get(display) ?? 0) + 1;
					entry.displayCounts.set(display, dc);

					let nInfo = entry.normCounts.get(norm);
					if (!nInfo) {
						nInfo = { count: 0, bestDisplay: display, bestCount: 0 };
						entry.normCounts.set(norm, nInfo);
					}
					nInfo.count++;
					if (dc > nInfo.bestCount) {
						nInfo.bestCount = dc;
						nInfo.bestDisplay = display;
					}
				}
				entry.media[mediaKind]++;

				if (isFinal) {
					entry.finalOcc++;
					addSet(entry, 'finalAuthors', authorKey);
					addSet(entry, 'finalPacks', row.id);
				}

				if (isRecent) addSet(entry, 'recentAuthors', authorKey);
				if (isOld) addSet(entry, 'oldAuthors', authorKey);

				if (trackTopic) {
					if (!entry.byTopic) entry.byTopic = new Map();
					let tBucket = entry.byTopic.get(topic);
					if (!tBucket) {
						tBucket = { authors: new Set(), packs: new Set(), occ: 0 };
						entry.byTopic.set(topic, tBucket);
					}
					tBucket.authors.add(authorKey);
					tBucket.packs.add(row.id);
					tBucket.occ++;
				}

				// Статистика ответов (без Финала, где механика ставок иная)
				if (!isFinal && rdStats && Array.isArray(rdStats[ti]) && rdStats[ti].length >= 4) {
					const [sh, an, co, wr] = rdStats[ti];
					if (sh > 0) {
						entry.shown += sh;
						entry.answered += Math.max(0, an || 0);
						entry.correct += Math.max(0, co || 0);
						entry.wrong += Math.max(0, wr || 0);
					}
				}
			}
		}
	}

	// Отсеиваем редкие (< 5 авторов), нецензурные, стоп-лист РСЯ и живущие в obscene-паках
	const safeEntries = [];

	for (const e of map.values()) {
		if (!e.authors || e.authors.size < 5 || e.occ <= 0 || e.obsceneOcc * 2 > e.occ) {
			continue;
		}
		if (isObsceneName(e.key) || SHOWCASE_STOP_RE.test(e.key)) {
			continue;
		}
		safeEntries.push(e);
	}

	// 1. Общий топ-40 (первые 20 на витрине, все 40 доступны мгновенному поиску)
	const all = safeEntries
		.filter(e => e.authors.size >= 15)
		.sort((a, b) => b.authors.size - a.authors.size || b.packs.size - a.packs.size)
		.slice(0, 40)
		.map(e => formatEntry(e));

	// 2. Срезы по типам паков (Топ-15)
	const byTopic = {};

	for (const topic of TOPIC_SLICES) {
		const list = [];

		for (const e of safeEntries) {
			const bucket = e.byTopic?.get(topic);

			if (!bucket || bucket.authors.size < 5) {
				continue;
			}

			list.push({ e, authors: bucket.authors.size, packs: bucket.packs.size, occ: bucket.occ });
		}

		list.sort((a, b) => b.authors - a.authors || b.packs - a.packs);
		byTopic[topic] = list.slice(0, 15).map(item => formatEntry(item.e, {
			authorsCount: item.authors,
			packsCount: item.packs,
			occCount: item.occ,
			compact: true,
		}));
	}

	// Срез «Финал»
	byTopic.final = safeEntries
		.filter(e => (e.finalAuthors?.size ?? 0) >= 10)
		.sort((a, b) => b.finalAuthors.size - a.finalAuthors.size || b.finalPacks.size - a.finalPacks.size)
		.slice(0, 15)
		.map(e => formatEntry(e, {
			authorsCount: e.finalAuthors.size,
			packsCount: e.finalPacks.size,
			occCount: e.finalOcc,
			compact: true,
		}));

	// 3. В тренде (рост доли авторов 2025–2026 vs 2017–2021)
	const recentDenom = Math.max(1, recentAllAuthors.size);
	const oldDenom = Math.max(1, oldAllAuthors.size);

	const trending = safeEntries
		.filter(e => (e.recentAuthors?.size ?? 0) >= 20)
		.map(e => {
			const recentCount = e.recentAuthors.size;
			const oldCount = e.oldAuthors?.size ?? 0;
			const recentShare = recentCount / recentDenom;
			const oldShare = (oldCount + 0.5) / oldDenom;
			const ratio = recentShare / oldShare;
			return { e, recentCount, oldCount, ratio };
		})
		.filter(item => item.ratio >= 2.0)
		.sort((a, b) => b.ratio - a.ratio || b.recentCount - a.recentCount)
		.slice(0, 15)
		.map(item => formatEntry(item.e, {
			extra: {
				growth: round1(item.ratio),
				recentAuthors: item.recentCount,
				oldAuthors: item.oldCount,
			},
		}));

	// 4. Самые сложные и ловушки среди массовых тем (>= 50 авторов, >= 10 000 показов)
	const massRated = safeEntries
		.filter(e => e.authors.size >= 50 && e.shown >= 10000 && (e.correct + e.wrong) >= 500)
		.map(e => {
			const take = Math.min(100, (e.answered / e.shown) * 100);
			const right = Math.min(100, (e.correct / (e.correct + e.wrong)) * 100);
			return { e, take, right, gap: take - right };
		});

	const hardest = massRated
		.slice()
		.sort((a, b) => a.take - b.take || a.right - b.right)
		.slice(0, 12)
		.map(item => formatEntry(item.e));

	const traps = massRated
		.filter(item => item.gap >= 15)
		.sort((a, b) => b.gap - a.gap || b.e.authors.size - a.e.authors.size)
		.slice(0, 12)
		.map(item => formatEntry(item.e, {
			extra: { gap: round1(item.gap) },
		}));

	return {
		totalThemes,
		uniqueThemes: map.size,
		all,
		byTopic,
		trending,
		hardest,
		traps,
	};
}

/**
 * Прочитать предрасчитанный кеш topThemes из app_settings (< 1 мс),
 * чтобы /stats.json на VPS не парсил 105 МБ JSON packages.rounds в рантайме.
 * Если кеша нет (первый запуск / локальная база) — считает на лету.
 */
export function readOrComputeTopThemes(db, packMap, maxAgeMs = 48 * 3600 * 1000) {
	try {
		const row = db.prepare(`SELECT value FROM app_settings WHERE key = 'library_top_themes'`).get();
		const cached = jsonOrDefault(row?.value, null);

		if (cached?.data && Number.isFinite(cached.updatedAt) && (Date.now() - cached.updatedAt) < maxAgeMs) {
			return cached.data;
		}
	} catch {
		// app_settings может отсутствовать в старых копиях
	}

	return computeTopThemes(db, packMap);
}

/** Сохранить свежий расчёт topThemes в app_settings (зовётся из фонового шага commonq). */
export function saveTopThemesCache(db, data) {
	db.prepare(`
		INSERT INTO app_settings (key, value) VALUES ('library_top_themes', ?)
		ON CONFLICT (key) DO UPDATE SET value = excluded.value
	`).run(JSON.stringify({ updatedAt: Date.now(), data }));
}
