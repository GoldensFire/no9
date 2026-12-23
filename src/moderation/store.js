// Хранилище модерации: локальный SQLite (`data/moderation.db`) и синхронизация
// итоговых таблиц (`pack_moderation`, `pack_findings`, `pack_memes`) в D1/VPS
// через общий клиент `scripts/deploy/d1.js` (по образцу `src/twitch/store.js`).
//
// Локальная база держит:
//   — media_verdicts     кэш приговоров файлов × детектор (crc_key + sha256)
//   — media_fingerprints локальные отпечатки (sha256 + phash64) для антиплагиата
//   — pack_moderation    локальное зеркало приговоров паков (чтобы --dry работал автономно)
//   — pack_findings      локальное зеркало улик
//   — pack_memes         локальное зеркало мемности паков
//   — mod_gemini_usage   учёт расхода квот модерации (отдельно от sibase.db!)
//
// Ручные решения (`manual_state`, `manual_by`, `manual_at`, `manual_note`,
// `manual_content_key`) автопрогоном никогда не затираются (раздел 9.2).
// Только Node (в cf/src/** не импортируется).

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import { quotaDay } from '../models.js';
import { askRows } from '../../scripts/deploy/d1.js';
import { ALGO_VERSION, MEME_ALGO_VERSION } from './version.js';

export const MODERATION_DB_PATH = process.env.MODERATION_DB_PATH
	|| (process.env.VPS_DB_PATH ? path.join(path.dirname(process.env.VPS_DB_PATH), 'moderation.db') : null)
	|| (process.env.FIREPACKS_STATE_DIR ? path.join(process.env.FIREPACKS_STATE_DIR, 'moderation.db') : null)
	|| (process.env.VPS_STATE_DIR ? path.join(process.env.VPS_STATE_DIR, 'moderation.db') : null)
	|| path.join(config.rootPath, 'data', 'moderation.db');

const LOCAL_SCHEMA = `
	CREATE TABLE IF NOT EXISTS media_verdicts (
		crc_key TEXT,
		sha256 TEXT NOT NULL,
		kind TEXT NOT NULL,
		detector TEXT NOT NULL,
		detector_ver TEXT NOT NULL,
		algo_ver INTEGER NOT NULL,
		level TEXT NOT NULL,
		category TEXT NOT NULL DEFAULT 'none',
		confidence TEXT NOT NULL DEFAULT '',
		reason TEXT NOT NULL DEFAULT '',
		raw TEXT,
		checked_at INTEGER NOT NULL,
		PRIMARY KEY (sha256, detector)
	);
	CREATE INDEX IF NOT EXISTS ix_media_verdicts_crc ON media_verdicts (crc_key, detector);

	CREATE TABLE IF NOT EXISTS media_fingerprints (
		pack_id INTEGER NOT NULL,
		round INTEGER NOT NULL,
		theme INTEGER NOT NULL,
		question INTEGER NOT NULL,
		side TEXT NOT NULL,
		kind TEXT NOT NULL,
		frame_idx INTEGER NOT NULL DEFAULT 0,
		crc_key TEXT NOT NULL,
		sha256 TEXT NOT NULL,
		phash64 INTEGER NOT NULL,
		answer_norm TEXT NOT NULL DEFAULT '',
		PRIMARY KEY (pack_id, round, theme, question, side, kind, frame_idx, sha256)
	);
	CREATE INDEX IF NOT EXISTS ix_media_fp_pack ON media_fingerprints (pack_id);
	CREATE INDEX IF NOT EXISTS ix_media_fp_phash ON media_fingerprints (phash64);
	CREATE INDEX IF NOT EXISTS ix_media_fp_sha ON media_fingerprints (sha256);

	CREATE TABLE IF NOT EXISTS pack_moderation (
		pack_key TEXT PRIMARY KEY,
		state TEXT NOT NULL,
		level TEXT NOT NULL DEFAULT 'clean',
		algo_ver INTEGER NOT NULL,
		content_key TEXT,
		checked_at INTEGER NOT NULL,
		files_total INTEGER NOT NULL DEFAULT 0,
		files_checked INTEGER NOT NULL DEFAULT 0,
		files_unread INTEGER NOT NULL DEFAULT 0,
		summary TEXT,
		manual_state TEXT,
		manual_by INTEGER,
		manual_at INTEGER,
		manual_note TEXT,
		manual_content_key TEXT
	);
	CREATE INDEX IF NOT EXISTS ix_pack_mod_state ON pack_moderation (state, checked_at);

	CREATE TABLE IF NOT EXISTS pack_findings (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		pack_key TEXT NOT NULL,
		round INTEGER NOT NULL,
		theme INTEGER NOT NULL,
		question INTEGER NOT NULL,
		side TEXT NOT NULL,
		file TEXT NOT NULL DEFAULT '',
		timecode INTEGER,
		sha256 TEXT NOT NULL DEFAULT '',
		level TEXT NOT NULL,
		category TEXT NOT NULL,
		status TEXT NOT NULL,
		first_detector TEXT,
		first_result TEXT,
		confirm_detector TEXT,
		confirm_result TEXT,
		algo_ver INTEGER NOT NULL,
		found_at INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS ix_pack_findings_pack ON pack_findings (pack_key);

	CREATE TABLE IF NOT EXISTS pack_memes (
		pack_key TEXT PRIMARY KEY,
		text_share REAL,
		media_share REAL,
		total_share REAL NOT NULL DEFAULT 0,
		meme_questions INTEGER NOT NULL DEFAULT 0,
		total_questions INTEGER NOT NULL DEFAULT 0,
		state TEXT NOT NULL DEFAULT 'plain',
		algo_ver INTEGER NOT NULL,
		content_key TEXT,
		checked_at INTEGER NOT NULL,
		manual_state TEXT,
		manual_by INTEGER,
		manual_at INTEGER
	);
	CREATE INDEX IF NOT EXISTS ix_pack_memes_state ON pack_memes (state, total_share DESC);

	CREATE TABLE IF NOT EXISTS mod_gemini_usage (
		day TEXT NOT NULL,
		key_tag TEXT NOT NULL,
		model TEXT NOT NULL,
		requests INTEGER NOT NULL DEFAULT 0,
		tokens INTEGER NOT NULL DEFAULT 0,
		quota_hits INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (day, key_tag, model)
	);
`;

const REMOTE_SCHEMA = [
	`CREATE TABLE IF NOT EXISTS pack_moderation (
		pack_key TEXT PRIMARY KEY,
		state TEXT NOT NULL,
		level TEXT NOT NULL DEFAULT 'clean',
		algo_ver INTEGER NOT NULL,
		content_key TEXT,
		checked_at INTEGER NOT NULL,
		files_total INTEGER NOT NULL DEFAULT 0,
		files_checked INTEGER NOT NULL DEFAULT 0,
		files_unread INTEGER NOT NULL DEFAULT 0,
		summary TEXT,
		manual_state TEXT,
		manual_by INTEGER,
		manual_at INTEGER,
		manual_note TEXT,
		manual_content_key TEXT
	)`,
	'CREATE INDEX IF NOT EXISTS ix_pack_mod_state ON pack_moderation (state, checked_at)',
	`CREATE TABLE IF NOT EXISTS pack_findings (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		pack_key TEXT NOT NULL,
		round INTEGER NOT NULL,
		theme INTEGER NOT NULL,
		question INTEGER NOT NULL,
		side TEXT NOT NULL,
		file TEXT NOT NULL DEFAULT '',
		timecode INTEGER,
		sha256 TEXT NOT NULL DEFAULT '',
		level TEXT NOT NULL,
		category TEXT NOT NULL,
		status TEXT NOT NULL,
		first_detector TEXT,
		first_result TEXT,
		confirm_detector TEXT,
		confirm_result TEXT,
		algo_ver INTEGER NOT NULL,
		found_at INTEGER NOT NULL
	)`,
	'CREATE INDEX IF NOT EXISTS ix_pack_findings_pack ON pack_findings (pack_key)',
	`CREATE TABLE IF NOT EXISTS pack_memes (
		pack_key TEXT PRIMARY KEY,
		text_share REAL,
		media_share REAL,
		total_share REAL NOT NULL DEFAULT 0,
		meme_questions INTEGER NOT NULL DEFAULT 0,
		total_questions INTEGER NOT NULL DEFAULT 0,
		state TEXT NOT NULL DEFAULT 'plain',
		algo_ver INTEGER NOT NULL,
		content_key TEXT,
		checked_at INTEGER NOT NULL,
		manual_state TEXT,
		manual_by INTEGER,
		manual_at INTEGER
	)`,
	'CREATE INDEX IF NOT EXISTS ix_pack_memes_state ON pack_memes (state, total_share DESC)',
];

const sqlStr = v => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const sqlInt = v => (v != null && v !== '' && Number.isFinite(Number(v)) ? String(Math.round(Number(v))) : 'NULL');
const sqlReal = v => (v != null && v !== '' && Number.isFinite(Number(v)) ? String(Number(v)) : 'NULL');

let remoteSchemaReady = false;

async function ensureRemoteSchema() {
	if (remoteSchemaReady) {
		return;
	}

	for (const stmt of REMOTE_SCHEMA) {
		await askRows(stmt);
	}

	remoteSchemaReady = true;
}

/** Открыть локальную базу модерации `data/moderation.db` и подготовить все запросы. */
export function openModerationStore(dbPath = MODERATION_DB_PATH) {
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	const db = new DatabaseSync(dbPath);
	db.exec('PRAGMA journal_mode = WAL');
	db.exec('PRAGMA busy_timeout = 15000');
	db.exec(LOCAL_SCHEMA);

	const qVerdictBySha = db.prepare(`
		SELECT crc_key, sha256, kind, detector, detector_ver, algo_ver, level, category, confidence, reason, raw, checked_at
		FROM media_verdicts
		WHERE sha256 = ? AND detector = ?
	`);

	const qVerdictsBySha = db.prepare(`
		SELECT crc_key, sha256, kind, detector, detector_ver, algo_ver, level, category, confidence, reason, raw, checked_at
		FROM media_verdicts
		WHERE sha256 = ?
	`);

	const qVerdictsByCrc = db.prepare(`
		SELECT crc_key, sha256, kind, detector, detector_ver, algo_ver, level, category, confidence, reason, raw, checked_at
		FROM media_verdicts
		WHERE crc_key = ?
	`);

	const qUpsertVerdict = db.prepare(`
		INSERT INTO media_verdicts (
			crc_key, sha256, kind, detector, detector_ver, algo_ver,
			level, category, confidence, reason, raw, checked_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (sha256, detector) DO UPDATE SET
			crc_key = COALESCE(excluded.crc_key, media_verdicts.crc_key),
			detector_ver = excluded.detector_ver,
			algo_ver = excluded.algo_ver,
			level = excluded.level,
			category = excluded.category,
			confidence = excluded.confidence,
			reason = excluded.reason,
			raw = excluded.raw,
			checked_at = excluded.checked_at
	`);

	const qCountFingerprints = db.prepare('SELECT COUNT(*) AS cnt FROM media_fingerprints WHERE pack_id = ?');
	const qFingerprintCrcs = db.prepare('SELECT DISTINCT crc_key FROM media_fingerprints WHERE pack_id = ?');
	const qDeleteFingerprints = db.prepare('DELETE FROM media_fingerprints WHERE pack_id = ?');
	const qInsertFingerprint = db.prepare(`
		INSERT OR REPLACE INTO media_fingerprints (
			pack_id, round, theme, question, side, kind, frame_idx,
			crc_key, sha256, phash64, answer_norm
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`);

	const qPackMod = db.prepare('SELECT * FROM pack_moderation WHERE pack_key = ?');
	const qAllPackMods = db.prepare('SELECT pack_key, state, algo_ver, content_key, checked_at, summary FROM pack_moderation');
	const qTouchPackMod = db.prepare('UPDATE pack_moderation SET checked_at = ? WHERE pack_key = ?');
	const qPackMeme = db.prepare('SELECT * FROM pack_memes WHERE pack_key = ?');
	const qAllPackMemes = db.prepare('SELECT pack_key, state, algo_ver, total_share, media_share, text_share, checked_at FROM pack_memes');

	const qUpsertPackMod = db.prepare(`
		INSERT INTO pack_moderation (
			pack_key, state, level, algo_ver, content_key, checked_at,
			files_total, files_checked, files_unread, summary
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (pack_key) DO UPDATE SET
			state = excluded.state,
			level = excluded.level,
			algo_ver = excluded.algo_ver,
			content_key = excluded.content_key,
			checked_at = excluded.checked_at,
			files_total = excluded.files_total,
			files_checked = excluded.files_checked,
			files_unread = excluded.files_unread,
			summary = excluded.summary
	`);

	const qDeleteFindings = db.prepare('DELETE FROM pack_findings WHERE pack_key = ?');
	const qInsertFinding = db.prepare(`
		INSERT INTO pack_findings (
			pack_key, round, theme, question, side, file, timecode, sha256,
			level, category, status, first_detector, first_result,
			confirm_detector, confirm_result, algo_ver, found_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`);

	const qUpsertPackMeme = db.prepare(`
		INSERT INTO pack_memes (
			pack_key, text_share, media_share, total_share, meme_questions,
			total_questions, state, algo_ver, content_key, checked_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (pack_key) DO UPDATE SET
			text_share = COALESCE(excluded.text_share, pack_memes.text_share),
			media_share = COALESCE(excluded.media_share, pack_memes.media_share),
			total_share = excluded.total_share,
			meme_questions = excluded.meme_questions,
			total_questions = excluded.total_questions,
			state = excluded.state,
			algo_ver = excluded.algo_ver,
			content_key = COALESCE(excluded.content_key, pack_memes.content_key),
			checked_at = excluded.checked_at
	`);

	const qBumpUsage = db.prepare(`
		INSERT INTO mod_gemini_usage (day, key_tag, model, requests, tokens, quota_hits)
		VALUES (?, ?, ?, 1, ?, ?)
		ON CONFLICT (day, key_tag, model) DO UPDATE SET
			requests = requests + 1,
			tokens = tokens + excluded.tokens,
			quota_hits = quota_hits + excluded.quota_hits
	`);

	const store = {
		db,

		getVerdictBySha(sha256, detector) {
			return qVerdictBySha.get(sha256, detector) ?? null;
		},

		getVerdictsBySha(sha256) {
			return qVerdictsBySha.all(sha256);
		},

		getVerdictsByCrc(crcKey) {
			return qVerdictsByCrc.all(crcKey);
		},

		saveMediaVerdict(row) {
			const raw = row.raw == null
				? null
				: (typeof row.raw === 'string' ? row.raw : JSON.stringify(row.raw));
			qUpsertVerdict.run(
				row.crcKey ?? null,
				row.sha256,
				row.kind,
				row.detector,
				row.detectorVer ?? '',
				row.algoVer ?? ALGO_VERSION,
				row.level,
				row.category ?? 'none',
				String(row.confidence ?? ''),
				String(row.reason ?? '').slice(0, 240),
				raw,
				row.checkedAt ?? Date.now(),
			);
		},

		hasFingerprints(packId) {
			return (qCountFingerprints.get(packId)?.cnt ?? 0) > 0;
		},

		getFingerprintCrcs(packId) {
			return new Set(qFingerprintCrcs.all(packId).map(r => String(r.crc_key)));
		},

		saveFingerprints(packId, rows, { keepCrcs = null } = {}) {
			db.exec('BEGIN');
			try {
				if (keepCrcs && keepCrcs.size > 0) {
					db.prepare('DELETE FROM media_fingerprints WHERE pack_id = ? AND crc_key NOT IN (SELECT value FROM json_each(?))')
						.run(packId, JSON.stringify([...keepCrcs]));
				} else {
					qDeleteFingerprints.run(packId);
				}
				for (const r of rows) {
					qInsertFingerprint.run(
						packId,
						r.round,
						r.theme,
						r.question,
						r.side,
						r.kind,
						r.frameIdx ?? 0,
						r.crcKey,
						r.sha256,
						BigInt(r.phash64),
						String(r.answerNorm ?? '').slice(0, 160),
					);
				}
				db.exec('COMMIT');
			} catch (error) {
				db.exec('ROLLBACK');
				throw error;
			}
		},

		getPackModeration(packKey) {
			return qPackMod.get(String(packKey)) ?? null;
		},

		allPackModerations() {
			return new Map(qAllPackMods.all().map(r => [String(r.pack_key), r]));
		},

		getPackMemes(packKey) {
			return qPackMeme.get(String(packKey)) ?? null;
		},

		allPackMemes() {
			return new Map(qAllPackMemes.all().map(r => [String(r.pack_key), r]));
		},

		markChecking(packKey, contentKey = null) {
			qUpsertPackMod.run(
				String(packKey),
				'checking',
				'clean',
				ALGO_VERSION,
				contentKey,
				Date.now(),
				0,
				0,
				0,
				null,
			);
		},

		/**
		 * Обновить checked_at у пака, который перезалили без изменения содержимого
		 * (content_key совпал, раздел 10.2), чтобы не проверять его повторно каждую ночь.
		 */
		touchPackCheckedAt(packKey, checkedAt = Date.now()) {
			qTouchPackMod.run(checkedAt, String(packKey));
		},

		async syncPackCheckedAtToRemote(packKey, checkedAt = Date.now()) {
			await ensureRemoteSchema();
			await askRows(`UPDATE pack_moderation SET checked_at = ${sqlInt(checkedAt)} WHERE pack_key = ${sqlStr(String(packKey))}`);
		},

		savePackResult(packKey, { mod, findings, memes }) {
			const key = String(packKey);
			const now = Date.now();
			const summaryJson = typeof mod.summary === 'string'
				? mod.summary
				: JSON.stringify(mod.summary ?? {});

			db.exec('BEGIN');
			try {
				qUpsertPackMod.run(
					key,
					mod.state,
					mod.level,
					mod.algoVer ?? ALGO_VERSION,
					mod.contentKey ?? null,
					mod.checkedAt ?? now,
					mod.filesTotal ?? 0,
					mod.filesChecked ?? 0,
					mod.filesUnread ?? 0,
					summaryJson,
				);

				qDeleteFindings.run(key);

				for (const f of findings ?? []) {
					qInsertFinding.run(
						key,
						f.round ?? 0,
						f.theme ?? 0,
						f.question ?? 0,
						f.side ?? 'question',
						String(f.file ?? ''),
						f.timecode ?? null,
						String(f.sha256 ?? ''),
						f.level,
						f.category ?? 'other',
						f.status ?? 'candidate',
						f.firstDetector ?? null,
						f.firstResult == null ? null : (typeof f.firstResult === 'string' ? f.firstResult : JSON.stringify(f.firstResult)),
						f.confirmDetector ?? null,
						f.confirmResult == null ? null : (typeof f.confirmResult === 'string' ? f.confirmResult : JSON.stringify(f.confirmResult)),
						f.algoVer ?? ALGO_VERSION,
						f.foundAt ?? now,
					);
				}

				if (memes) {
					qUpsertPackMeme.run(
						key,
						memes.textShare ?? null,
						memes.mediaShare ?? null,
						memes.totalShare ?? 0,
						memes.memeQuestions ?? 0,
						memes.totalQuestions ?? 0,
						memes.state ?? 'plain',
						memes.algoVer ?? MEME_ALGO_VERSION,
						memes.contentKey ?? mod.contentKey ?? null,
						memes.checkedAt ?? now,
					);
				}

				db.exec('COMMIT');
			} catch (error) {
				db.exec('ROLLBACK');
				throw error;
			}
		},

		/** Отправить результат одного пака в D1/VPS (если не --dry). */
		async syncPackToRemote(packKey, { mod, findings, memes }) {
			await ensureRemoteSchema();
			const key = String(packKey);
			const now = Date.now();
			const summaryJson = typeof mod.summary === 'string'
				? mod.summary
				: JSON.stringify(mod.summary ?? {});

			await askRows(`
				INSERT INTO pack_moderation (
					pack_key, state, level, algo_ver, content_key, checked_at,
					files_total, files_checked, files_unread, summary
				) VALUES (
					${sqlStr(key)}, ${sqlStr(mod.state)}, ${sqlStr(mod.level)},
					${sqlInt(mod.algoVer ?? ALGO_VERSION)}, ${sqlStr(mod.contentKey ?? null)},
					${sqlInt(mod.checkedAt ?? now)}, ${sqlInt(mod.filesTotal ?? 0)},
					${sqlInt(mod.filesChecked ?? 0)}, ${sqlInt(mod.filesUnread ?? 0)},
					${sqlStr(summaryJson)}
				)
				ON CONFLICT (pack_key) DO UPDATE SET
					state = excluded.state,
					level = excluded.level,
					algo_ver = excluded.algo_ver,
					content_key = excluded.content_key,
					checked_at = excluded.checked_at,
					files_total = excluded.files_total,
					files_checked = excluded.files_checked,
					files_unread = excluded.files_unread,
					summary = excluded.summary
			`);

			await askRows(`DELETE FROM pack_findings WHERE pack_key = ${sqlStr(key)}`);

			const list = findings ?? [];
			for (let i = 0; i < list.length; i += 25) {
				const slice = list.slice(i, i + 25);
				const values = slice.map(f => `(${[
					sqlStr(key), sqlInt(f.round ?? 0), sqlInt(f.theme ?? 0), sqlInt(f.question ?? 0),
					sqlStr(f.side ?? 'question'), sqlStr(String(f.file ?? '')), sqlInt(f.timecode),
					sqlStr(String(f.sha256 ?? '')), sqlStr(f.level), sqlStr(f.category ?? 'other'),
					sqlStr(f.status ?? 'candidate'), sqlStr(f.firstDetector ?? null),
					sqlStr(f.firstResult == null ? null : (typeof f.firstResult === 'string' ? f.firstResult : JSON.stringify(f.firstResult)).slice(0, 800)),
					sqlStr(f.confirmDetector ?? null),
					sqlStr(f.confirmResult == null ? null : (typeof f.confirmResult === 'string' ? f.confirmResult : JSON.stringify(f.confirmResult)).slice(0, 800)),
					sqlInt(f.algoVer ?? ALGO_VERSION), sqlInt(f.foundAt ?? now),
				].join(', ')})`);

				await askRows(`
					INSERT INTO pack_findings (
						pack_key, round, theme, question, side, file, timecode, sha256,
						level, category, status, first_detector, first_result,
						confirm_detector, confirm_result, algo_ver, found_at
					) VALUES ${values.join(', ')}
				`);
			}

			if (memes) {
				await askRows(`
					INSERT INTO pack_memes (
						pack_key, text_share, media_share, total_share, meme_questions,
						total_questions, state, algo_ver, content_key, checked_at
					) VALUES (
						${sqlStr(key)}, ${sqlReal(memes.textShare)}, ${sqlReal(memes.mediaShare)},
						${sqlReal(memes.totalShare ?? 0)}, ${sqlInt(memes.memeQuestions ?? 0)},
						${sqlInt(memes.totalQuestions ?? 0)}, ${sqlStr(memes.state ?? 'plain')},
						${sqlInt(memes.algoVer ?? MEME_ALGO_VERSION)},
						${sqlStr(memes.contentKey ?? mod.contentKey ?? null)},
						${sqlInt(memes.checkedAt ?? now)}
					)
					ON CONFLICT (pack_key) DO UPDATE SET
						text_share = COALESCE(excluded.text_share, pack_memes.text_share),
						media_share = COALESCE(excluded.media_share, pack_memes.media_share),
						total_share = excluded.total_share,
						meme_questions = excluded.meme_questions,
						total_questions = excluded.total_questions,
						state = excluded.state,
						algo_ver = excluded.algo_ver,
						content_key = COALESCE(excluded.content_key, pack_memes.content_key),
						checked_at = excluded.checked_at
				`);
			}
		},

		/** Записать только строку `pack_memes` локально (используется текстовым прогоном М4). */
		savePackMemes(packKey, memes) {
			const key = String(packKey);
			const now = Date.now();
			qUpsertPackMeme.run(
				key,
				memes.textShare ?? null,
				memes.mediaShare ?? null,
				memes.totalShare ?? 0,
				memes.memeQuestions ?? 0,
				memes.totalQuestions ?? 0,
				memes.state ?? 'plain',
				memes.algoVer ?? MEME_ALGO_VERSION,
				memes.contentKey ?? null,
				memes.checkedAt ?? now,
			);
		},

		/** Отправить пачку строк `pack_memes` в D1/VPS без касания 18+ таблиц (шаг М4). */
		async syncPackMemesBatchToRemote(items) {
			if (!Array.isArray(items) || items.length === 0) {
				return;
			}

			await ensureRemoteSchema();
			const now = Date.now();

			for (let i = 0; i < items.length; i += 25) {
				const slice = items.slice(i, i + 25);
				const values = slice.map(({ packKey, memes }) => `(${[
					sqlStr(packKey),
					sqlReal(memes.textShare),
					sqlReal(memes.mediaShare),
					sqlReal(memes.totalShare ?? 0),
					sqlInt(memes.memeQuestions ?? 0),
					sqlInt(memes.totalQuestions ?? 0),
					sqlStr(memes.state ?? 'plain'),
					sqlInt(memes.algoVer ?? MEME_ALGO_VERSION),
					sqlStr(memes.contentKey ?? null),
					sqlInt(memes.checkedAt ?? now),
				].join(', ')})`);

				await askRows(`
					INSERT INTO pack_memes (
						pack_key, text_share, media_share, total_share, meme_questions,
						total_questions, state, algo_ver, content_key, checked_at
					) VALUES ${values.join(', ')}
					ON CONFLICT (pack_key) DO UPDATE SET
						text_share = COALESCE(excluded.text_share, pack_memes.text_share),
						media_share = COALESCE(excluded.media_share, pack_memes.media_share),
						total_share = excluded.total_share,
						meme_questions = excluded.meme_questions,
						total_questions = excluded.total_questions,
						state = excluded.state,
						algo_ver = excluded.algo_ver,
						content_key = COALESCE(excluded.content_key, pack_memes.content_key),
						checked_at = excluded.checked_at
				`);
			}
		},

		recordUsage(keyTag, model, { tokens = 0, quotaHit = false } = {}) {
			qBumpUsage.run(quotaDay(), String(keyTag), String(model), Math.round(Number(tokens) || 0), quotaHit ? 1 : 0);
		},

		/** Расход моделей модерации за текущие тихоокеанские сутки (по keyTag). */
		todayUsageByModel(keyTag = null) {
			const rows = keyTag
				? db.prepare('SELECT model, SUM(requests) AS requests, SUM(tokens) AS tokens, SUM(quota_hits) AS quota_hits FROM mod_gemini_usage WHERE day = ? AND key_tag = ? GROUP BY model').all(quotaDay(), String(keyTag))
				: db.prepare('SELECT model, SUM(requests) AS requests, SUM(tokens) AS tokens, SUM(quota_hits) AS quota_hits FROM mod_gemini_usage WHERE day = ? GROUP BY model').all(quotaDay());
			return new Map(rows.map(r => [String(r.model), {
				requests: Number(r.requests) || 0,
				tokens: Number(r.tokens) || 0,
				quotaHits: Number(r.quota_hits) || 0,
			}]));
		},

		/** Выгрузить все локальные приговоры, улики и оценки мемности (pack_moderation + pack_findings + pack_memes) на VPS/D1. */
		async syncAllLocalToRemote(log = console.log) {
			const mods = db.prepare("SELECT * FROM pack_moderation WHERE state <> 'checking'").all();
			const findStmt = db.prepare('SELECT * FROM pack_findings WHERE pack_key = ? ORDER BY id');
			const memeStmt = db.prepare('SELECT * FROM pack_memes WHERE pack_key = ?');
			const syncedMemeKeys = new Set();
			let syncedMods = 0;

			for (const row of mods) {
				const key = String(row.pack_key);
				const fRows = findStmt.all(key).map(f => ({
					round: f.round,
					theme: f.theme,
					question: f.question,
					side: f.side,
					file: f.file,
					timecode: f.timecode,
					sha256: f.sha256,
					level: f.level,
					category: f.category,
					status: f.status,
					firstDetector: f.first_detector,
					firstResult: f.first_result,
					confirmDetector: f.confirm_detector,
					confirmResult: f.confirm_result,
					algoVer: f.algo_ver,
					foundAt: f.found_at,
				}));
				const mRow = memeStmt.get(key);
				const memes = mRow
					? {
						textShare: mRow.text_share,
						mediaShare: mRow.media_share,
						totalShare: mRow.total_share,
						memeQuestions: mRow.meme_questions,
						totalQuestions: mRow.total_questions,
						state: mRow.state,
						algoVer: mRow.algo_ver,
						contentKey: mRow.content_key,
						checkedAt: mRow.checked_at,
					}
					: null;
				if (memes) {
					syncedMemeKeys.add(key);
				}
				await store.syncPackToRemote(key, {
					mod: {
						state: row.state,
						level: row.level,
						algoVer: row.algo_ver,
						contentKey: row.content_key,
						checkedAt: row.checked_at,
						filesTotal: row.files_total,
						filesChecked: row.files_checked,
						filesUnread: row.files_unread,
						summary: row.summary,
					},
					findings: fRows,
					memes,
				});
				syncedMods++;
				if (syncedMods % 50 === 0) {
					log(`[модерация] выгружено 18+ в БД сайта: ${syncedMods}/${mods.length}`);
				}
			}

			// Выгружаем оставшиеся строки pack_memes (например, из текстового прогона М4)
			const allMemes = db.prepare('SELECT * FROM pack_memes').all();
			const extraMemes = [];
			for (const mRow of allMemes) {
				const key = String(mRow.pack_key);
				if (syncedMemeKeys.has(key)) continue;
				extraMemes.push({
					packKey: key,
					memes: {
						textShare: mRow.text_share,
						mediaShare: mRow.media_share,
						totalShare: mRow.total_share,
						memeQuestions: mRow.meme_questions,
						totalQuestions: mRow.total_questions,
						state: mRow.state,
						algoVer: mRow.algo_ver,
						contentKey: mRow.content_key,
						checkedAt: mRow.checked_at,
					},
				});
			}

			for (let i = 0; i < extraMemes.length; i += 250) {
				const chunk = extraMemes.slice(i, i + 250);
				await store.syncPackMemesBatchToRemote(chunk);
				const done = Math.min(i + chunk.length, extraMemes.length);
				if (done % 1000 === 0 || done === extraMemes.length) {
					log(`[модерация] выгружено pack_memes в БД сайта: ${done}/${extraMemes.length}`);
				}
			}

			return { mods: syncedMods, memes: syncedMemeKeys.size + extraMemes.length };
		},

		statusReport() {
			const modCounts = db.prepare('SELECT state, COUNT(*) AS cnt FROM pack_moderation GROUP BY state').all();
			const memeCounts = db.prepare('SELECT state, COUNT(*) AS cnt FROM pack_memes GROUP BY state').all();
			const verdicts = db.prepare('SELECT COUNT(*) AS cnt FROM media_verdicts').get().cnt;
			const fingerprints = db.prepare('SELECT COUNT(*) AS cnt FROM media_fingerprints').get().cnt;
			const findings = db.prepare('SELECT COUNT(*) AS cnt FROM pack_findings').get().cnt;
			const todayUsage = db.prepare('SELECT key_tag, model, requests, tokens, quota_hits FROM mod_gemini_usage WHERE day = ? ORDER BY key_tag, model').all(quotaDay());
			return { modCounts, memeCounts, verdicts, fingerprints, findings, todayUsage };
		},

		close() {
			db.close();
		},
	};

	return store;
}
