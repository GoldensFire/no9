// Мост между локальной `data/embeddings.db` и Google Colab GPU-скриптом
// (`scripts/colab/semantic-embed-colab.py`) для шага М5б:
//   1. `exportTextsForColab`: выгружает уникальные содержательные вопросы
//      (исключая общие клише >= commonPacks паков) в компактный `.jsonl.gz`.
//   2. `importColabResults`: загружает обратно 100% точные GPU-пары `(hash_a, hash_b, cosine)`
//      и опциональные int8-векторы, применяет родные правила FirePacks (`samePerson`,
//      `earlier`, `immune`, `inTheDark`, `already_exact`, `maxQuestionFanout`) и
//      записывает кандидатов в `semantic_candidates` (`status = 'pending'`).
//
// Только Node (в cf/src/** не импортируется).

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { config } from '../config.js';
import { earlier, inTheDark, samePerson } from '../plagiarism.js';
import { openAuditStore } from './audit-store.js';
import { loadAuditPackMetas } from './context.js';
import { SEMANTIC_DEFAULTS } from './semantic-audit.js';
import { buildQuestionEmbedText } from './text-extract.js';

export const DEFAULT_COLAB_EXPORT = path.join(config.rootPath, 'data', 'colab-texts.jsonl.gz');

/**
 * Выгрузить дедуплицированные тексты из `data/embeddings.db` в `.jsonl.gz`
 * для отправки в Google Colab через `colab upload`.
 */
export async function exportTextsForColab({
	outPath = DEFAULT_COLAB_EXPORT,
	commonPacks = config.plagiarismCommonPacks ?? 5,
	packIds = null,
	log = console.log,
} = {}) {
	const store = openAuditStore();
	const started = Date.now();
	const commonLimit = Math.max(2, Number(commonPacks) || 5);

	try {
		const cleanIds = Array.isArray(packIds) && packIds.length > 0
			? [...new Set(packIds.map(n => Math.trunc(Number(n))).filter(n => Number.isFinite(n) && n > 0))]
			: null;
		const whereSql = cleanIds ? `WHERE pack_id IN (${cleanIds.map(() => '?').join(',')})` : '';

		const rows = store.db.prepare(`
			SELECT text_hash,
				MIN(text_clean) AS text_clean,
				MIN(answer) AS answer,
				COUNT(DISTINCT pack_id) AS pack_count
			FROM question_texts
			${whereSql}
			GROUP BY text_hash
		`).all(...(cleanIds ?? []));

		fs.mkdirSync(path.dirname(outPath), { recursive: true });
		const gzip = zlib.createGzip({ level: 6 });
		const out = fs.createWriteStream(outPath);
		gzip.pipe(out);

		let exported = 0;
		let skippedCommon = 0;

		for (const row of rows) {
			if (row.pack_count >= commonLimit) {
				skippedCommon++;
				continue;
			}
			const embedText = buildQuestionEmbedText(row.text_clean, row.answer);
			const line = JSON.stringify({ h: row.text_hash, t: embedText }) + '\n';
			if (!gzip.write(line)) {
				await new Promise(resolve => gzip.once('drain', resolve));
			}
			exported++;
		}

		await new Promise((resolve, reject) => {
			out.on('finish', resolve);
			out.on('error', reject);
			gzip.on('error', reject);
			gzip.end();
		});

		const sizeMb = (fs.statSync(outPath).size / 1e6).toFixed(2);
		const sec = ((Date.now() - started) / 1000).toFixed(1);
		log(`[colab-export] готово за ${sec}с: выгружено ${exported} уник. текстов (отсеяно общих >=${commonLimit} паков: ${skippedCommon}) → ${outPath} (${sizeMb} МБ)`);
		return { exported, skippedCommon, outPath, sizeMb: Number(sizeMb) };
	} finally {
		store.close();
	}
}

/**
 * Прочитать бинарный gzip `FPQ1` с int8-векторами от Colab-скрипта и записать
 * в `data/embeddings.db:text_vectors`.
 */
function importVectorsFile(store, vectorsPath, model, log) {
	if (!vectorsPath || !fs.existsSync(vectorsPath)) {
		return { imported: 0, dim: 0 };
	}

	const raw = vectorsPath.endsWith('.gz')
		? zlib.gunzipSync(fs.readFileSync(vectorsPath))
		: fs.readFileSync(vectorsPath);

	if (raw.length < 10 || raw.subarray(0, 4).toString('ascii') !== 'FPQ1') {
		throw new Error(`неверный формат файла векторов: ${vectorsPath}`);
	}

	const count = raw.readUInt32LE(4);
	const dim = raw.readUInt16LE(8);
	let offset = 10;

	const textByHash = new Map();
	for (const r of store.db.prepare('SELECT text_hash, MIN(text_clean) AS tc, MIN(answer) AS ans FROM question_texts GROUP BY text_hash').all()) {
		textByHash.set(r.text_hash, buildQuestionEmbedText(r.tc, r.ans));
	}

	const BATCH = 5000;
	let batch = [];
	let imported = 0;

	for (let i = 0; i < count; i++) {
		const hLen = raw.readUInt8(offset);
		offset += 1;
		const textHash = raw.subarray(offset, offset + hLen).toString('ascii');
		offset += hLen;
		const vec = new Uint8Array(raw.subarray(offset, offset + dim));
		offset += dim;

		batch.push({
			textHash,
			embedText: textByHash.get(textHash) ?? '',
			vec,
		});

		if (batch.length >= BATCH) {
			store.saveVectors(batch, { model, dim });
			imported += batch.length;
			batch = [];
		}
	}

	if (batch.length > 0) {
		store.saveVectors(batch, { model, dim });
		imported += batch.length;
	}

	log(`[colab-import] загружено векторов: ${imported} (${dim}d int8, модель ${model})`);
	return { imported, dim };
}

/**
 * Импортировать точные GPU-пары `hash_a\thash_b\tcosine` (и опциональные векторы)
 * из Colab в `data/embeddings.db:semantic_candidates` с применением всех родных
 * правил антиплагиата FirePacks.
 */
export async function importColabResults({
	pairsPath,
	vectorsPath = null,
	model = 'colab-embed',
	minCosine = SEMANTIC_DEFAULTS.minCosine,
	commonPacks = config.plagiarismCommonPacks ?? 5,
	maxQuestionFanout = SEMANTIC_DEFAULTS.maxQuestionFanout,
	packIds = null,
	log = console.log,
} = {}) {
	if (!pairsPath || !fs.existsSync(pairsPath)) {
		throw new Error(`файл пар от Colab не найден: ${pairsPath}`);
	}

	const started = Date.now();
	const store = openAuditStore();

	try {
		const vecStats = importVectorsFile(store, vectorsPath, model, log);

		const qRows = store.db.prepare(`
			SELECT pack_id, round, theme, question, exact_fp, text_hash
			FROM question_texts
		`).all();

		if (qRows.length === 0) {
			log('[colab-import] в question_texts нет вопросов.');
			return { candidates: 0, newCandidates: 0, ...vecStats };
		}

		const focusIds = Array.isArray(packIds) && packIds.length > 0
			? new Set(packIds.map(n => Math.trunc(Number(n))).filter(n => Number.isFinite(n) && n > 0))
			: null;

		const allPackIds = [...new Set(qRows.map(r => r.pack_id))];
		const { metas } = await loadAuditPackMetas({ packIds: allPackIds, pullRemote: false });

		const byHash = new Map();
		for (const row of qRows) {
			if (!metas.has(row.pack_id)) continue;
			let grp = byHash.get(row.text_hash);
			if (!grp) {
				grp = { hash: row.text_hash, rows: [], packs: new Set() };
				byHash.set(row.text_hash, grp);
			}
			grp.rows.push(row);
			grp.packs.add(row.pack_id);
		}

		const commonLimit = Math.max(2, Number(commonPacks) || 5);
		let skippedCommon = 0;
		for (const [hash, grp] of byHash) {
			if (grp.packs.size >= commonLimit) {
				byHash.delete(hash);
				skippedCommon++;
			}
		}

		// Читаем точные пары из gzip/plain TSV
		const inputStream = pairsPath.endsWith('.gz')
			? fs.createReadStream(pairsPath).pipe(zlib.createGunzip())
			: fs.createReadStream(pairsPath);
		const rl = readline.createInterface({ input: inputStream, crlfDelay: Infinity });

		const rawPairs = [];
		let readLines = 0;
		for await (const line of rl) {
			if (!line) continue;
			const parts = line.split('\t');
			if (parts.length < 3) continue;
			readLines++;
			const cos = Number(parts[2]);
			if (!Number.isFinite(cos) || cos < minCosine) continue;
			const ha = parts[0];
			const hb = parts[1];
			if (!byHash.has(ha) || !byHash.has(hb)) continue;
			rawPairs.push([ha, hb, cos]);
		}

		// Добавляем пары с одинаковым text_hash в разных паках (cos = 1.0)
		for (const [hash, grp] of byHash) {
			if (grp.packs.size >= 2) {
				rawPairs.push([hash, hash, 1.0]);
			}
		}

		// Защита от «шаблонного взрыва» (maxQuestionFanout)
		const hashNeighborPacks = new Map();
		for (const [ha, hb] of rawPairs) {
			if (ha === hb) continue;
			const gA = byHash.get(ha);
			const gB = byHash.get(hb);
			const sA = hashNeighborPacks.get(ha) ?? new Set(gA.packs);
			for (const p of gB.packs) sA.add(p);
			hashNeighborPacks.set(ha, sA);

			const sB = hashNeighborPacks.get(hb) ?? new Set(gB.packs);
			for (const p of gA.packs) sB.add(p);
			hashNeighborPacks.set(hb, sB);
		}

		const candidateMap = new Map();
		let skippedExact = 0;
		let skippedFanout = 0;

		for (const [ha, hb, cos] of rawPairs) {
			if (ha !== hb) {
				if ((hashNeighborPacks.get(ha)?.size ?? 0) > maxQuestionFanout
					|| (hashNeighborPacks.get(hb)?.size ?? 0) > maxQuestionFanout) {
					skippedFanout++;
					continue;
				}
			}

			const rowsA = byHash.get(ha).rows;
			const rowsB = byHash.get(hb).rows;

			for (let a = 0; a < rowsA.length; a++) {
				const startB = ha === hb ? a + 1 : 0;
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
						donor = qa; donorMeta = metaA; thief = qb; thiefMeta = metaB;
					} else if (earlier(metaB, metaA)) {
						donor = qb; donorMeta = metaB; thief = qa; thiefMeta = metaA;
					} else {
						continue;
					}

					if (thiefMeta.immune) continue;

					const alreadyExact = Boolean(thief.exact_fp && donor.exact_fp && thief.exact_fp === donor.exact_fp);
					if (alreadyExact) skippedExact++;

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
		// Сохраняем пачками по 10 000, чтобы не держать гигантскую транзакцию
		const CHUNK = 10_000;
		for (let i = 0; i < candidates.length; i += CHUNK) {
			store.saveSemanticCandidates(candidates.slice(i, i + CHUNK), model);
		}

		const newCandidates = candidates.filter(c => !c.alreadyExact).length;
		const sec = ((Date.now() - started) / 1000).toFixed(1);
		log(`[colab-import] готово за ${sec}с: прочитано ${readLines} GPU-пар, отсеяно общих=${skippedCommon} / веер=${skippedFanout}, сохранено кандидатов=${candidates.length} (новых сверх exact=${newCandidates}, exact=${skippedExact}, cos >= ${minCosine}, модель=${model})`);
		return { candidates: candidates.length, newCandidates, readLines, ...vecStats };
	} finally {
		store.close();
	}
}
