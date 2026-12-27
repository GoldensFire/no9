// Расчёт и инкрементальное обновление семантических эмбеддингов паков
// (gemini-embedding-2, 256-dim int8 ≈ 3,8 МБ на всю базу) в таблице SQLite `pack_embeddings`.
//
// Запуск вручную:
//   node --no-warnings scripts/build-embeddings.js [--db=path] [--packs=1,2,3] [--limit=500] [--batch=100] [--minutes=10] [--force]
//
// Также вызывается автоматически из scripts/nightly.js перед build-neighbors.js.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { hasGemini } from '../src/gemini/api.js';
import { isTransportError } from '../src/gemini/transport.js';
import {
	EMBEDDING_DIM, EMBEDDING_MODEL, buildEmbeddingText, embedBatch, embeddingTextHash,
} from '../src/gemini/embed.js';

const PACK_EMBEDDINGS_SCHEMA = `
CREATE TABLE IF NOT EXISTS pack_embeddings (
	package_id INTEGER PRIMARY KEY REFERENCES packages (id) ON DELETE CASCADE,
	model TEXT NOT NULL,
	dim INTEGER NOT NULL,
	vec BLOB NOT NULL,
	text_hash TEXT NOT NULL,
	updated_at INTEGER NOT NULL
)`;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Досчитать недостающие или устаревшие эмбеддинги паков в SQLite.
 *
 * @returns {Promise<{processed: number, skipped: number, remaining: number, total: number, seconds: number, stoppedBy?: string}|null>}
 */
export async function updateEmbeddingsInDb(dbPath, {
	onlyIds = null,
	limit = 0,
	batchSize = 50,
	force = false,
	minutes = 0,
	delayMs = 700,
} = {}) {
	if (!fs.existsSync(dbPath)) {
		return null;
	}

	if (!hasGemini()) {
		console.log('[Эмбеддинги] нет ключа Gemini — шаг пропущен.');
		return { processed: 0, skipped: 0, remaining: 0, total: 0, seconds: 0, stoppedBy: 'no_key' };
	}

	const started = Date.now();
	const deadline = minutes > 0 ? started + minutes * 60_000 : Infinity;
	const cleanBatch = Math.max(1, Math.min(100, Number(batchSize) || 50));
	// Лимиты Free Tier для gemini-embedding-2: 100 текстов/мин (каждый элемент
	// batchEmbedContents считается отдельным запросом!) и 30 000 токенов/мин.
	// Кириллица ≈ 0.45 токена/символ, поэтому 50 000 символов ≈ 22.5K токенов —
	// одна пачка гарантированно не пробьёт минутный TPM.
	const maxBatchChars = 50_000;

	const db = new DatabaseSync(dbPath);
	db.exec('PRAGMA busy_timeout = 15000');
	db.exec(PACK_EMBEDDINGS_SCHEMA);

	try {
		const filterIds = Array.isArray(onlyIds) && onlyIds.length > 0
			? [...new Set(onlyIds.map(n => Number(n)).filter(n => Number.isFinite(n) && n > 0))]
			: null;

		const whereFilter = filterIds ? ` AND p.id IN (${filterIds.map(() => '?').join(',')})` : '';
		const rows = db.prepare(`
			SELECT p.id, p.name, p.file_name, p.primary_topic, p.franchise_top, p.franchise_top_share,
				p.summary, p.rounds,
				e.model AS emb_model, e.dim AS emb_dim, e.text_hash AS emb_hash
			FROM packages p
			LEFT JOIN pack_embeddings e ON e.package_id = p.id
			WHERE p.status = 'ok' AND p.primary_topic IS NOT NULL${whereFilter}
			ORDER BY p.id DESC
		`).all(...(filterIds ?? []));

		const queue = [];
		let skipped = 0;

		for (const row of rows) {
			const text = buildEmbeddingText(row);
			if (!text) {
				skipped++;
				continue;
			}

			const hash = embeddingTextHash(text);
			const fresh = !force
				&& row.emb_model === EMBEDDING_MODEL
				&& Number(row.emb_dim) === EMBEDDING_DIM
				&& row.emb_hash === hash;

			if (fresh) {
				skipped++;
				continue;
			}

			queue.push({ id: row.id, text, hash });
		}

		const target = limit > 0 ? queue.slice(0, limit) : queue;
		const upsert = db.prepare(`
			INSERT INTO pack_embeddings (package_id, model, dim, vec, text_hash, updated_at)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT(package_id) DO UPDATE SET
				model = excluded.model,
				dim = excluded.dim,
				vec = excluded.vec,
				text_hash = excluded.text_hash,
				updated_at = excluded.updated_at
		`);

		let processed = 0;
		let stoppedBy = null;

		for (let i = 0; i < target.length; ) {
			if (Date.now() >= deadline) {
				stoppedBy = 'timeout';
				break;
			}

			const slice = [];
			let batchChars = 0;
			while (i + slice.length < target.length && slice.length < cleanBatch) {
				const item = target[i + slice.length];
				if (slice.length > 0 && batchChars + item.text.length > maxBatchChars) {
					break;
				}
				slice.push(item);
				batchChars += item.text.length;
			}

			const reqStarted = Date.now();
			let vectors;
			try {
				vectors = await embedBatch(slice.map(item => item.text), {
					model: EMBEDDING_MODEL,
					dim: EMBEDDING_DIM,
				});
			} catch (err) {
				console.error(`[Эмбеддинги] остановка на пачке ${i}/${target.length}: ${err.message}`);
				stoppedBy = err.quota ? 'quota' : (isTransportError(err) ? 'network' : 'error');
				break;
			}

			const now = Date.now();
			db.exec('BEGIN IMMEDIATE');
			try {
				for (let j = 0; j < slice.length; j++) {
					upsert.run(slice[j].id, EMBEDDING_MODEL, EMBEDDING_DIM, vectors[j], slice[j].hash, now);
				}
				db.exec('COMMIT');
			} catch (err) {
				if (db.isTransaction) {
					try { db.exec('ROLLBACK'); } catch { /* ignore */ }
				}
				throw err;
			}

			i += slice.length;
			processed += slice.length;
			console.log(`[Эмбеддинги] ${processed}/${target.length} (+${slice.length}, осталось в базе ${Math.max(0, queue.length - processed)})`);

			if (i < target.length) {
				const reqMs = Date.now() - reqStarted;
				// Выдерживаем оба минутных предела: 100 текстов/мин (620 мс/текст)
				// и 30K токенов/мин (~0.95 мс/символ) + небольшой запас.
				const pacingMs = Math.max(slice.length * 620, Math.ceil(batchChars * 0.95)) + 1_500;
				const waitMs = Math.max(delayMs, pacingMs - reqMs);
				if (Date.now() + waitMs >= deadline) {
					stoppedBy = 'timeout';
					break;
				}
				if (waitMs > 0) {
					await sleep(waitMs);
				}
			}
		}

		if (!filterIds && !stoppedBy) {
			db.exec(`
				DELETE FROM pack_embeddings
				WHERE NOT EXISTS (
					SELECT 1 FROM packages p
					WHERE p.id = pack_embeddings.package_id AND p.status = 'ok' AND p.primary_topic IS NOT NULL
				)
			`);
		}

		return {
			processed,
			skipped,
			remaining: Math.max(0, queue.length - processed),
			total: rows.length,
			seconds: Math.round((Date.now() - started) / 1000),
			stoppedBy,
		};
	} finally {
		db.close();
	}
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
	const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const dbArg = process.argv.find(a => a.startsWith('--db='))?.slice(5);
	const packsArg = process.argv.find(a => a.startsWith('--packs='))?.slice(8);
	const limitArg = Number(process.argv.find(a => a.startsWith('--limit='))?.slice(8) || 0);
	const batchArg = Number(process.argv.find(a => a.startsWith('--batch='))?.slice(8) || 50);
	const minutesArg = Number(process.argv.find(a => a.startsWith('--minutes='))?.slice(10) || 0);
	const force = process.argv.includes('--force');

	const dbPath = dbArg
		? path.resolve(dbArg)
		: (process.env.VPS_DB_PATH || path.join(root, 'data', 'sibase.db'));
	const onlyIds = packsArg ? packsArg.split(',').map(Number).filter(n => Number.isFinite(n) && n > 0) : null;

	const res = await updateEmbeddingsInDb(dbPath, {
		onlyIds,
		limit: limitArg,
		batchSize: batchArg,
		minutes: minutesArg,
		force,
	});

	if (res) {
		console.log(
			`Эмбеддинги (${EMBEDDING_MODEL}, ${EMBEDDING_DIM}d int8): обновлено ${res.processed}, `
			+ `актуально ${res.skipped}, осталось ${res.remaining} из ${res.total} (${res.seconds} с)`
			+ (res.stoppedBy ? ` [остановка: ${res.stoppedBy}]` : ''),
		);
	}
}
