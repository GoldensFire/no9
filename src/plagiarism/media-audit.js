// Шаг М5а: локальный медиа-антиплагиат по таблице `media_fingerprints`
// (`data/moderation.db`, nsfw-moderation.md, раздел 17.4 — ступень 1).
//
// Ловит то, что слепо для точного `src/plagiarism.js`:
//   1. Пережатые/перекодированные/ресайзнутые картинки и видеокадры (`phash64`,
//      расстояние Хемминга <= 6..8 через 4×16-битный Multi-Index Hashing с 1-бит
//      перебором — 100 % точная полнота до Хемминга 7 за O(N)).
//   2. Переименованные файлы (`sha256` без оглядки на имя файла).
//   3. «Немые» медиавопросы (`MUTE` — без текста и ответа) через правило кластера.
//
// Защита от ложных срабатываний (обязательна!):
//   — в плагиат идёт ТОЛЬКО сторона вопроса (`side = 'question'`);
//   — частые `sha256` / `phash64` / pHash-кластеры (`>= plagiarismCommonPacks` паков)
//     выбрасываются как общие места (популярные кадры/мемы);
//   — одиночное совпадение картинки НЕ считается уликой; засчитывается только:
//       (а) `media_answer`: редкий `sha256`/`phash64` + совпавший/близкий `answer_norm`;
//       (б) `media_cluster`: кластер >= 3 уникальных вопросов внутри одной пары тем;
//   — несколько опорных кадров одного видео (`frame_idx` 0..2) схлопываются в 1 вопрос;
//   — старшинство (`earlier`), `!samePerson`, `!immune` и `inTheDark` — строго из `src/plagiarism.js`.
//
// Работает в режиме аудита (пишет в `data/embeddings.db:media_audit_findings`,
// не меняет `packages.plagiarism_*` в `sibase.db`). Только Node.

import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import { hamming64 } from '../moderation/phash.js';
import { MODERATION_DB_PATH } from '../moderation/store.js';
import { earlier, inTheDark, samePerson } from '../plagiarism.js';
import { loadAuditPackMetas } from './context.js';
import { openAuditStore } from './audit-store.js';

export const MEDIA_AUDIT_DEFAULTS = {
	maxHamming: 6,
	clusterMinQuestions: 3,
	answerMinLen: 4,
	answerMinDice: 0.80,
};

/** Сходство двух нормализованных ответов (биграммы Дайса + проверка на вхождение длинной строки). */
export function answersSimilar(a, b, { minLen = 4, minDice = 0.80 } = {}) {
	if (!a || !b) {
		return false;
	}

	if (a === b) {
		return true;
	}

	if (a.length < minLen || b.length < minLen) {
		return false;
	}

	// Один ответ — точное уточнение другого (например, «наруто» и «наруто шипуден»)
	const [short, long] = a.length <= b.length ? [a, b] : [b, a];

	if (short.length >= 6 && short.length / long.length >= 0.72 && long.includes(short)) {
		return true;
	}

	// Коэффициент Дайса по символьным биграммам (устойчив к опечаткам и перестановке слов)
	const bigrams = str => {
		const map = new Map();
		for (let i = 0; i < str.length - 1; i++) {
			const g = str.slice(i, i + 2);
			map.set(g, (map.get(g) ?? 0) + 1);
		}
		return map;
	};

	const ma = bigrams(a);
	const mb = bigrams(b);
	let overlap = 0;

	for (const [g, cnt] of ma) {
		const other = mb.get(g);
		if (other) {
			overlap += Math.min(cnt, other);
		}
	}

	const total = (a.length - 1) + (b.length - 1);
	return total > 0 && (2 * overlap) / total >= minDice;
}

/** 4 непересекающихся 16-битных куска 64-битного беззнакового хеша. */
function hashChunks(u64) {
	return [
		Number(u64 & 0xffffn),
		Number((u64 >> 16n) & 0xffffn),
		Number((u64 >> 32n) & 0xffffn),
		Number((u64 >> 48n) & 0xffffn),
	];
}

/** Отбросить вырожденные/пустые pHash (все нули или все единицы — однородный фон). */
function isDegeneratePhash(u64) {
	if (u64 === 0n || u64 === 0xffffffffffffffffn) {
		return true;
	}
	const pop = hamming64(u64, 0n);
	return pop <= 2 || pop >= 62;
}

/**
 * Чистое ядро поиска медиа-плагиата по массиву строк `media_fingerprints` и метаданным паков.
 * Удобно вызывать и из CLI, и из точечной проверки на наборе строк.
 */
export function detectMediaPlagiarism(fingerprints, metas, {
	commonPacks = config.plagiarismCommonPacks ?? 5,
	maxHamming = MEDIA_AUDIT_DEFAULTS.maxHamming,
	clusterMinQuestions = MEDIA_AUDIT_DEFAULTS.clusterMinQuestions,
} = {}) {
	const commonLimit = Math.max(2, Number(commonPacks) || 5);
	const items = [];

	for (const row of fingerprints) {
		if (row.side !== 'question') {
			continue;
		}

		const meta = metas.get(row.pack_id);
		if (!meta) {
			continue;
		}

		items.push({
			packId: row.pack_id,
			meta,
			round: row.round,
			theme: row.theme,
			question: row.question,
			kind: row.kind,
			frameIdx: row.frame_idx ?? 0,
			sha256: String(row.sha256 ?? ''),
			phashU64: BigInt.asUintN(64, BigInt(row.phash64)),
			answerNorm: String(row.answer_norm ?? '').trim(),
		});
	}

	if (items.length === 0) {
		return {
			findings: [],
			stats: {
				fingerprints: 0,
				packs: 0,
				uniqueSha: 0,
				uniquePhash: 0,
				commonSha: 0,
				commonPhash: 0,
				rawMatches: 0,
				findings: 0,
				newFindings: 0,
			},
		};
	}

	const packSet = new Set(items.map(i => i.packId));

	// 1. Индекс по точному sha256 + отсев частых файлов
	const bySha = new Map();

	for (const item of items) {
		if (!item.sha256) continue;
		const list = bySha.get(item.sha256);
		if (list) list.push(item);
		else bySha.set(item.sha256, [item]);
	}

	const commonSha = new Set();

	for (const [sha, list] of bySha) {
		const distinctPacks = new Set(list.map(x => x.packId));
		if (distinctPacks.size >= commonLimit) {
			commonSha.add(sha);
		}
	}

	// 2. Группировка по уникальному phash64 + 4×16-битный Multi-Index Hashing
	// По принципу Дирихле: если Хемминг(a, b) <= 7, то хотя бы в одном из четырёх
	// 16-битных кусков отличается не более 1 бита (0 или 1 бит).
	const byPhash = new Map();

	for (const item of items) {
		if (isDegeneratePhash(item.phashU64)) {
			continue;
		}
		const list = byPhash.get(item.phashU64);
		if (list) list.push(item);
		else byPhash.set(item.phashU64, [item]);
	}

	const phashKeys = [...byPhash.keys()];
	const phashPackSets = phashKeys.map(k => new Set(byPhash.get(k).map(x => x.packId)));
	const commonPhashIdx = new Set();
	const tables = [new Map(), new Map(), new Map(), new Map()];

	phashKeys.forEach((u64, idx) => {
		if (phashPackSets[idx].size >= commonLimit) {
			commonPhashIdx.add(idx);
			return;
		}

		const chunks = hashChunks(u64);
		for (let b = 0; b < 4; b++) {
			const bucket = tables[b].get(chunks[b]);
			if (bucket) bucket.push(idx);
			else tables[b].set(chunks[b], [idx]);
		}
	});

	// Находим все пары уникальных pHash с расстоянием Хемминга <= maxHamming
	// и помечаем слишком «широкие» кластеры (суммарно >= commonLimit разных паков)
	const neighborPairs = []; // [idxA, idxB, dist]
	const clusterPacks = new Map(); // idx -> Set<packId> (окружение в радиусе maxHamming)

	if (maxHamming > 0) {
		for (let idx = 0; idx < phashKeys.length; idx++) {
			if (commonPhashIdx.has(idx)) continue;

			const u64 = phashKeys[idx];
			const chunks = hashChunks(u64);
			const candidates = new Set();

			for (let b = 0; b < 4; b++) {
				const base = chunks[b];
				const exactBucket = tables[b].get(base);
				if (exactBucket) {
					for (const otherIdx of exactBucket) {
						if (otherIdx > idx) candidates.add(otherIdx);
					}
				}

				// Перебор всех 16 однобитных соседей в каждом 16-битном куске
				if (maxHamming >= 4) {
					for (let bit = 0; bit < 16; bit++) {
						const nb = tables[b].get(base ^ (1 << bit));
						if (!nb) continue;
						for (const otherIdx of nb) {
							if (otherIdx > idx) candidates.add(otherIdx);
						}
					}
				}
			}

			for (const otherIdx of candidates) {
				const dist = hamming64(u64, phashKeys[otherIdx]);
				if (dist <= maxHamming) {
					neighborPairs.push([idx, otherIdx, dist]);

					const sA = clusterPacks.get(idx) ?? new Set(phashPackSets[idx]);
					for (const p of phashPackSets[otherIdx]) sA.add(p);
					clusterPacks.set(idx, sA);

					const sB = clusterPacks.get(otherIdx) ?? new Set(phashPackSets[otherIdx]);
					for (const p of phashPackSets[idx]) sB.add(p);
					clusterPacks.set(otherIdx, sB);
				}
			}
		}

		for (const [idx, pSet] of clusterPacks) {
			if (pSet.size >= commonLimit) {
				commonPhashIdx.add(idx);
			}
		}
	}

	// 3. Собираем направленные совпадения (thief -> donor) на уровне пар тем и уникальных вопросов.
	// Ключ пары тем: `${thiefId}:${tR}:${tT}->${donorId}:${dR}:${dT}`
	// Внутри каждой пары тем дедуплицируем по вопросу вора `${tR}:${tT}:${tQ}`, чтобы
	// 3 опорных кадра одного видеоролика НИКОГДА не дали кластер из 3 файлов!
	const themePairs = new Map();
	let rawMatches = 0;

	const recordMatch = (a, b, dist, matchKind) => {
		if (a.packId === b.packId) return;
		if (samePerson(a.meta, b.meta)) return;

		// Кто раньше — тот донор, второй — подозреваемый (если у подозреваемого нет иммунитета)
		let donor;
		let thief;

		if (earlier(a.meta, b.meta)) {
			donor = a;
			thief = b;
		} else if (earlier(b.meta, a.meta)) {
			donor = b;
			thief = a;
		} else {
			return;
		}

		if (thief.meta.immune) {
			return;
		}

		rawMatches++;
		const dark = !donor.meta.immune && inTheDark(donor.meta, thief.meta);
		const ansMatch = answersSimilar(thief.answerNorm, donor.answerNorm, {
			minLen: MEDIA_AUDIT_DEFAULTS.answerMinLen,
			minDice: MEDIA_AUDIT_DEFAULTS.answerMinDice,
		});

		const pairKey = `${thief.packId}:${thief.round}:${thief.theme}->${donor.packId}:${donor.round}:${donor.theme}`;
		let pair = themePairs.get(pairKey);

		if (!pair) {
			pair = {
				thiefId: thief.packId,
				thiefRound: thief.round,
				thiefTheme: thief.theme,
				donorId: donor.packId,
				donorRound: donor.round,
				donorTheme: donor.theme,
				thiefMeta: thief.meta,
				donorMeta: donor.meta,
				inDark: dark,
				byQuestion: new Map(),
			};
			themePairs.set(pairKey, pair);
		}

		const qKey = `${thief.round}:${thief.theme}:${thief.question}`;
		const prev = pair.byQuestion.get(qKey);

		// Для одного и того же вопроса сохраняем лучшее совпадение (сначала с ответом, затем меньший Хемминг)
		const better = !prev
			|| (ansMatch && !prev.ansMatch)
			|| (ansMatch === prev.ansMatch && dist < prev.dist);

		if (better) {
			pair.byQuestion.set(qKey, {
				thiefQuestion: thief.question,
				donorQuestion: donor.question,
				dist,
				matchKind,
				kind: thief.kind,
				ansMatch,
				thiefAnswer: thief.answerNorm,
				donorAnswer: donor.answerNorm,
				sha256: thief.sha256.slice(0, 12),
			});
		}
	};

	// 3a. Точные совпадения sha256 (ловит переименование даже для однородных картинок)
	for (const [sha, list] of bySha) {
		if (commonSha.has(sha) || list.length < 2) continue;

		for (let i = 0; i < list.length; i++) {
			for (let j = i + 1; j < list.length; j++) {
				recordMatch(list[i], list[j], 0, 'sha256');
			}
		}
	}

	// 3b. Точные совпадения phash64 (Хемминг = 0, но другой sha256 — пережатие/ресайз)
	for (let idx = 0; idx < phashKeys.length; idx++) {
		if (commonPhashIdx.has(idx)) continue;
		const list = byPhash.get(phashKeys[idx]);
		if (list.length < 2) continue;

		for (let i = 0; i < list.length; i++) {
			for (let j = i + 1; j < list.length; j++) {
				recordMatch(list[i], list[j], 0, list[i].sha256 === list[j].sha256 ? 'sha256' : 'phash');
			}
		}
	}

	// 3c. Близкие pHash (1 <= Хемминг <= maxHamming)
	for (const [idxA, idxB, dist] of neighborPairs) {
		if (commonPhashIdx.has(idxA) || commonPhashIdx.has(idxB)) continue;
		const listA = byPhash.get(phashKeys[idxA]);
		const listB = byPhash.get(phashKeys[idxB]);

		for (const a of listA) {
			for (const b of listB) {
				recordMatch(a, b, dist, 'phash');
			}
		}
	}

	// 4. Применяем два правила защиты от шума (раздел 17.4):
	//    — media_cluster: >= 3 уникальных вопроса совпало в паре тем (ловит и MUTE, и переписанные)
	//    — media_answer:  совпало >= 1 редкое медиа И совпал/близок answer_norm
	const findings = [];

	for (const pair of themePairs.values()) {
		const matched = [...pair.byQuestion.values()];
		// Дедуплицируем и по вопросу донора тоже, чтобы один и тот же кадр донора,
		// вставленный 3 раза в чужую тему, не выглядел кластером из 3 разных файлов
		const distinctDonorQuestions = new Set(matched.map(m => m.donorQuestion));
		const uniqueMediaCount = Math.min(matched.length, distinctDonorQuestions.size);
		const answerHits = matched.filter(m => m.ansMatch);

		let rule = null;

		if (uniqueMediaCount >= clusterMinQuestions) {
			rule = 'media_cluster';
		} else if (answerHits.length > 0) {
			rule = 'media_answer';
		} else {
			continue;
		}

		const relevant = rule === 'media_cluster' ? matched : answerHits;
		const minHamming = Math.min(...relevant.map(m => m.dist));
		const maxHam = Math.max(...relevant.map(m => m.dist));
		const alreadyExact = pair.thiefMeta.exactDonors.has(pair.donorId);

		findings.push({
			thiefId: pair.thiefId,
			thiefName: pair.thiefMeta.name,
			thiefRound: pair.thiefRound,
			thiefTheme: pair.thiefTheme,
			thiefThemeName: pair.thiefMeta.themeNames.get(`${pair.thiefRound}:${pair.thiefTheme}`) ?? '',
			donorId: pair.donorId,
			donorName: pair.donorMeta.name,
			donorRound: pair.donorRound,
			donorTheme: pair.donorTheme,
			donorThemeName: pair.donorMeta.themeNames.get(`${pair.donorRound}:${pair.donorTheme}`) ?? '',
			rule,
			matchedQuestions: relevant.length,
			minHamming,
			maxHamming: maxHam,
			alreadyExact,
			inDark: pair.inDark,
			samples: relevant.slice(0, 5).map(m => ({
				tq: m.thiefQuestion,
				dq: m.donorQuestion,
				dist: m.dist,
				kind: m.kind,
				via: m.matchKind,
				tAns: m.thiefAnswer,
				dAns: m.donorAnswer,
			})),
		});
	}

	findings.sort((a, b) => (Number(a.alreadyExact) - Number(b.alreadyExact))
		|| (b.matchedQuestions - a.matchedQuestions)
		|| (a.minHamming - b.minHamming)
		|| (a.thiefId - b.thiefId));

	const newFindings = findings.filter(f => !f.alreadyExact).length;

	return {
		findings,
		stats: {
			fingerprints: items.length,
			packs: packSet.size,
			uniqueSha: bySha.size,
			uniquePhash: byPhash.size,
			commonSha: commonSha.size,
			commonPhash: commonPhashIdx.size,
			rawMatches,
			findings: findings.length,
			newFindings,
		},
	};
}

/**
 * Прогнать М5а по всей таблице `media_fingerprints` в `data/moderation.db`
 * и записать результаты аудита в `data/embeddings.db:media_audit_findings`.
 */
export async function runMediaPlagiarismAudit({
	packIds = null,
	maxHamming = MEDIA_AUDIT_DEFAULTS.maxHamming,
	clusterMinQuestions = MEDIA_AUDIT_DEFAULTS.clusterMinQuestions,
	save = true,
	log = console.log,
} = {}) {
	const started = Date.now();
	const modDb = new DatabaseSync(MODERATION_DB_PATH, { readOnly: true });
	let rows;

	try {
		const cleanIds = Array.isArray(packIds) && packIds.length > 0
			? [...new Set(packIds.map(n => Math.trunc(Number(n))).filter(n => Number.isFinite(n) && n > 0))]
			: null;
		const where = cleanIds
			? `WHERE side = 'question' AND pack_id IN (${cleanIds.map(() => '?').join(',')})`
			: "WHERE side = 'question'";

		rows = modDb.prepare(`
			SELECT pack_id, round, theme, question, side, kind, frame_idx, sha256,
				CAST(phash64 AS TEXT) AS phash64, answer_norm
			FROM media_fingerprints
			${where}
		`).all(...(cleanIds ?? []));
	} finally {
		modDb.close();
	}

	const uniquePackIds = [...new Set(rows.map(r => r.pack_id))];

	if (uniquePackIds.length === 0) {
		log('[плагиат-медиа] в moderation.db нет отпечатков media_fingerprints (side=question).');
		return { findings: [], stats: { fingerprints: 0, packs: 0, findings: 0, newFindings: 0 } };
	}

	const { metas } = await loadAuditPackMetas({ packIds: uniquePackIds, pullRemote: false });
	const result = detectMediaPlagiarism(rows, metas, { maxHamming, clusterMinQuestions });

	if (save) {
		const auditStore = openAuditStore();
		try {
			auditStore.replaceMediaFindings(result.findings);
		} finally {
			auditStore.close();
		}
	}

	const sec = ((Date.now() - started) / 1000).toFixed(2);
	const s = result.stats;
	log(`[плагиат-медиа] готово за ${sec}с: ${s.fingerprints} отпечатков из ${s.packs} паков (уник. sha=${s.uniqueSha}, pHash=${s.uniquePhash}, общих мест sha=${s.commonSha}/pHash=${s.commonPhash})`);
	log(`[плагиат-медиа] находок: ${s.findings} (новых сверх exact: ${s.newFindings}, порог Хемминга <= ${maxHamming}, кластер >= ${clusterMinQuestions})`);

	for (const f of result.findings.slice(0, 15)) {
		const tag = f.alreadyExact ? 'exact' : 'NEW';
		const dark = f.inDark ? ' [окно]' : '';
		log(`  [${tag}/${f.rule}] #${f.thiefId} «${f.thiefName.slice(0, 28)}» (${f.thiefThemeName || `r${f.thiefRound}:t${f.thiefTheme}`}) ← #${f.donorId} «${f.donorName.slice(0, 28)}» (${f.donorThemeName || `r${f.donorRound}:t${f.donorTheme}`}) | вопр=${f.matchedQuestions}, H=${f.minHamming}..${f.maxHamming}${dark}`);
	}

	return result;
}
