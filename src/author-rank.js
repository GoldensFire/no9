// Снимки позиций авторов для колонки изменения на /authors:
// единый детерминированный компаратор для всех трёх сортировок, кодирование
// и разбор компактного TSV-снимка, расчёт прошлых мест с защитой от ложного «НОВЫЙ».
//
// Node-специфичного здесь нет и быть не может: файл читает Worker (см. AGENTS.md).

/**
 * Таблица снимков позиций авторов — одна строка на дату и период ('all').
 * Снимки обновляются 1-го числа каждого месяца (UTC, YYYY-MM-DD); data — построчный
 * TSV «canon_key\tplace_games\tplace_avg\tplace_packs».
 */
export const AUTHOR_RANK_SNAPSHOTS_TABLE_SQL = `
	CREATE TABLE IF NOT EXISTS author_rank_snapshots (
		day TEXT NOT NULL,
		period TEXT NOT NULL DEFAULT 'all',
		total INTEGER NOT NULL,
		data TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		PRIMARY KEY (day, period)
	);
`;

/** Буфер (5 суток) на задержку индексации / разницу часовых поясов при определении новичка. */
export const NEW_AUTHOR_BUFFER_MS = 5 * 24 * 60 * 60 * 1000;

/** Сколько суток в миллисекундах. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** Календарная дата UTC в формате YYYY-MM-DD. */
export function utcDayString(date = new Date()) {
	const d = date instanceof Date ? date : new Date(date);
	return d.toISOString().slice(0, 10);
}

/** Первый день месяца ('YYYY-MM-01') для даты 'YYYY-MM-DD'. */
export function monthStartOf(day) {
	return `${String(day).slice(0, 7)}-01`;
}

/** Первый день следующего месяца ('YYYY-MM-01') для даты 'YYYY-MM-DD'. */
export function nextMonthStartOf(day) {
	const year = Number(String(day).slice(0, 4));
	const month = Number(String(day).slice(5, 7));
	const next = new Date(Date.UTC(year, month, 1));
	return next.toISOString().slice(0, 10);
}

/** Первый день предыдущего месяца ('YYYY-MM-01') для даты 'YYYY-MM-DD'. */
export function prevMonthStartOf(day) {
	const year = Number(String(day).slice(0, 4));
	const month = Number(String(day).slice(5, 7));
	const prev = new Date(Date.UTC(year, month - 2, 1));
	return prev.toISOString().slice(0, 10);
}

/** Сдвиг даты 'YYYY-MM-DD' на deltaDays календарных дней UTC. */
export function shiftUtcDay(day, deltaDays) {
	const ms = Date.parse(`${day}T00:00:00Z`);
	return new Date(ms + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

/** Сколько целых суток прошло между двумя датами 'YYYY-MM-DD'. */
export function diffUtcDays(fromDay, toDay) {
	const fromMs = Date.parse(`${fromDay}T00:00:00Z`);
	const toMs = Date.parse(`${toDay}T00:00:00Z`);
	if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
		return 0;
	}
	return Math.max(0, Math.round((toMs - fromMs) / DAY_MS));
}

/** Среднее число игр за пак. */
export function authorAverageGames(author) {
	return author.packs > 0 ? author.games / author.packs : 0;
}

/** Стабильное регистронезависимое сравнение имён авторов с развязкой по ключу. */
export function compareAuthorName(a, b) {
	const byLocale = String(a.name ?? '').localeCompare(String(b.name ?? ''), 'ru');
	if (byLocale !== 0) {
		return byLocale;
	}
	const ak = String(a.key ?? '');
	const bk = String(b.key ?? '');
	return ak < bk ? -1 : ak > bk ? 1 : 0;
}

/**
 * Единый компаратор «Топа авторов» для всех 3 сортировок (совпадает с web/authors.js).
 * Развязка ничьих одинакова на сервере, в снимках и в браузере.
 */
export function compareAuthorsBySort(sort, a, b) {
	if (sort === 'average') {
		return (authorAverageGames(b) - authorAverageGames(a))
			|| (b.games - a.games)
			|| (b.packs - a.packs)
			|| compareAuthorName(a, b);
	}
	if (sort === 'packs') {
		return (b.packs - a.packs)
			|| (b.games - a.games)
			|| compareAuthorName(a, b);
	}
	return (b.games - a.games)
		|| (b.packs - a.packs)
		|| compareAuthorName(a, b);
}

/**
 * Посчитать места каждого автора сразу во всех трёх сортировках:
 * возвращает Map<canon_key, [placeGames, placeAvg, placePacks]>.
 */
export function rankAuthorsByAllSorts(authors) {
	const places = new Map();
	const byGames = [...authors].sort((a, b) => compareAuthorsBySort('games', a, b));
	const byAvg = [...authors].sort((a, b) => compareAuthorsBySort('average', a, b));
	const byPacks = [...authors].sort((a, b) => compareAuthorsBySort('packs', a, b));

	for (let i = 0; i < byGames.length; i++) {
		places.set(byGames[i].key, [i + 1, 0, 0]);
	}
	for (let i = 0; i < byAvg.length; i++) {
		const tuple = places.get(byAvg[i].key);
		if (tuple) tuple[1] = i + 1;
	}
	for (let i = 0; i < byPacks.length; i++) {
		const tuple = places.get(byPacks[i].key);
		if (tuple) tuple[2] = i + 1;
	}

	return { byGames, places };
}

/** Сериализовать список авторов в компактный TSV: «key\tpg\tpa\tpp». */
export function encodeRankSnapshot(authors) {
	const { byGames, places } = rankAuthorsByAllSorts(authors);
	const lines = new Array(byGames.length);

	for (let i = 0; i < byGames.length; i++) {
		const key = String(byGames[i].key ?? '').replace(/[\t\r\n]+/g, ' ');
		const tuple = places.get(byGames[i].key);
		lines[i] = `${key}\t${tuple[0]}\t${tuple[1]}\t${tuple[2]}`;
	}

	return {
		total: byGames.length,
		data: lines.join('\n'),
	};
}

/** Разобрать TSV-снимок обратно в Map<canon_key, [pg, pa, pp]>. */
export function decodeRankSnapshot(tsv) {
	const map = new Map();
	if (!tsv) {
		return map;
	}

	const lines = String(tsv).split('\n');
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (!line) continue;
		const t1 = line.indexOf('\t');
		if (t1 <= 0) continue;
		const t2 = line.indexOf('\t', t1 + 1);
		if (t2 <= t1) continue;
		const t3 = line.indexOf('\t', t2 + 1);
		if (t3 <= t2) continue;

		const key = line.slice(0, t1);
		const pg = Number(line.slice(t1 + 1, t2));
		const pa = Number(line.slice(t2 + 1, t3));
		const pp = Number(line.slice(t3 + 1));

		if (pg >= 1 && pa >= 1 && pp >= 1) {
			map.set(key, [pg, pa, pp]);
		}
	}

	return map;
}

/**
 * Определить поле `prev` для автора относительно опорного снимка:
 *   - `[pg, pa, pp]` — найден в снимке (напрямую или через правило merge);
 *   - `0`            — настоящий новый автор (первый пак появился не раньше baseline − 5д);
 *   - `null`         — старый автор, пропавший из снимка после смены/слияния ключа.
 */
export function resolveAuthorPrev(author, prevMap, baselineMs, mergeAliases = null) {
	const direct = prevMap.get(author.key);
	if (direct) {
		return direct;
	}

	if (mergeAliases) {
		const aliases = mergeAliases.get(author.key);
		if (aliases) {
			let best = null;
			for (const oldKey of aliases) {
				const candidate = prevMap.get(oldKey);
				if (candidate && (!best || candidate[0] < best[0])) {
					best = candidate;
				}
			}
			if (best) {
				return best;
			}
		}
	}

	const firstTs = Number(author.firstTs);
	if (Number.isFinite(firstTs) && firstTs > 0 && Number.isFinite(baselineMs)) {
		if (firstTs >= baselineMs - NEW_AUTHOR_BUFFER_MS) {
			return 0;
		}
	}

	return null;
}
