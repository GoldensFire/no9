// Шаг М5б: семантический антиплагиат текстовых вопросов (nsfw-moderation.md,
// раздел 17.4 — ступени 2 и 3):
//   1. `embed`: батчи уникальных текстовых вопросов (`text_hash`) через
//      `gemini-embedding-2` (256-dim int8 → `data/embeddings.db:text_vectors`)
//      с учётом реальных лимитов Free Tier (100 элементов/мин, 30K TPM, 1K RPD).
//   2. `candidates`: поиск пар вопросов между разными паками с `cosine >= 0.90`
//      (точный блочный проход при U <= 12 000 уникальных текстов, 16-табличный
//      10-битный SimHash LSH выше этого порога). Исключаются свои паки (`samePerson`),
//      иммунитет, общие места (`>= plagiarismCommonPacks`) и точные дубли (`exact_fp`).
//   3. `verify`: обязательная LLM-верификация пар-кандидатов батчами по 20 пар
//      через `POST /v1beta/decisions` (`gemini-decision-2`, `type: "noul"`,
//      порог подтверждения `>= 0.90`). Автоприговор по одним эмбеддингам запрещён!
//   4. `report`: сводный отчёт аудита (М5а `media_phash` + М5б `semantic_verified`)
//      с выгрузкой в Markdown для ручной проверки первых 100 находок.
//
// Только Node (в cf/src/** не импортируется).

import fs from 'node:fs';
import { config } from '../config.js';
import { DECISION_MODEL, callDecisions, isDecisionDead } from '../gemini/decisions.js';
import {
	DEFAULT_EMBEDDING_DIM, EMBEDDING_MODEL, embedItems, isEmbeddingDead,
} from '../gemini/embeddings.js';
import { sleep } from '../gemini/transport.js';
import { earlier, inTheDark, samePerson } from '../plagiarism.js';
import { openAuditStore } from './audit-store.js';
import { loadAuditPackMetas } from './context.js';
import { buildQuestionEmbedText } from './text-extract.js';

export const SEMANTIC_DEFAULTS = {
	model: EMBEDDING_MODEL,
	dim: DEFAULT_EMBEDDING_DIM,
	embedBatchSize: 50,
	maxBatchChars: 45_000,
	minCosine: 0.90,
	exactScanLimit: 12_000,
	lshTables: 16,
	lshBits: 10,
	maxQuestionFanout: 10,
	verifyBatchSize: 20,
	verifyThreshold: 0.90,
	borderlineThreshold: 0.50,
};

function resolveKey(keyMode = 'auto') {
	if (keyMode === 'mod') return config.geminiModKey;
	if (keyMode === 'main') return config.geminiKey;
	return config.geminiKey || config.geminiModKey;
}

/**
 * Посчитать `gemini-embedding-2` (int8, 256d) для всех неразмеченных уникальных
 * текстовых вопросов в `data/embeddings.db`.
 */
export async function runEmbedQuestions({
	model = SEMANTIC_DEFAULTS.model,
	dim = SEMANTIC_DEFAULTS.dim,
	packIds = null,
	limit = 0,
	minutes = 0,
	batchSize = SEMANTIC_DEFAULTS.embedBatchSize,
	keyMode = 'auto',
	log = console.log,
} = {}) {
	const apiKey = resolveKey(keyMode);

	if (!apiKey) {
		throw new Error('нет ключа Gemini для расчёта эмбеддингов');
	}

	const store = openAuditStore();
	const started = Date.now();
	const deadline = minutes > 0 ? started + minutes * 60_000 : Infinity;

	try {
		const todo = store.getUnembeddedTexts({ model, packIds, limit });

		if (todo.length === 0) {
			log(`[плагиат-эмбед] все уникальные вопросы уже имеют векторы (${model}).`);
			return { embedded: 0, requests: 0, remaining: 0 };
		}

		log(`[плагиат-эмбед] старт: ${todo.length} уникальных текстов, модель ${model} (${dim}d int8)`);

		const cleanBatch = Math.max(1, Math.min(100, Number(batchSize) || 50));
		let embedded = 0;
		let requests = 0;
		let stoppedBy = null;

		for (let i = 0; i < todo.length; ) {
			if (Date.now() >= deadline) {
				stoppedBy = 'timeout';
				break;
			}

			if (isEmbeddingDead(model, apiKey)) {
				stoppedBy = 'quota';
				break;
			}

			const slice = [];
			let batchChars = 0;

			while (i + slice.length < todo.length && slice.length < cleanBatch) {
				const row = todo[i + slice.length];
				const embedText = buildQuestionEmbedText(row.text_clean, row.answer);

				if (slice.length > 0 && batchChars + embedText.length > SEMANTIC_DEFAULTS.maxBatchChars) {
					break;
				}

				slice.push({ textHash: row.text_hash, embedText });
				batchChars += embedText.length;
			}

			const reqStarted = Date.now();
			requests++;
			const res = await embedItems(
				slice.map(s => s.embedText),
				{ model, dim, taskType: 'SEMANTIC_SIMILARITY', apiKey, quantize: true },
			);

			if (res.quota) {
				stoppedBy = 'quota';
				log(`[плагиат-эмбед] суточная квота исчерпана на ${embedded}/${todo.length}: ${res.error}`);
				break;
			}

			if (res.error || !res.vectors) {
				stoppedBy = 'error';
				log(`[плагиат-эмбед] ошибка на пачке ${embedded}/${todo.length}: ${res.error}`);
				break;
			}

			store.saveVectors(
				slice.map((item, idx) => ({
					textHash: item.textHash,
					embedText: item.embedText,
					vec: res.vectors[idx],
				})),
				{ model, dim },
			);

			i += slice.length;
			embedded += slice.length;
			log(`  [эмбед] ${embedded}/${todo.length} (+${slice.length}, ${res.ms} мс)`);

			// Free Tier: каждый элемент batchEmbedContents считается в 100 RPM и 30K TPM
			if (i < todo.length) {
				const reqMs = Date.now() - reqStarted;
				const pacingMs = Math.max(slice.length * 620, Math.ceil(batchChars * 0.95)) + 1_200;
				const waitMs = pacingMs - reqMs;

				if (waitMs > 0) {
					if (Date.now() + waitMs >= deadline) {
						stoppedBy = 'timeout';
						break;
					}
					await sleep(waitMs);
				}
			}
		}

		const sec = ((Date.now() - started) / 1000).toFixed(1);
		const remaining = Math.max(0, todo.length - embedded);
		log(`[плагиат-эмбед] готово за ${sec}с: получено ${embedded}, запросов ${requests}, осталось ${remaining}${stoppedBy ? ` [${stoppedBy}]` : ''}`);
		return { embedded, requests, remaining, stoppedBy };
	} finally {
		store.close();
	}
}

/** Детерминированный ГПСЧ (Mulberry32) для воспроизводимых гиперплоскостей SimHash LSH. */
function mulberry32(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Быстрое косинусное сходство двух строк плоского `Int8Array` по предвычисленным нормам. */
function flatCosine(mat, norms, dim, i, j) {
	const offA = i * dim;
	const offB = j * dim;
	let dot = 0;

	for (let k = 0; k < dim; k++) {
		dot += mat[offA + k] * mat[offB + k];
	}

	const denom = norms[i] * norms[j];
	return denom > 0 ? dot / denom : 0;
}

/**
 * Найти все пары уникальных векторов `(i, j)` с `cosine >= minCosine`.
 * До 12 000 векторов — точный перебор по плоскому Int8Array (100 % полнота);
 * выше — 16-табличный 10-битный SimHash LSH (~98 % полнота при cosine >= 0.90).
 */
export function findSimilarVectorPairs(mat, norms, count, dim, minCosine = SEMANTIC_DEFAULTS.minCosine) {
	const pairs = [];

	if (count < 2) {
		return pairs;
	}

	if (count <= SEMANTIC_DEFAULTS.exactScanLimit) {
		for (let i = 0; i < count; i++) {
			const offA = i * dim;
			const normA = norms[i];
			if (normA <= 0) continue;

			for (let j = i + 1; j < count; j++) {
				const normB = norms[j];
				if (normB <= 0) continue;

				const offB = j * dim;
				let dot = 0;

				for (let k = 0; k < dim; k++) {
					dot += mat[offA + k] * mat[offB + k];
				}

				const cos = dot / (normA * normB);
				if (cos >= minCosine) {
					pairs.push([i, j, cos]);
				}
			}
		}

		return pairs;
	}

	// SimHash LSH для больших баз (десятки и сотни тысяч уникальных вопросов)
	const tablesCount = SEMANTIC_DEFAULTS.lshTables;
	const bits = SEMANTIC_DEFAULTS.lshBits;
	const rand = mulberry32(20261217);
	const planes = new Float32Array(tablesCount * bits * dim);

	for (let i = 0; i < planes.length; i++) {
		// Box-Muller (приблизительно нормальное распределение через сумму 3 равномерных — быстро и изотропно)
		planes[i] = (rand() + rand() + rand() - 1.5);
	}

	const tables = Array.from({ length: tablesCount }, () => new Map());

	for (let idx = 0; idx < count; idx++) {
		const off = idx * dim;

		for (let t = 0; t < tablesCount; t++) {
			let sig = 0;
			const tBase = t * bits * dim;

			for (let b = 0; b < bits; b++) {
				const pBase = tBase + b * dim;
				let dot = 0;

				for (let k = 0; k < dim; k++) {
					dot += mat[off + k] * planes[pBase + k];
				}

				if (dot >= 0) {
					sig |= (1 << b);
				}
			}

			const bucket = tables[t].get(sig);
			if (bucket) bucket.push(idx);
			else tables[t].set(sig, [idx]);
		}
	}

	const seenPairs = new Set();

	for (let t = 0; t < tablesCount; t++) {
		for (const bucket of tables[t].values()) {
			if (bucket.length < 2 || bucket.length > 2500) {
				continue;
			}

			for (let a = 0; a < bucket.length; a++) {
				const i = bucket[a];
				for (let b = a + 1; b < bucket.length; b++) {
					const j = bucket[b];
					const lo = i < j ? i : j;
					const hi = i < j ? j : i;
					const key = lo * count + hi;

					if (seenPairs.has(key)) continue;
					seenPairs.add(key);

					const cos = flatCosine(mat, norms, dim, lo, hi);
					if (cos >= minCosine) {
						pairs.push([lo, hi, cos]);
					}
				}
			}
		}
	}

	return pairs;
}

/**
 * Найти семантические пары-кандидаты (`cosine >= 0.90`) между разными паками
 * и сложить их в `semantic_candidates` (`status = 'pending'`) для обязательной
 * LLM-верификации.
 */
export async function runFindSemanticCandidates({
	model = SEMANTIC_DEFAULTS.model,
	dim = SEMANTIC_DEFAULTS.dim,
	minCosine = SEMANTIC_DEFAULTS.minCosine,
	commonPacks = config.plagiarismCommonPacks ?? 5,
	packIds = null,
	log = console.log,
} = {}) {
	const started = Date.now();
	const store = openAuditStore();

	try {
		const qRows = store.db.prepare(`
			SELECT qt.pack_id, qt.round, qt.theme, qt.question, qt.exact_fp, qt.text_hash, tv.vec
			FROM question_texts qt
			JOIN text_vectors tv ON tv.text_hash = qt.text_hash AND tv.model = ?
			WHERE tv.dim = ?
		`).all(model, dim);

		if (qRows.length === 0) {
			log(`[плагиат-кандидаты] нет векторов модели ${model} в embeddings.db.`);
			return { candidates: 0, newCandidates: 0, uniqueVectors: 0 };
		}

		const focusIds = Array.isArray(packIds) && packIds.length > 0
			? new Set(packIds.map(n => Math.trunc(Number(n))).filter(n => Number.isFinite(n) && n > 0))
			: null;

		const allPackIds = [...new Set(qRows.map(r => r.pack_id))];
		const { metas } = await loadAuditPackMetas({ packIds: allPackIds, pullRemote: false });

		// Группируем вопросы по text_hash, отбрасываем общие места (>= commonPacks паков)
		const byHash = new Map();

		for (const row of qRows) {
			if (!metas.has(row.pack_id)) continue;
			let grp = byHash.get(row.text_hash);

			if (!grp) {
				grp = { hash: row.text_hash, vec: row.vec, rows: [], packs: new Set() };
				byHash.set(row.text_hash, grp);
			}

			grp.rows.push(row);
			grp.packs.add(row.pack_id);
		}

		const commonLimit = Math.max(2, Number(commonPacks) || 5);
		const uniqueGroups = [];
		let skippedCommon = 0;

		for (const grp of byHash.values()) {
			if (grp.packs.size >= commonLimit) {
				skippedCommon++;
				continue;
			}
			uniqueGroups.push(grp);
		}

		// Собираем плоскую матрицу Int8Array и нормы
		const count = uniqueGroups.length;
		const mat = new Int8Array(count * dim);
		const norms = new Float32Array(count);

		for (let i = 0; i < count; i++) {
			const raw = uniqueGroups[i].vec;
			const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
			const off = i * dim;
			let sq = 0;

			for (let k = 0; k < dim; k++) {
				const v = bytes[k] > 127 ? bytes[k] - 256 : bytes[k];
				mat[off + k] = v;
				sq += v * v;
			}

			norms[i] = Math.sqrt(sq);
		}

		const vecPairs = findSimilarVectorPairs(mat, norms, count, dim, minCosine);

		// Добавляем пары с ОДИНАКОВЫМ text_hash в разных паках (cosine = 1.0) —
		// это переименованные/очищенные от приписок вопросы, которые exact_fp мог упустить
		for (let i = 0; i < count; i++) {
			if (uniqueGroups[i].packs.size >= 2) {
				vecPairs.push([i, i, 1.0]);
			}
		}

		// Защита от «шаблонного взрыва»: если один text_hash попал в пары с >10 разными паками,
		// это слишком общий вопрос/шаблон
		const hashNeighborPacks = new Map();

		for (const [i, j] of vecPairs) {
			if (i === j) continue;
			const sI = hashNeighborPacks.get(i) ?? new Set(uniqueGroups[i].packs);
			for (const p of uniqueGroups[j].packs) sI.add(p);
			hashNeighborPacks.set(i, sI);

			const sJ = hashNeighborPacks.get(j) ?? new Set(uniqueGroups[j].packs);
			for (const p of uniqueGroups[i].packs) sJ.add(p);
			hashNeighborPacks.set(j, sJ);
		}

		const candidateMap = new Map();
		let skippedExact = 0;
		let skippedFanout = 0;

		for (const [i, j, cos] of vecPairs) {
			if (i !== j) {
				if ((hashNeighborPacks.get(i)?.size ?? 0) > SEMANTIC_DEFAULTS.maxQuestionFanout
					|| (hashNeighborPacks.get(j)?.size ?? 0) > SEMANTIC_DEFAULTS.maxQuestionFanout) {
					skippedFanout++;
					continue;
				}
			}

			const rowsA = uniqueGroups[i].rows;
			const rowsB = uniqueGroups[j].rows;

			for (let a = 0; a < rowsA.length; a++) {
				const startB = i === j ? a + 1 : 0;

				for (let b = startB; b < rowsB.length; b++) {
					const qa = rowsA[a];
					const qb = rowsB[b];

					if (qa.pack_id === qb.pack_id) continue;
					if (focusIds && !focusIds.has(qa.pack_id) && !focusIds.has(qb.pack_id)) continue;

					const metaA = metas.get(qa.pack_id);
					const metaB = metas.get(qb.pack_id);
					if (!metaA || !metaB || samePerson(metaA, metaB)) continue;

					let donor;
					let thief;
					let donorMeta;
					let thiefMeta;

					if (earlier(metaA, metaB)) {
						donor = qa;
						donorMeta = metaA;
						thief = qb;
						thiefMeta = metaB;
					} else if (earlier(metaB, metaA)) {
						donor = qb;
						donorMeta = metaB;
						thief = qa;
						thiefMeta = metaA;
					} else {
						continue;
					}

					if (thiefMeta.immune) continue;

					const alreadyExact = Boolean(thief.exact_fp && donor.exact_fp && thief.exact_fp === donor.exact_fp);
					if (alreadyExact) {
						skippedExact++;
					}

					const key = `${thief.pack_id}:${thief.round}:${thief.theme}:${thief.question}->${donor.pack_id}:${donor.round}:${donor.theme}:${donor.question}`;
					const prev = candidateMap.get(key);
					const roundedCos = Math.round(cos * 10000) / 10000;

					if (!prev || roundedCos > prev.cosine) {
						candidateMap.set(key, {
							thiefId: thief.pack_id,
							thiefRound: thief.round,
							thiefTheme: thief.theme,
							thiefQuestion: thief.question,
							donorId: donor.pack_id,
							donorRound: donor.round,
							donorTheme: donor.theme,
							donorQuestion: donor.question,
							cosine: roundedCos,
							alreadyExact,
							inDark: !donorMeta.immune && inTheDark(donorMeta, thiefMeta),
						});
					}
				}
			}
		}

		const candidates = [...candidateMap.values()];
		store.saveSemanticCandidates(candidates, model);

		const newCandidates = candidates.filter(c => !c.alreadyExact).length;
		const sec = ((Date.now() - started) / 1000).toFixed(2);
		log(`[плагиат-кандидаты] готово за ${sec}с: ${count} уник. векторов (отсеяно общих=${skippedCommon}, шаблон-веер=${skippedFanout}), найдено пар ${candidates.length} (новых сверх exact=${newCandidates}, exact=${skippedExact}, порог cos >= ${minCosine})`);
		return { candidates: candidates.length, newCandidates, uniqueVectors: count };
	} finally {
		store.close();
	}
}

/** Аккуратно вытащить вероятность `P(да)` из ответа `gemini-decision-2` (`noul` или `choice`). */
function parseNoulTrueProb(ans) {
	if (!ans || typeof ans !== 'object') {
		return 0;
	}

	if (typeof ans.probabilities?.yes === 'number') {
		return ans.probabilities.yes;
	}

	if (typeof ans.probabilities?.same === 'number') {
		return ans.probabilities.same;
	}

	if (typeof ans.noul === 'boolean') {
		const conf = Number(ans.confidence);
		if (Number.isFinite(conf)) {
			return ans.noul ? conf : 1 - conf;
		}
		return ans.noul ? 1 : 0;
	}

	if (typeof ans.noul === 'number' && Number.isFinite(ans.noul)) {
		return ans.noul;
	}

	return Number(ans.confidence) || 0;
}

/**
 * Обязательная LLM-верификация пар-кандидатов через `gemini-decision-2` (`type: 'noul'`).
 * Автоприговор по одним эмбеддингам запрещён (раздел 17.4).
 */
export async function runVerifySemanticCandidates({
	packIds = null,
	limit = 0,
	minutes = 0,
	threshold = SEMANTIC_DEFAULTS.verifyThreshold,
	batchSize = SEMANTIC_DEFAULTS.verifyBatchSize,
	keyMode = 'auto',
	log = console.log,
} = {}) {
	const apiKey = resolveKey(keyMode);

	if (!apiKey) {
		throw new Error('нет ключа Gemini для верификации пар плагиата');
	}

	const store = openAuditStore();
	const started = Date.now();
	const deadline = minutes > 0 ? started + minutes * 60_000 : Infinity;

	try {
		const pending = store.getPendingCandidates({ packIds, limit, includeExact: false });

		if (pending.length === 0) {
			log('[плагиат-вериф] нет неподтверждённых новых пар-кандидатов.');
			return { verified: 0, borderline: 0, rejected: 0, requests: 0 };
		}

		log(`[плагиат-вериф] старт: ${pending.length} пар-кандидатов, модель ${DECISION_MODEL}, порог p >= ${threshold}`);

		const totals = { verified: 0, borderline: 0, rejected: 0, requests: 0, tokens: 0 };
		const size = Math.max(1, Math.min(40, Number(batchSize) || 20));

		for (let i = 0; i < pending.length; i += size) {
			if (Date.now() >= deadline) {
				log('[плагиат-вериф] время запуска вышло — завершаюсь штатно.');
				break;
			}

			if (isDecisionDead(DECISION_MODEL, apiKey)) {
				log('[плагиат-вериф] суточная квота Decisions API исчерпана — завершаюсь штатно.');
				break;
			}

			const slice = pending.slice(i, i + size);
			const lines = [
				'Ты проверяешь пары вопросов из разных паков викторины «Своя игра» на плагиат (копирование или перефразировку).',
				'Ответь ДА (true), если Вопрос А и Вопрос Б — это ОДИН И ТОТ ЖЕ скопированный, перефразированный или переведённый вопрос (спрашивают тот же конкретный факт/загадку с тем же ответом).',
				'Ответь НЕТ (false), если это два РАЗНЫХ вопроса на одну тему или про одно произведение/персонажа (разные факты или разные ответы), либо банальный общеизвестный шаблон.',
				'',
			];
			const questions = {};

			slice.forEach((pair, idx) => {
				const n = idx + 1;
				lines.push(`Пара ${n}:`);
				lines.push(`  А [тема «${pair.donor_theme_name}»]: ${pair.donor_text.slice(0, 320)} | Ответ А: ${pair.donor_answer.slice(0, 140)}`);
				lines.push(`  Б [тема «${pair.thief_theme_name}»]: ${pair.thief_text.slice(0, 320)} | Ответ Б: ${pair.thief_answer.slice(0, 140)}`);
				questions[`p${n}`] = {
					type: 'noul',
					instructions: `Пара ${n}: являются ли Вопрос А и Вопрос Б одним и тем же скопированным или перефразированным вопросом?`,
				};
			});

			totals.requests++;
			const res = await callDecisions(DECISION_MODEL, {
				input: [{ type: 'text', text: lines.join('\n') }],
				questions,
			}, { apiKey });

			totals.tokens += Number(res.usage?.promptTokenCount ?? res.usage?.totalTokenCount ?? 0);

			if (res.quota) {
				log('[плагиат-вериф] квота исчерпана — завершаюсь штатно.');
				break;
			}

			if (res.blocked || res.error || !res.value) {
				log(`  [вериф] пропуск пачки ${i}/${pending.length}: ${res.blocked ?? res.error ?? 'пустой ответ'}`);
				continue;
			}

			const updates = [];

			slice.forEach((pair, idx) => {
				const ans = res.value[`p${idx + 1}`];
				const prob = Math.round(parseNoulTrueProb(ans) * 10000) / 10000;
				let status = 'rejected';

				if (prob >= threshold) {
					status = 'verified';
					totals.verified++;
				} else if (prob >= SEMANTIC_DEFAULTS.borderlineThreshold) {
					status = 'borderline';
					totals.borderline++;
				} else {
					totals.rejected++;
				}

				updates.push({
					...pair,
					status,
					prob,
					reason: `cos=${Number(pair.cosine).toFixed(3)}, p=${prob.toFixed(3)}`,
				});
			});

			store.saveVerificationResults(updates);
			log(`  [вериф] ${Math.min(i + slice.length, pending.length)}/${pending.length}: verified=${totals.verified}, borderline=${totals.borderline}, rejected=${totals.rejected} (${res.ms} мс)`);
		}

		const sec = ((Date.now() - started) / 1000).toFixed(1);
		log(`[плагиат-вериф] готово за ${sec}с: подтверждено ${totals.verified}, пограничных ${totals.borderline}, отклонено ${totals.rejected}, запросов ${totals.requests}`);
		return totals;
	} finally {
		store.close();
	}
}

/**
 * Сводный отчёт аудита антиплагиата (М5а `media_phash` + М5б `semantic_verified`)
 * с опциональной записью в Markdown (`--out=...`) для ручной проверки первых 100 находок.
 */
export async function runAuditReport({ limit = 100, outPath = null, log = console.log } = {}) {
	const store = openAuditStore();

	try {
		const st = store.statusReport();
		const mediaRows = store.db.prepare(`
			SELECT * FROM media_audit_findings
			ORDER BY already_exact ASC, matched_questions DESC, min_hamming ASC
			LIMIT ?
		`).all(limit);

		const semRows = store.db.prepare(`
			SELECT sc.*,
				qt1.theme_name AS thief_theme_name, qt1.text AS thief_text, qt1.answer AS thief_answer,
				qt2.theme_name AS donor_theme_name, qt2.text AS donor_text, qt2.answer AS donor_answer
			FROM semantic_candidates sc
			JOIN question_texts qt1
				ON qt1.pack_id = sc.thief_id AND qt1.round = sc.thief_round
				AND qt1.theme = sc.thief_theme AND qt1.question = sc.thief_question
			JOIN question_texts qt2
				ON qt2.pack_id = sc.donor_id AND qt2.round = sc.donor_round
				AND qt2.theme = sc.donor_theme AND qt2.question = sc.donor_question
			WHERE sc.status IN ('verified', 'borderline')
			ORDER BY CASE sc.status WHEN 'verified' THEN 0 ELSE 1 END, sc.decision_prob DESC, sc.cosine DESC
			LIMIT ?
		`).all(limit);

		const allIds = new Set();
		for (const r of mediaRows) {
			allIds.add(r.thief_id);
			allIds.add(r.donor_id);
		}
		for (const r of semRows) {
			allIds.add(r.thief_id);
			allIds.add(r.donor_id);
		}

		const { metas } = allIds.size > 0
			? await loadAuditPackMetas({ packIds: [...allIds], pullRemote: false })
			: { metas: new Map() };
		const nameOf = id => metas.get(id)?.name ?? `#${id}`;

		const lines = [];
		lines.push('# Аудит антиплагиата (шаг М5)');
		lines.push('');
		lines.push(`- Разобрано паков (текст): **${st.extractedPacks}**, содержательных вопросов: **${st.keptQuestions}** (уник. хешей: **${st.uniqueHashes}**)`);
		lines.push(`- Векторы: ${st.vectorsByModel.map(r => `${r.model}=${r.c}`).join(', ') || 'нет'}`);
		lines.push(`- Семантические пары: ${st.semByStatus.map(r => `${r.status}=${r.c}`).join(', ') || 'нет'}`);
		lines.push(`- Медиа-находки (М5а): ${st.mediaByRule.map(r => `${r.rule}(${r.already_exact ? 'exact' : 'new'})=${r.c}`).join(', ') || 'нет'}`);
		lines.push('');

		if (mediaRows.length > 0) {
			lines.push(`## М5а — Локальный медиа-плагиат (топ ${mediaRows.length})`);
			lines.push('');
			lines.push('| Тип | Новый? | Вор (пак / тема) | Донор (пак / тема) | Вопр. | Хемминг |');
			lines.push('|---|---|---|---|---|---|');

			for (const r of mediaRows) {
				const tag = r.already_exact ? 'exact' : '**NEW**';
				const tName = r.thief_theme_name || `r${r.thief_round}:t${r.thief_theme}`;
				const dName = r.donor_theme_name || `r${r.donor_round}:t${r.donor_theme}`;
				lines.push(`| ${r.rule} | ${tag} | #${r.thief_id} ${nameOf(r.thief_id).slice(0, 32)} / ${tName.slice(0, 28)} | #${r.donor_id} ${nameOf(r.donor_id).slice(0, 32)} / ${dName.slice(0, 28)} | ${r.matched_questions} | ${r.min_hamming}..${r.max_hamming} |`);
			}
			lines.push('');
		}

		if (semRows.length > 0) {
			lines.push(`## М5б — Семантический плагиат текста (топ ${semRows.length})`);
			lines.push('');
			lines.push('| Статус | cos | p(dec2) | Вор → Донор | Вопрос вора / Вопрос донора |');
			lines.push('|---|---|---|---|---|');

			for (const r of semRows) {
				const q1 = `${r.thief_text.slice(0, 90)} [${r.thief_answer.slice(0, 40)}]`.replace(/\|/g, '/').replace(/\s+/g, ' ');
				const q2 = `${r.donor_text.slice(0, 90)} [${r.donor_answer.slice(0, 40)}]`.replace(/\|/g, '/').replace(/\s+/g, ' ');
				lines.push(`| ${r.status} | ${Number(r.cosine).toFixed(3)} | ${r.decision_prob == null ? '—' : Number(r.decision_prob).toFixed(3)} | #${r.thief_id} → #${r.donor_id} | ${q1} ⇔ ${q2} |`);
			}
			lines.push('');
		}

		const reportText = lines.join('\n');

		if (outPath) {
			fs.writeFileSync(outPath, reportText, 'utf8');
			log(`[плагиат-отчёт] записан в ${outPath}`);
		} else {
			log(reportText);
		}

		return { status: st, mediaCount: mediaRows.length, semanticCount: semRows.length };
	} finally {
		store.close();
	}
}
