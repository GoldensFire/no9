// Глубокая аналитика для второго этапа страницы «Библиотека в цифрах» (/stats):
//   - ход партии по раундам (Р1 → Р2 → Р3 → Р4 → Финал) и темы-рекордсмены;
//   - технические форматы и кодеки медиа (pack_formats);
//   - пирамида авторов (Парето), соавторство и крупнейшие серии паков (seriesKey);
//   - номинация «Разошлись на цитаты» (доноры из plagiarism_sources);
//   - обогащение D1-снимка стримов и сообщества карточками паков.
//
// Только для Node (SQLite): зовётся из src/library-stats.js и недостижим из Worker.

import { jsonOrDefault, AUTHOR_NAME_SQL } from './keys.js';
import { isObsceneName } from './obscene.js';
import { seriesKey, isRealSeries, seriesTitle } from './series.js';
import { authorSlug, packSlug } from './slug.js';

const round1 = value => Math.round(value * 10) / 10;

/** Отсеиваем совсем безликие названия тем в номинациях «самая сложная/лёгкая тема». */
const GENERIC_THEME_RE = /^(?:тема|theme|раунд|round|финал|final|бонус|bonus|вопросы|прочее|разное|тест|test|\?+|\.+|—+|-+|\d+)$/iu;

const AUTHOR_BUCKETS = [
	{ key: '1', min: 1, max: 2 },
	{ key: '2-4', min: 2, max: 5 },
	{ key: '5-9', min: 5, max: 10 },
	{ key: '10-24', min: 10, max: 25 },
	{ key: '25+', min: 25, max: Infinity },
];

const ROUND_KEYS = ['r1', 'r2', 'r3', 'r4', 'final'];

function hasTable(db, name) {
	return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name));
}

function createRoundCurveAcc() {
	return new Map(ROUND_KEYS.map(key => [key, {
		key,
		packs: 0,
		shown: 0,
		answered: 0,
		correct: 0,
		wrong: 0,
		retentionSum: 0,
		retentionCount: 0,
	}]));
}

function finalizeRoundCurve(acc) {
	return ROUND_KEYS
		.map(key => {
			const item = acc.get(key);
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
		.filter(item => item.packs >= 10);
}

/**
 * Проход по stats.themes и packages.rounds:
 *   1) «Ход партии по раундам» (Р1 → Р2 → Р3 → Р4 → Финал) для обоих срезов;
 *   2) «Самые сложные и самые лёгкие отдельные темы» (строго obscene = 0).
 */
export function computeRoundCurveAndThemeRecords(db, packMap) {
	const allCurve = createRoundCurveAcc();
	const hardestCandidates = [];
	const easiestCandidates = [];

	const rows = db.prepare(`
		SELECT p.id, p.rounds, s.themes
		FROM packages p
		JOIN stats s ON s.package_id = p.id
		WHERE p.status = 'ok' AND p.stats_twins = 1
			AND s.themes IS NOT NULL AND s.started_games >= 50
	`).all();

	for (const row of rows) {
		const pack = packMap.get(row.id);

		if (!pack) {
			continue;
		}

		const rounds = jsonOrDefault(row.rounds, null);
		const themes = jsonOrDefault(row.themes, null);

		if (!Array.isArray(rounds) || !Array.isArray(themes) || rounds.length !== themes.length || rounds.length === 0) {
			continue;
		}

		// Сначала вычислим базовую плотность показов в 1-м обычном раунде (показов на 1 вопрос)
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

				const [sh, an, co, wr] = tuple;

				if (!(sh > 0)) {
					continue;
				}

				shown += sh;
				answered += Math.max(0, an || 0);
				correct += Math.max(0, co || 0);
				wrong += Math.max(0, wr || 0);
				activeQ += Math.max(1, Number(rd.themes[ti]?.questions) || 5);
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

			if (key) {
				parsedRounds.push({ key, isFinal, shown, answered, correct, wrong, activeQ });
			}
		}

		// Добавляем раунды в аккумулятор all
		let lastRegRetention = 1;

		for (const pr of parsedRounds) {
			let retention = null;

			if (r1PerQ > 0) {
				if (pr.key === 'r1') {
					retention = 1;
					lastRegRetention = 1;
				} else if (pr.isFinal) {
					// В финале завершённая партия равна дошедшей до ответа в финале комнате;
					// ограничиваем сверху последним обычным раундом для честной монотонности.
					const completed = Math.min(pack.started_games || 0, pack.completed_games || 0);
					retention = Math.min(lastRegRetention, completed / r1PerQ);
				} else if (pr.activeQ > 0) {
					retention = Math.min(1, (pr.shown / pr.activeQ) / r1PerQ);
					lastRegRetention = retention;
				}
			}

			const bucket = allCurve.get(pr.key);
			bucket.packs++;
			bucket.shown += pr.shown;
			bucket.answered += pr.answered;
			bucket.correct += pr.correct;
			bucket.wrong += pr.wrong;

			if (retention !== null && Number.isFinite(retention)) {
				bucket.retentionSum += Math.min(1, retention);
				bucket.retentionCount++;
			}
		}

		// Кандидаты в «Самые сложные и самые лёгкие отдельные темы» (не более 1 темы на пак)
		if (pack.obscene !== 0 || (pack.started_games || 0) < 300) {
			continue;
		}

		let packHardest = null;
		let packEasiest = null;

		for (let ri = 0; ri < rounds.length; ri++) {
			const rd = rounds[ri];
			const stThemes = themes[ri];

			if (!rd || rd.type === 'final' || !Array.isArray(rd.themes) || !Array.isArray(stThemes)) {
				continue;
			}

			for (let ti = 0; ti < stThemes.length && ti < rd.themes.length; ti++) {
				const tuple = stThemes[ti];

				if (!Array.isArray(tuple) || tuple.length < 4) {
					continue;
				}

				const [sh, an, co, wr] = tuple;
				const tries = (co || 0) + (wr || 0);

				if (sh < 1000 || tries < 50) {
					continue;
				}

				const rawName = String(rd.themes[ti]?.name ?? '').replace(/\s+/g, ' ').trim();

				if (rawName.length < 2 || rawName.length > 72 || GENERIC_THEME_RE.test(rawName) || isObsceneName(rawName)) {
					continue;
				}

				const take = Math.min(100, (an / sh) * 100);
				const right = Math.min(100, (co / tries) * 100);
				const packName = pack.name ?? pack.file_name ?? `#${pack.id}`;

				const entry = {
					theme: rawName,
					packId: pack.id,
					slug: packSlug(packName),
					packName,
					topic: pack.primary_topic ?? 'unknown',
					take: round1(take),
					right: round1(right),
					shown: sh,
					scoreEasy: take * right,
				};

				if (!packHardest || entry.take < packHardest.take || (entry.take === packHardest.take && entry.right < packHardest.right)) {
					packHardest = entry;
				}

				if (!packEasiest || entry.scoreEasy > packEasiest.scoreEasy) {
					packEasiest = entry;
				}
			}
		}

		if (packHardest) hardestCandidates.push(packHardest);
		if (packEasiest) easiestCandidates.push(packEasiest);
	}

	const stripScore = ({ scoreEasy, ...rest }) => rest;

	return {
		roundCurve: finalizeRoundCurve(allCurve),
		hardestThemes: hardestCandidates
			.sort((a, b) => a.take - b.take || a.right - b.right || b.shown - a.shown)
			.slice(0, 5)
			.map(stripScore),
		easiestThemes: easiestCandidates
			.sort((a, b) => b.scoreEasy - a.scoreEasy || b.shown - a.shown)
			.slice(0, 5)
			.map(stripScore),
	};
}

/** Свёрнутый список форматов: топ-6 кодеков + хвост в «other». */
function compactFormatMap(map, limit = 6) {
	const sorted = [...map.entries()]
		.filter(([, count]) => count > 0)
		.sort((a, b) => b[1] - a[1]);

	if (sorted.length <= limit) {
		return sorted.map(([key, count]) => ({ key, count }));
	}

	const top = sorted.slice(0, limit).map(([key, count]) => ({ key, count }));
	const rest = sorted.slice(limit).reduce((sum, [, count]) => sum + count, 0);

	if (rest > 0) {
		top.push({ key: 'other', count: rest });
	}

	return top;
}

/** Кодеки и форматы медиафайлов из таблицы pack_formats. */
export function computeFormats(db) {
	const all = {
		packsMeasured: 0,
		images: new Map(),
		audio: new Map(),
		video: new Map(),
	};

	if (!hasTable(db, 'pack_formats')) {
		return { packsMeasured: 0, images: [], audio: [], video: [] };
	}

	const rows = db.prepare(`
		SELECT f.package_id, f.formats
		FROM pack_formats f
		JOIN packages p ON p.id = f.package_id
		WHERE p.status = 'ok'
	`).all();

	for (const row of rows) {
		const parsed = jsonOrDefault(row.formats, null);

		if (!parsed) {
			continue;
		}

		all.packsMeasured++;

		for (const kind of ['images', 'audio', 'video']) {
			const obj = parsed?.[kind];

			if (!obj || typeof obj !== 'object') {
				continue;
			}

			for (const [rawKey, rawVal] of Object.entries(obj)) {
				const count = Number(rawVal) || 0;

				if (count <= 0) {
					continue;
				}

				const key = rawKey.toLowerCase() === 'jpeg' ? 'jpg' : rawKey.toLowerCase();

				if (key === 'none') {
					continue;
				}

				all[kind].set(key, (all[kind].get(key) ?? 0) + count);
			}
		}
	}

	return {
		packsMeasured: all.packsMeasured,
		images: compactFormatMap(all.images, 6),
		audio: compactFormatMap(all.audio, 5),
		video: compactFormatMap(all.video, 5),
	};
}

/**
 * Пирамида авторов (Парето), концентрация игр, соавторство и Топ-8 серий паков
 * по src/series.js.
 */
export function computeAuthorsAndSeries(db, packMap) {
	const rows = db.prepare(`
		WITH best AS (${AUTHOR_NAME_SQL})
		SELECT a.package_id, a.canon_key, COALESCE(best.name, a.canon_name, a.author) AS canon_name
		FROM pack_authors a
		LEFT JOIN best ON best.k = a.canon_key
		JOIN packages p ON p.id = a.package_id
		WHERE p.status = 'ok'
	`).all();

	const allAcc = {
		byAuthor: new Map(),      // canon_key -> { name, packs: Set<id>, games: number }
		packAuthors: new Map(),   // package_id -> Set<canon_key>
		seriesGroups: new Map(),  // `${canon_key}\0${sKey}` -> { canonKey, author, sKey, names: [], packIds: Set, games: 0 }
	};

	const feed = (acc, row, pack, games) => {
		const cKey = row.canon_key;

		if (!cKey) {
			return;
		}

		let auth = acc.byAuthor.get(cKey);

		if (!auth) {
			auth = {
				key: cKey,
				name: row.canon_name || cKey,
				packs: new Set(),
				games: 0,
				years: new Set(),
				safePacks: 0,
			};
			acc.byAuthor.set(cKey, auth);
		}

		if (!auth.packs.has(row.package_id)) {
			auth.packs.add(row.package_id);
			auth.games += games;
			if (pack.obscene === 0) {
				auth.safePacks++;
			}
		}

		if (Number.isFinite(pack.vk_ts) && pack.vk_ts > 0) {
			const y = new Date(pack.vk_ts + 3 * 3600 * 1000).getUTCFullYear();
			if (y >= 2017 && y <= 2035) {
				auth.years.add(y);
			}
		}

		let pSet = acc.packAuthors.get(row.package_id);

		if (!pSet) {
			pSet = new Set();
			acc.packAuthors.set(row.package_id, pSet);
		}

		pSet.add(cKey);

		// Серии собираем только по безопасным пакам (obscene = 0)
		if (pack.obscene === 0) {
			const packName = pack.name ?? pack.file_name ?? '';
			const sKey = seriesKey(packName);

			if (sKey) {
				const gKey = `${cKey}\0${sKey}`;
				let grp = acc.seriesGroups.get(gKey);

				if (!grp) {
					grp = { canonKey: cKey, author: auth.name, sKey, names: [], packIds: new Set(), games: 0 };
					acc.seriesGroups.set(gKey, grp);
				}

				if (!grp.packIds.has(row.package_id)) {
					grp.packIds.add(row.package_id);
					grp.names.push(packName);
					grp.games += games;
				}
			}
		}
	};

	for (const row of rows) {
		const pack = packMap.get(row.package_id);

		if (!pack) {
			continue;
		}

		const twins = Math.max(1, pack.stats_twins || 1);
		const games = pack.found === 1 && pack.started_games > 0 ? pack.started_games / twins : 0;

		feed(allAcc, row, pack, games);
	}

	const finalize = acc => {
		const totalAuthors = acc.byAuthor.size;
		const counts = AUTHOR_BUCKETS.map(b => ({ key: b.key, min: b.min, max: b.max, authors: 0 }));
		const gameList = [];
		let totalGames = 0;

		const LONGEVITY_BUCKETS = [
			{ key: '1', min: 1, max: 2, authors: 0 },
			{ key: '2', min: 2, max: 3, authors: 0 },
			{ key: '3-4', min: 3, max: 5, authors: 0 },
			{ key: '5+', min: 5, max: Infinity, authors: 0 },
		];
		const yearNew = new Map();
		const yearActive = new Map();
		let datedAuthors = 0;
		const veteranPool = [];

		for (const auth of acc.byAuthor.values()) {
			const n = auth.packs.size;

			for (const b of counts) {
				if (n >= b.min && n < b.max) {
					b.authors++;
					break;
				}
			}

			gameList.push(auth.games);
			totalGames += auth.games;

			const yCount = auth.years.size;
			if (yCount > 0) {
				datedAuthors++;
				for (const lb of LONGEVITY_BUCKETS) {
					if (yCount >= lb.min && yCount < lb.max) {
						lb.authors++;
						break;
					}
				}
				const sortedYears = [...auth.years].sort((a, b) => a - b);
				const firstY = sortedYears[0];
				const lastY = sortedYears[sortedYears.length - 1];
				yearNew.set(firstY, (yearNew.get(firstY) ?? 0) + 1);
				for (const y of sortedYears) {
					yearActive.set(y, (yearActive.get(y) ?? 0) + 1);
				}

				if (yCount >= 3 && auth.safePacks > 0 && !isObsceneName(auth.name)) {
					veteranPool.push({
						key: auth.key,
						name: auth.name,
						slug: authorSlug(auth.name),
						years: yCount,
						span: lastY - firstY + 1,
						firstYear: firstY,
						lastYear: lastY,
						packs: auth.packs.size,
						games: Math.round(auth.games),
					});
				}
			}
		}

		const allYears = [...yearActive.keys()].sort((a, b) => a - b);
		const newByYear = allYears.map(year => ({
			year,
			newAuthors: yearNew.get(year) ?? 0,
			activeAuthors: yearActive.get(year) ?? 0,
		}));

		const veterans = veteranPool
			.sort((a, b) => b.years - a.years || b.span - a.span || b.packs - a.packs || b.games - a.games)
			.slice(0, 8);

		gameList.sort((a, b) => b - a);
		const sumTop = n => gameList.slice(0, n).reduce((sum, v) => sum + v, 0);
		const denom = totalGames > 0 ? totalGames : 1;

		let solo = 0;
		let team = 0;
		let maxTeam = 1;

		for (const set of acc.packAuthors.values()) {
			const sz = set.size;

			if (sz <= 1) {
				solo++;
			} else {
				team++;
				if (sz > maxTeam) maxTeam = sz;
			}
		}

		// Отбор крупнейших серий (с защитой от дублей у соавторов)
		const rawSeries = [];

		for (const grp of acc.seriesGroups.values()) {
			if (grp.packIds.size < 3 || !isRealSeries(grp.names)) {
				continue;
			}

			const title = seriesTitle(grp.names);

			if (!title || isObsceneName(title)) {
				continue;
			}

			rawSeries.push({
				series: title,
				sKey: grp.sKey,
				author: grp.author,
				packs: grp.packIds.size,
				games: Math.round(grp.games),
				packIds: grp.packIds,
			});
		}

		rawSeries.sort((a, b) => b.packs - a.packs || b.games - a.games);

		const series = [];
		const seenSeriesKeys = new Set();

		for (const item of rawSeries) {
			// Если соавторы делят одну и ту же серию — оставляем ведущую запись
			if (seenSeriesKeys.has(item.sKey)) {
				continue;
			}

			seenSeriesKeys.add(item.sKey);
			series.push({
				series: item.series,
				author: item.author,
				packs: item.packs,
				games: item.games,
			});

			if (series.length >= 8) {
				break;
			}
		}

		return {
			authors: {
				total: totalAuthors,
				buckets: counts.map(b => ({
					key: b.key,
					authors: b.authors,
					share: totalAuthors > 0 ? round1((b.authors / totalAuthors) * 100) : 0,
				})),
				gamesShare: {
					top10Pct: totalGames > 0 ? round1((sumTop(10) / denom) * 100) : 0,
					top100Pct: totalGames > 0 ? round1((sumTop(100) / denom) * 100) : 0,
					totalAuthors,
					totalGames: Math.round(totalGames),
				},
				coauthorship: { solo, team, maxTeam },
				longevity: {
					total: datedAuthors,
					buckets: LONGEVITY_BUCKETS.map(lb => ({
						key: lb.key,
						authors: lb.authors,
						share: datedAuthors > 0 ? round1((lb.authors / datedAuthors) * 100) : 0,
					})),
					newByYear,
				},
			},
			series,
			veterans,
		};
	};

	return finalize(allAcc);
}

/**
 * Номинация 10: «Разошлись на цитаты» (Доноры) — паки, из которых чаще всего
 * брали вопросы другие авторы (по plagiarism_sources).
 */
export function computeCitedRecords(rows, packMap, recordCard) {
	const donors = new Map(); // donorId -> { borrowers: Set<id>, questions: number }

	for (const row of rows) {
		if (!row.plagiarism_sources || row.plagiarism_sources === '[]') {
			continue;
		}

		const sources = jsonOrDefault(row.plagiarism_sources, []);

		if (!Array.isArray(sources)) {
			continue;
		}

		for (const src of sources) {
			const donorId = Number(src?.id);

			if (!Number.isFinite(donorId) || donorId <= 0 || donorId === row.id) {
				continue;
			}

			let entry = donors.get(donorId);

			if (!entry) {
				entry = { borrowers: new Set(), questions: 0 };
				donors.set(donorId, entry);
			}

			if (!entry.borrowers.has(row.id)) {
				entry.borrowers.add(row.id);
				entry.questions += Math.max(0, Number(src?.n) || 0);
			}
		}
	}

	const list = [];

	for (const [donorId, entry] of donors) {
		const donor = packMap.get(donorId);

		if (!donor || donor.obscene !== 0) {
			continue;
		}

		if (entry.borrowers.size < 2) {
			continue;
		}

		list.push({ row: donor, count: entry.borrowers.size, questions: entry.questions });
	}

	return list
		.sort((a, b) => b.count - a.count || b.questions - a.questions)
		.slice(0, 5)
		.map(item => recordCard(item.row, item.count, { questions: item.questions }));
}

/**
 * Обогатить D1-снимок сообщества (.wrangler/community-stats.json) карточками паков
 * с соблюдением правил безопасности (status = 'ok', obscene = 0).
 */
export function enrichCommunity(raw, packMap, recordCard) {
	if (!raw || typeof raw !== 'object') {
		return { community: null, topStreamed: [] };
	}

	const resolveCards = (list, mapEntry, limit = 5) => {
		const out = [];

		for (const item of list ?? []) {
			const id = Number(item?.packKey);
			const pack = Number.isFinite(id) ? packMap.get(id) : null;

			if (!pack || pack.obscene !== 0) {
				continue;
			}

			out.push(mapEntry(pack, item));

			if (out.length >= limit) {
				break;
			}
		}

		return out;
	};

	const topStreamed = resolveCards(
		raw.topStreamed,
		(pack, item) => recordCard(pack, item.games || 0, { channels: item.channels || 0 }),
	);
	const topPlayed = resolveCards(
		raw.topPlayed,
		(pack, item) => recordCard(pack, item.count || 0),
	);
	const topPlanned = resolveCards(
		raw.topPlanned,
		(pack, item) => recordCard(pack, item.count || 0),
	);
	const topRated = resolveCards(
		raw.topRated,
		(pack, item) => recordCard(pack, round1(item.avgScore || 0), { count: item.count || 0 }),
	);

	return {
		topStreamed,
		community: {
			pulledAt: raw.pulledAt ?? null,
			twitchVods: raw.twitchVods ?? 0,
			ytVideos: raw.ytVideos ?? 0,
			extVideos: raw.extVideos ?? 0,
			twitchStreamVods: raw.twitchStreamVods ?? 0,
			ytStreamVideos: raw.ytStreamVideos ?? 0,
			vkliveStreamVods: raw.vkliveStreamVods ?? 0,
			vkvideoStreamVods: raw.vkvideoStreamVods ?? 0,
			rutubeStreamVods: raw.rutubeStreamVods ?? 0,
			streamLinks: raw.streamLinks ?? 0,
			streamedPacks: raw.streamedPacks ?? 0,
			streamChannels: raw.streamChannels ?? 0,
			streamTopics: (raw.streamTopics ?? []).slice(0, 8),
			streamPlatforms: raw.streamPlatforms ?? [],
			topChannels: raw.topChannels ?? [],
			hostBot: raw.hostBot ?? null,
			avgStreamSec: raw.avgStreamSec ?? null,
			users: raw.users ?? 0,
			playedMarks: raw.playedMarks ?? 0,
			playedPacks: raw.playedPacks ?? 0,
			plannedMarks: raw.plannedMarks ?? 0,
			plannedPacks: raw.plannedPacks ?? 0,
			ratings: raw.ratings ?? 0,
			avgRating: raw.avgRating ?? null,
			ratingHist: raw.ratingHist ?? [],
			topRated,
			topSubscribedAuthors: raw.topSubscribedAuthors ?? [],
			rarestAchievements: raw.rarestAchievements ?? null,
			memes: raw.memes ?? null,
			comments: raw.comments ?? 0,
			topPlayed,
			topPlanned,
		},
	};
}
