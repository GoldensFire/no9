// Какие паки играли на записи и с какой минуты — по темам, найденным
// на её кадрах (src/twitch/match.js).
//
// Правила — twitch-streams.md, 5.2:
//   - в счёт идут только опознающие темы (index.js): общие «Аниме», «Фильмы»
//     ничего не решают;
//   - пак засчитывается при ≥ 3 опознающих темах. Шум со всей библиотеки
//     даёт по одной теме на пак (3.5 плана), настоящий пак — пять и больше;
//   - паки берутся жадно: самый сильный, его темы вычёркиваются, следующий.
//     Так копия, перезалив и плагиат не получают чужих тем, а второй пак
//     той же записи — получает свои;
//   - при равенстве побеждает тот, что раньше (меньший номер — донор);
//   - редкое название пака на экране начала игры (5.3) снижает порог
//     до двух опознающих тем, и таймкод тогда — время этого экрана.
//     Не до одной: серии делят рубрики, а название соседней части
//     встречалось на экране (список паков в конце стрима);
//   - два пака одной записи не играются разом: пак, чей отрезок больше
//     чем наполовину внутри отрезка более сильного, не засчитывается.
//     Так попадались ответы: в «Horizon #1» есть «Песня по минусовке»,
//     и имена исполнителей на экране ответа — темы «Музпака по тексту»
//     (5 тем внутри трёх часов Horizon, первый проход 13.11.2026).

/** Сколько опознающих тем нужно паку. */
export const MIN_THEMES = 3;

/** Сколько опознающих тем нужно паку, чьё название видели на экране. */
export const NAME_MIN_THEMES = 2;

/** Таймкод — на две минуты раньше первой найденной темы: шаг выборки. */
const LEAD_S = 120;

/**
 * Темы записи из кадров.
 *
 * @param {Array<{t:number, matches:Array}>} frames
 * @returns {Map<number, {th, first, last, frames, kinds, d, seen}>}
 */
export function collectHits(frames) {
	const hits = new Map();
	for (const f of frames) {
		for (const m of f.matches || []) {
			let h = hits.get(m.th.id);
			if (!h) hits.set(m.th.id, h = { th: m.th, first: f.t, last: f.t, frames: 0, kinds: {}, d: m.d, seen: m.seen, times: [] });
			h.first = Math.min(h.first, f.t);
			h.last = Math.max(h.last, f.t);
			h.frames++;
			h.times.push(f.t);
			h.kinds[m.kind] = (h.kinds[m.kind] || 0) + 1;
			if (m.d < h.d) { h.d = m.d; h.seen = m.seen; }
		}
	}
	return hits;
}

/**
 * Названия паков, увиденные на кадрах: ключ пака → когда впервые и как.
 *
 * @returns {Map<string, {first: number, frames: number, seen: string, d: number}>}
 */
export function collectNames(frames) {
	const out = new Map();
	for (const f of frames) {
		for (const n of f.names || []) {
			for (const key of n.name.packs) {
				const e = out.get(key);
				if (!e) {
					out.set(key, {
						first: f.t, frames: 1, seen: n.seen, d: n.d,
						groups: n.name.groups, L: n.name.L,
					});
				} else {
					e.first = Math.min(e.first, f.t);
					e.frames++;
					if (n.d < e.d) { e.d = n.d; e.seen = n.seen; }
				}
			}
		}
	}
	return out;
}

/**
 * Вопросы слабых паков, опознанные по шинглам текста на кадрах:
 * ключ пака → Map(qId → { first, last, frames, times }).
 *
 * @param {Array<{t:number, qMatches?:Array<{qId:number, packKey:string, hits:number}>}>} frames
 * @returns {Map<string, Map<number, {first:number, last:number, frames:number, times:number[]}>>}
 */
export function collectQuestionHits(frames) {
	const out = new Map();
	for (const f of frames) {
		for (const qm of f.qMatches || []) {
			let byQ = out.get(qm.packKey);
			if (!byQ) out.set(qm.packKey, byQ = new Map());
			let entry = byQ.get(qm.qId);
			if (!entry) {
				byQ.set(qm.qId, entry = { first: f.t, last: f.t, frames: 0, times: [] });
			}
			entry.first = Math.min(entry.first, f.t);
			entry.last = Math.max(entry.last, f.t);
			entry.frames++;
			entry.times.push(f.t);
		}
	}
	return out;
}

/** Виделась ли тема в структурированном интерфейсе SIGame («Тема, 200» или табло). */
const isStructuredHit = h => Boolean(h?.kinds?.header || h?.kinds?.board);

/** Опознающий ли это хит: стандартная редкая тема или 7–9-буквенная редкая тема в заголовке/табло. */
const isDistinctiveHit = h => Boolean(h.th.distinctive || (h.th.structDistinctive && isStructuredHit(h)));

/**
 * Самое плотное 2-часовое окно (7200 с) среди совпавших вопросов слабого пака:
 * защищает от случайных одиночных совпадений, разбросанных по 10-часовому стриму.
 */
function bestQuestionWindow(byQ, maxSpanS = 7200) {
	const qs = [...byQ.values()].sort((a, b) => a.first - b.first);
	if (!qs.length) return { count: 0, first: 0, last: 0 };
	let best = { count: 0, first: qs[0].first, last: qs[0].last };
	for (let i = 0; i < qs.length; i++) {
		const start = qs[i].first;
		let count = 0;
		let last = start;
		for (let j = i; j < qs.length; j++) {
			if (qs[j].first - start > maxSpanS) break;
			count++;
			last = Math.max(last, Math.min(qs[j].last, start + maxSpanS));
		}
		if (count > best.count) {
			best = { count, first: start, last };
		}
	}
	return best;
}

/**
 * @param {Map} hits темы записи (collectHits)
 * @param {Map} [names] названия паков на кадрах (collectNames)
 * @param {number} [min]
 * @param {{ qHits?: Map|null, signs?: number }} [extra] вторичный индекс вопросов слабых паков
 * @returns {{packs: Array, near: Array}} packs — засчитанные; near — лучшие
 *   из незасчитанных (1–2 темы), чтобы глазами подогнать порог
 */
export function judge(hits, index, names = new Map(), min = MIN_THEMES, extra = {}) {
	const byPack = new Map(); // ключ → Set(id опознающих тем)
	const structByPack = new Map(); // ключ → Set(id тем из header/board)
	for (const h of hits.values()) {
		if (isDistinctiveHit(h)) {
			for (const key of h.th.packs) {
				let s = byPack.get(key);
				if (!s) byPack.set(key, s = new Set());
				s.add(h.th.id);
			}
		}
		if (isStructuredHit(h)) {
			for (const key of h.th.packs) {
				let s = structByPack.get(key);
				if (!s) structByPack.set(key, s = new Set());
				s.add(h.th.id);
			}
		}
	}
	// Паки с увиденным редким названием, у которых 0 опознающих тем в словаре, но ≥5 тем в header/board
	for (const key of names.keys()) {
		if (!byPack.has(key) && (structByPack.get(key)?.size || 0) >= 5) {
			byPack.set(key, new Set());
		}
	}

	const structHitsFor = (key, fromT, toT) => {
		const ids = structByPack.get(key);
		if (!ids) return [];
		const out = [];
		for (const id of ids) {
			const h = hits.get(id);
			if (!h) continue;
			const times = Array.isArray(h.times) && h.times.length ? h.times : [h.first, h.last];
			const inWin = times.filter(t => (fromT == null || t >= fromT) && (toT == null || t <= toT));
			if (!inWin.length) continue;
			out.push({ h, winFirst: Math.min(...inWin), winLast: Math.max(...inWin) });
		}
		return out;
	};

	const qualifies = (key, distIds) => {
		const pack = index.packs.get(key);
		if (!pack) return false;
		const distCount = distIds.size;
		const name = names.get(key);

		if (distCount >= min) return true;

		// Временные границы для проверки структурированных тем этого пака
		const distHits = [...distIds].map(id => hits.get(id));
		const dFirst = distHits.length ? Math.min(...distHits.map(h => h.first)) : null;
		const dLast = distHits.length ? Math.max(...distHits.map(h => h.last)) : null;
		const nameOk = Boolean(name && (dLast == null || (name.first <= dLast && name.first >= dFirst - 7200)));

		if (nameOk && distCount >= NAME_MIN_THEMES) return true;

		const winFrom = nameOk ? name.first - 120 : (dFirst != null ? dFirst - 5400 : null);
		const winTo = dLast != null ? dLast + 1800 : (nameOk ? name.first + 9000 : null);
		const structHits = structHitsFor(key, winFrom, winTo);
		const totalThemes = Math.max(1, pack.themes || 0);
		const structShare = structHits.length / totalThemes;

		// 1) Увидели редкое название пака + 1 опознающую тему + ≥4 тем пака в header/board (≥35% пака)
		if (nameOk && distCount >= 1 && structHits.length >= 4 && structShare >= 0.35) return true;

		// 2) У пака вообще нет опознающих тем в базе (одни общие вроде «Фильмы/Игры/Аниме»),
		//    но на экране было его уникальное длинное название + ≥5 его тем в header/board (≥50% пака)
		if (nameOk && distCount === 0 && (pack.distinctiveThemes || 0) === 0
			&& name.groups === 1 && name.L >= 10 && name.d <= 1
			&& structHits.length >= 5 && structShare >= 0.5) {
			return true;
		}

		// 3) Даже если экран с названием не попал в кадр: ≥2 опознающих темы (включая редкие
		//    однословные из header/board) + ≥6 тем этого пака в header/board (≥50% всего пака)
		if (distCount >= 2 && structHits.length >= 6 && structShare >= 0.5) return true;

		return false;
	};

	const order = (a, b) => b[1].size - a[1].size
		|| (structByPack.get(b[0])?.size || 0) - (structByPack.get(a[0])?.size || 0)
		|| index.packs.get(a[0]).id - index.packs.get(b[0]).id;
	const packs = [];
	const taken = new Set();
	const pickedKeys = new Set();
	for (;;) {
		const ranked = [...byPack.entries()]
			.filter(([key]) => !pickedKeys.has(key))
			.map(([key, s]) => [key, new Set([...s].filter(id => !taken.has(id)))])
			.filter(([key, s]) => s.size > 0 || names.has(key))
			.sort(order);
		const pick = ranked.find(([key, s]) => qualifies(key, s));
		if (!pick) break;
		const [key, ids] = pick;
		pickedKeys.add(key);
		const own = [...ids].map(id => hits.get(id));
		// Общие темы того же пака в счёт не шли, но в итог попадают: их видно
		// на записи, и таймкод от них точнее
		const all = [...hits.values()].filter(h => h.th.packs.includes(key));
		const name = names.get(key);
		const dFirst = own.length ? Math.min(...own.map(h => h.first)) : null;
		const dLast = own.length ? Math.max(...own.map(h => h.last)) : null;
		// Экран с названием — начало игры, если он перед темами этого пака
		// (до 2 часов до финального раунда), а не через полдня после них
		const nameAt = name && (dLast == null || (name.first <= dLast && name.first >= dFirst - 7200)) ? name.first : null;
		const structWindow = structHitsFor(
			key,
			nameAt != null ? nameAt - 120 : (dFirst != null ? dFirst - 5400 : null),
			dLast != null ? dLast + 1800 : (nameAt != null ? nameAt + 9000 : null),
		);
		const useStructSpan = own.length < min && structWindow.length > 0;
		const first = useStructSpan
			? Math.min(...structWindow.map(x => x.winFirst), ...(dFirst != null ? [dFirst] : []))
			: (own.length ? Math.min(...own.map(h => h.first)) : (nameAt ?? 0));
		const last = useStructSpan
			? Math.max(...structWindow.map(x => x.winLast), ...(dLast != null ? [dLast] : []))
			: (own.length ? Math.max(...own.map(h => h.last)) : (nameAt ?? 0));
		// Тот, кто делит с победителем его темы и отстал не больше чем на одну, —
		// повод посмотреть глазами: перезалив, серия, плагиат
		const rival = ids.size > 0
			? ranked.filter(r => r !== pick).find(([, s]) => s.size >= ids.size - 1 && [...s].filter(id => ids.has(id)).length >= s.size / 2)
			: null;
		const reportHits = own.length ? own : structWindow.map(x => x.h);
		packs.push({
			key,
			pack: index.packs.get(key),
			themes: own.length || structWindow.length,
			allThemes: all.length,
			from: nameAt != null ? Math.min(nameAt, Math.max(0, first - LEAD_S)) : Math.max(0, first - LEAD_S),
			name: name ? { at: name.first, frames: name.frames, seen: name.seen, d: name.d } : null,
			to: last,
			names: reportHits.sort((a, b) => a.first - b.first).map(h => h.th.name),
			rival: rival ? { key: rival[0], pack: index.packs.get(rival[0]), themes: rival[1].size } : null,
		});
		for (const id of ids) taken.add(id);
	}

	// Вторичный дожим для «слабых по темам» паков (< 3 structDistinctive тем) через
	// шингл-индекс вопросов из embeddings.db. Включается строго тогда, когда на записи
	// подтверждён SIGame (signs >= 5), а обычный разбор по темам дал 0 паков.
	const qHits = extra?.qHits;
	const signs = Number(extra?.signs || 0);
	if (packs.length === 0 && signs >= 5 && qHits && qHits.size > 0) {
		const qCandidates = [];
		for (const [key, byQ] of qHits) {
			const pack = index.packs.get(key);
			if (!pack || (pack.distinctiveThemes || 0) >= 3) continue;
			const win = bestQuestionWindow(byQ);
			if (win.count < 2) continue;

			const distIds = byPack.get(key) || new Set();
			const distCount = distIds.size;
			const name = names.get(key);
			const nameOk = Boolean(name && name.first <= win.last + 120 && name.first >= win.first - 7200);
			const structWin = structHitsFor(key, win.first - 1800, win.last + 1800);

			// Q1: ≥ 3 уникальных вопроса этого пака в 2-часовом окне
			// Q2: ≥ 2 уникальных вопроса + хотя бы один подтверждающий сигнал (тема/название)
			const ok = win.count >= 3
				|| (win.count >= 2 && (distCount >= 1 || structWin.length >= 3 || nameOk));
			if (!ok) continue;

			qCandidates.push({
				key,
				pack,
				qCount: win.count,
				distCount,
				structWin,
				name,
				nameAt: nameOk ? name.first : null,
				first: Math.min(win.first, ...(structWin.length ? structWin.map(x => x.winFirst) : [])),
				last: Math.max(win.last, ...(structWin.length ? structWin.map(x => x.winLast) : [])),
			});
		}

		qCandidates.sort((a, b) =>
			b.qCount - a.qCount
			|| b.distCount - a.distCount
			|| b.structWin.length - a.structWin.length
			|| a.pack.id - b.pack.id
		);

		for (const c of qCandidates) {
			const all = [...hits.values()].filter(h => h.th.packs.includes(c.key));
			const reportHits = c.structWin.map(x => x.h);
			packs.push({
				key: c.key,
				pack: c.pack,
				themes: Math.max(c.distCount, c.structWin.length, c.qCount),
				allThemes: all.length,
				byQuestions: c.qCount,
				from: c.nameAt != null ? Math.min(c.nameAt, Math.max(0, c.first - LEAD_S)) : Math.max(0, c.first - LEAD_S),
				name: c.name ? { at: c.name.first, frames: c.name.frames, seen: c.name.seen, d: c.name.d } : null,
				to: c.last,
				names: reportHits.length
					? reportHits.sort((a, b) => a.first - b.first).map(h => h.th.name)
					: [`[${c.qCount} вопр.]`],
				rival: null,
			});
		}
	}

	const near = [...byPack.entries()]
		.map(([key, s]) => [key, [...s].filter(id => !taken.has(id))])
		.filter(([, s]) => s.length)
		.sort((a, b) => b[1].length - a[1].length)
		.slice(0, 3)
		.map(([key, s]) => ({ key, pack: index.packs.get(key), themes: s.length, names: s.map(id => hits.get(id).th.name) }));

	// Внутри чужой игры: сильные первыми, слабый отбрасывается, если больше
	// половины его отрезка занято уже принятым
	const kept = [], inside = [];
	for (const p of [...packs].sort((a, b) => b.themes - a.themes)) {
		const len = Math.max(1, p.to - p.from);
		const host = kept.find(k => Math.min(k.to, p.to) - Math.max(k.from, p.from) > len / 2);
		if (host) inside.push({ ...p, host });
		else kept.push(p);
	}
	packs.length = 0;
	packs.push(...kept.sort((a, b) => a.from - b.from));

	// Названия, которые видели, а пак так и не засчитан, — для итога
	const taken2 = new Set(packs.map(p => p.key));
	const shown = [...names].filter(([key]) => !taken2.has(key)).slice(0, 3)
		.map(([key, n]) => ({ key, pack: index.packs.get(key), at: n.first, seen: n.seen }));

	return { packs, near, names: shown, inside };
}
