// Хранилище аудита антиплагиата (шаг М5, nsfw-moderation.md, раздел 17.4):
// отдельная локальная база SQLite `data/embeddings.db` (не `sibase.db` и не D1).
//
// Таблицы:
//   — pack_text_state       какие паки уже разобраны на содержательные текстовые вопросы
//   — question_texts        содержательные текстовые вопросы (очищенные от шаблонов/приписок)
//   — text_vectors          квантованные int8-векторы (256 байт/текст, дедупликация по text_hash × model)
//   — semantic_candidates   пары-кандидаты cosine >= 0.90 и вердикты верификации gemini-decision-2
//   — media_audit_findings  находки локального медиа-плагиата (шаг М5а по media_fingerprints)
//
// Только Node (в cf/src/** не импортируется).

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import { DEFAULT_EMBEDDING_DIM, EMBEDDING_MODEL } from '../gemini/embeddings.js';

export const EMBEDDINGS_DB_PATH = process.env.EMBEDDINGS_DB_PATH
	|| (process.env.VPS_DB_PATH
		? path.join(path.dirname(process.env.VPS_DB_PATH), 'embeddings.db')
		: path.join(config.rootPath, 'data', 'embeddings.db'));

const SCHEMA = `
	CREATE TABLE IF NOT EXISTS pack_text_state (
		pack_id INTEGER PRIMARY KEY,
		content_hash TEXT NOT NULL,
		total_questions INTEGER NOT NULL DEFAULT 0,
		kept_questions INTEGER NOT NULL DEFAULT 0,
		stripped_boilerplate INTEGER NOT NULL DEFAULT 0,
		extracted_at INTEGER NOT NULL
	);

	CREATE TABLE IF NOT EXISTS question_texts (
		pack_id INTEGER NOT NULL,
		round INTEGER NOT NULL,
		theme INTEGER NOT NULL,
		question INTEGER NOT NULL,
		round_name TEXT NOT NULL DEFAULT '',
		theme_name TEXT NOT NULL DEFAULT '',
		text TEXT NOT NULL,
		answer TEXT NOT NULL DEFAULT '',
		text_clean TEXT NOT NULL,
		answer_norm TEXT NOT NULL DEFAULT '',
		exact_fp TEXT,
		text_hash TEXT NOT NULL,
		PRIMARY KEY (pack_id, round, theme, question)
	);
	CREATE INDEX IF NOT EXISTS ix_qtexts_hash ON question_texts (text_hash);
	CREATE INDEX IF NOT EXISTS ix_qtexts_pack ON question_texts (pack_id);

	CREATE TABLE IF NOT EXISTS text_vectors (
		text_hash TEXT NOT NULL,
		model TEXT NOT NULL,
		dim INTEGER NOT NULL,
		vec BLOB NOT NULL,
		embed_text TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		PRIMARY KEY (text_hash, model)
	);
	CREATE INDEX IF NOT EXISTS ix_tvec_model ON text_vectors (model);

	CREATE TABLE IF NOT EXISTS semantic_candidates (
		thief_id INTEGER NOT NULL,
		thief_round INTEGER NOT NULL,
		thief_theme INTEGER NOT NULL,
		thief_question INTEGER NOT NULL,
		donor_id INTEGER NOT NULL,
		donor_round INTEGER NOT NULL,
		donor_theme INTEGER NOT NULL,
		donor_question INTEGER NOT NULL,
		model TEXT NOT NULL,
		cosine REAL NOT NULL,
		already_exact INTEGER NOT NULL DEFAULT 0,
		in_dark INTEGER NOT NULL DEFAULT 0,
		status TEXT NOT NULL DEFAULT 'pending',
		decision_prob REAL,
		decision_reason TEXT NOT NULL DEFAULT '',
		created_at INTEGER NOT NULL,
		verified_at INTEGER,
		PRIMARY KEY (
			thief_id, thief_round, thief_theme, thief_question,
			donor_id, donor_round, donor_theme, donor_question
		)
	);
	CREATE INDEX IF NOT EXISTS ix_sem_status ON semantic_candidates (status, cosine DESC);
	CREATE INDEX IF NOT EXISTS ix_sem_thief ON semantic_candidates (thief_id, donor_id);

	CREATE TABLE IF NOT EXISTS media_audit_findings (
		thief_id INTEGER NOT NULL,
		thief_round INTEGER NOT NULL,
		thief_theme INTEGER NOT NULL,
		donor_id INTEGER NOT NULL,
		donor_round INTEGER NOT NULL,
		donor_theme INTEGER NOT NULL,
		thief_theme_name TEXT NOT NULL DEFAULT '',
		donor_theme_name TEXT NOT NULL DEFAULT '',
		rule TEXT NOT NULL,
		matched_questions INTEGER NOT NULL,
		min_hamming INTEGER NOT NULL DEFAULT 0,
		max_hamming INTEGER NOT NULL DEFAULT 0,
		already_exact INTEGER NOT NULL DEFAULT 0,
		in_dark INTEGER NOT NULL DEFAULT 0,
		samples_json TEXT NOT NULL DEFAULT '[]',
		found_at INTEGER NOT NULL,
		PRIMARY KEY (
			thief_id, thief_round, thief_theme,
			donor_id, donor_round, donor_theme
		)
	);
	CREATE INDEX IF NOT EXISTS ix_media_audit_rule ON media_audit_findings (rule, matched_questions DESC);
	CREATE INDEX IF NOT EXISTS ix_media_audit_thief ON media_audit_findings (thief_id, donor_id);
`;

export function openAuditStore(dbPath = EMBEDDINGS_DB_PATH) {
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	const db = new DatabaseSync(dbPath);
	db.exec('PRAGMA journal_mode = WAL');
	db.exec('PRAGMA busy_timeout = 15000');
	db.exec(SCHEMA);

	const qPackState = db.prepare('SELECT * FROM pack_text_state WHERE pack_id = ?');
	const qAllPackStates = db.prepare('SELECT pack_id, content_hash, kept_questions, extracted_at FROM pack_text_state');
	const qUpsertPackState = db.prepare(`
		INSERT INTO pack_text_state (
			pack_id, content_hash, total_questions, kept_questions, stripped_boilerplate, extracted_at
		) VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT (pack_id) DO UPDATE SET
			content_hash = excluded.content_hash,
			total_questions = excluded.total_questions,
			kept_questions = excluded.kept_questions,
			stripped_boilerplate = excluded.stripped_boilerplate,
			extracted_at = excluded.extracted_at
	`);

	const qDeletePackQuestions = db.prepare('DELETE FROM question_texts WHERE pack_id = ?');
	const qInsertQuestion = db.prepare(`
		INSERT OR REPLACE INTO question_texts (
			pack_id, round, theme, question, round_name, theme_name,
			text, answer, text_clean, answer_norm, exact_fp, text_hash
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`);

	const qUpsertVector = db.prepare(`
		INSERT INTO text_vectors (text_hash, model, dim, vec, embed_text, created_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT (text_hash, model) DO UPDATE SET
			dim = excluded.dim,
			vec = excluded.vec,
			embed_text = excluded.embed_text,
			created_at = excluded.created_at
	`);

	const qUpsertCandidate = db.prepare(`
		INSERT INTO semantic_candidates (
			thief_id, thief_round, thief_theme, thief_question,
			donor_id, donor_round, donor_theme, donor_question,
			model, cosine, already_exact, in_dark, status, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
		ON CONFLICT (
			thief_id, thief_round, thief_theme, thief_question,
			donor_id, donor_round, donor_theme, donor_question
		) DO UPDATE SET
			model = excluded.model,
			cosine = excluded.cosine,
			already_exact = excluded.already_exact,
			in_dark = excluded.in_dark
	`);

	const qUpdateVerification = db.prepare(`
		UPDATE semantic_candidates
		SET status = ?, decision_prob = ?, decision_reason = ?, verified_at = ?
		WHERE thief_id = ? AND thief_round = ? AND thief_theme = ? AND thief_question = ?
			AND donor_id = ? AND donor_round = ? AND donor_theme = ? AND donor_question = ?
	`);

	const qClearMediaFindings = db.prepare('DELETE FROM media_audit_findings');
	const qInsertMediaFinding = db.prepare(`
		INSERT OR REPLACE INTO media_audit_findings (
			thief_id, thief_round, thief_theme, donor_id, donor_round, donor_theme,
			thief_theme_name, donor_theme_name, rule, matched_questions,
			min_hamming, max_hamming, already_exact, in_dark, samples_json, found_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`);

	return {
		db,

		getPackTextState(packId) {
			return qPackState.get(packId) ?? null;
		},

		allPackTextStates() {
			return new Map(qAllPackStates.all().map(r => [r.pack_id, r]));
		},

		savePackQuestions(packId, meta, questions) {
			const now = Date.now();
			db.exec('BEGIN');
			try {
				qDeletePackQuestions.run(packId);
				for (const q of questions) {
					qInsertQuestion.run(
						packId,
						q.round,
						q.theme,
						q.question,
						String(q.roundName ?? '').slice(0, 120),
						String(q.themeName ?? '').slice(0, 120),
						String(q.text ?? '').slice(0, 1200),
						String(q.answer ?? '').slice(0, 400),
						String(q.textClean ?? '').slice(0, 1000),
						String(q.answerNorm ?? '').slice(0, 200),
						q.exactFp == null ? null : String(q.exactFp),
						q.textHash,
					);
				}
				qUpsertPackState.run(
					packId,
					meta.contentHash,
					meta.totalQuestions ?? 0,
					questions.length,
					meta.strippedBoilerplate ?? 0,
					now,
				);
				db.exec('COMMIT');
			} catch (error) {
				db.exec('ROLLBACK');
				throw error;
			}
		},

		/** Уникальные `text_hash`, для которых ещё нет вектора выбранной модели. */
		getUnembeddedTexts({ model = EMBEDDING_MODEL, packIds = null, limit = 0 } = {}) {
			const cleanIds = Array.isArray(packIds) && packIds.length > 0
				? [...new Set(packIds.map(n => Math.trunc(Number(n))).filter(n => Number.isFinite(n) && n > 0))]
				: null;
			const packFilter = cleanIds ? ` AND qt.pack_id IN (${cleanIds.map(() => '?').join(',')})` : '';
			const limitSql = limit > 0 ? ` LIMIT ${Math.trunc(limit)}` : '';

			return db.prepare(`
				SELECT qt.text_hash, MIN(qt.text_clean) AS text_clean, MIN(qt.answer) AS answer
				FROM question_texts qt
				LEFT JOIN text_vectors tv ON tv.text_hash = qt.text_hash AND tv.model = ?
				WHERE tv.text_hash IS NULL${packFilter}
				GROUP BY qt.text_hash
				ORDER BY MIN(qt.pack_id) DESC
				${limitSql}
			`).all(model, ...(cleanIds ?? []));
		},

		saveVectors(items, { model = EMBEDDING_MODEL, dim = DEFAULT_EMBEDDING_DIM } = {}) {
			const now = Date.now();
			db.exec('BEGIN');
			try {
				for (const item of items) {
					qUpsertVector.run(item.textHash, model, dim, item.vec, item.embedText, now);
				}
				db.exec('COMMIT');
			} catch (error) {
				db.exec('ROLLBACK');
				throw error;
			}
		},

		saveSemanticCandidates(pairs, model = EMBEDDING_MODEL) {
			const now = Date.now();
			db.exec('BEGIN');
			try {
				for (const p of pairs) {
					qUpsertCandidate.run(
						p.thiefId, p.thiefRound, p.thiefTheme, p.thiefQuestion,
						p.donorId, p.donorRound, p.donorTheme, p.donorQuestion,
						model, p.cosine, p.alreadyExact ? 1 : 0, p.inDark ? 1 : 0, now,
					);
				}
				db.exec('COMMIT');
			} catch (error) {
				db.exec('ROLLBACK');
				throw error;
			}
		},

		getPendingCandidates({ packIds = null, limit = 0, includeExact = false } = {}) {
			const cleanIds = Array.isArray(packIds) && packIds.length > 0
				? [...new Set(packIds.map(n => Math.trunc(Number(n))).filter(n => Number.isFinite(n) && n > 0))]
				: null;
			const where = ["sc.status = 'pending'"];
			const params = [];

			if (!includeExact) {
				where.push('sc.already_exact = 0');
			}

			if (cleanIds) {
				const ph = cleanIds.map(() => '?').join(',');
				where.push(`(sc.thief_id IN (${ph}) OR sc.donor_id IN (${ph}))`);
				params.push(...cleanIds, ...cleanIds);
			}

			const limitSql = limit > 0 ? ` LIMIT ${Math.trunc(limit)}` : '';

			return db.prepare(`
				SELECT sc.*,
					qt1.round_name AS thief_round_name, qt1.theme_name AS thief_theme_name,
					qt1.text AS thief_text, qt1.answer AS thief_answer,
					qt2.round_name AS donor_round_name, qt2.theme_name AS donor_theme_name,
					qt2.text AS donor_text, qt2.answer AS donor_answer
				FROM semantic_candidates sc
				JOIN question_texts qt1
					ON qt1.pack_id = sc.thief_id AND qt1.round = sc.thief_round
					AND qt1.theme = sc.thief_theme AND qt1.question = sc.thief_question
				JOIN question_texts qt2
					ON qt2.pack_id = sc.donor_id AND qt2.round = sc.donor_round
					AND qt2.theme = sc.donor_theme AND qt2.question = sc.donor_question
				WHERE ${where.join(' AND ')}
				ORDER BY sc.cosine DESC
				${limitSql}
			`).all(...params);
		},

		saveVerificationResults(results) {
			const now = Date.now();
			db.exec('BEGIN');
			try {
				for (const r of results) {
					qUpdateVerification.run(
						r.status,
						r.prob,
						String(r.reason ?? '').slice(0, 200),
						now,
						r.thief_id, r.thief_round, r.thief_theme, r.thief_question,
						r.donor_id, r.donor_round, r.donor_theme, r.donor_question,
					);
				}
				db.exec('COMMIT');
			} catch (error) {
				db.exec('ROLLBACK');
				throw error;
			}
		},

		replaceMediaFindings(findings) {
			const now = Date.now();
			db.exec('BEGIN');
			try {
				qClearMediaFindings.run();
				for (const f of findings) {
					qInsertMediaFinding.run(
						f.thiefId, f.thiefRound, f.thiefTheme,
						f.donorId, f.donorRound, f.donorTheme,
						f.thiefThemeName ?? '', f.donorThemeName ?? '',
						f.rule, f.matchedQuestions,
						f.minHamming ?? 0, f.maxHamming ?? 0,
						f.alreadyExact ? 1 : 0, f.inDark ? 1 : 0,
						JSON.stringify(f.samples ?? []),
						now,
					);
				}
				db.exec('COMMIT');
			} catch (error) {
				db.exec('ROLLBACK');
				throw error;
			}
		},

		statusReport() {
			const extractedPacks = db.prepare('SELECT COUNT(*) AS c FROM pack_text_state').get().c;
			const keptQuestions = db.prepare('SELECT COUNT(*) AS c FROM question_texts').get().c;
			const uniqueHashes = db.prepare('SELECT COUNT(DISTINCT text_hash) AS c FROM question_texts').get().c;
			const vectorsByModel = db.prepare('SELECT model, COUNT(*) AS c FROM text_vectors GROUP BY model').all();
			const semByStatus = db.prepare('SELECT status, COUNT(*) AS c FROM semantic_candidates GROUP BY status').all();
			const mediaByRule = db.prepare('SELECT rule, already_exact, COUNT(*) AS c FROM media_audit_findings GROUP BY rule, already_exact').all();
			return { extractedPacks, keptQuestions, uniqueHashes, vectorsByModel, semByStatus, mediaByRule };
		},

		close() {
			db.close();
		},
	};
}
