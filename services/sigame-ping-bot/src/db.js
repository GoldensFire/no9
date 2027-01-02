// Хранилище SQLite (встроенный node:sqlite в Node 24, режим WAL).
// Синхронные операции гарантируют отсутствие race condition при двойных отправках.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cooldowns (
	scope TEXT NOT NULL,
	scope_id TEXT NOT NULL,
	role_id TEXT NOT NULL,
	last_role_name TEXT NOT NULL DEFAULT '',
	expires_at INTEGER NOT NULL,
	triggered_by TEXT NOT NULL,
	channel_id TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (scope, scope_id, role_id)
);

CREATE INDEX IF NOT EXISTS idx_cooldowns_expires ON cooldowns (expires_at);

CREATE TABLE IF NOT EXISTS ping_logs (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	ts INTEGER NOT NULL,
	user_id TEXT NOT NULL,
	user_tag TEXT NOT NULL DEFAULT '',
	channel_id TEXT NOT NULL,
	voice_id TEXT,
	role_ids TEXT NOT NULL,
	result TEXT NOT NULL,
	detail TEXT NOT NULL DEFAULT '',
	remaining_sec INTEGER,
	message_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_ping_logs_ts ON ping_logs (ts DESC);

CREATE TABLE IF NOT EXISTS invite_logs (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	ts INTEGER NOT NULL,
	user_id TEXT NOT NULL,
	user_tag TEXT NOT NULL DEFAULT '',
	channel_id TEXT NOT NULL,
	invite_code TEXT NOT NULL,
	target_guild_id TEXT,
	source TEXT NOT NULL,
	action TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_invite_logs_ts ON invite_logs (ts DESC);

CREATE TABLE IF NOT EXISTS vip_ping_logs (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	ts INTEGER NOT NULL,
	user_id TEXT NOT NULL,
	user_tag TEXT NOT NULL DEFAULT '',
	target_user_id TEXT NOT NULL,
	channel_id TEXT NOT NULL,
	strike_num INTEGER NOT NULL DEFAULT 1,
	action TEXT NOT NULL,
	timeout_min INTEGER,
	detail TEXT NOT NULL DEFAULT '',
	message_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_vip_ping_logs_ts ON vip_ping_logs (ts DESC);
CREATE INDEX IF NOT EXISTS idx_vip_ping_logs_user_ts ON vip_ping_logs (user_id, target_user_id, ts DESC);

CREATE TABLE IF NOT EXISTS sigame_outage_state (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	active INTEGER NOT NULL DEFAULT 0,
	started_at INTEGER NOT NULL DEFAULT 0,
	reason TEXT NOT NULL DEFAULT '',
	source TEXT NOT NULL DEFAULT 'manual',
	started_by TEXT NOT NULL DEFAULT '',
	pinned_messages TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS outage_subs (
	channel_id TEXT NOT NULL,
	user_id TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (channel_id, user_id)
);

CREATE TABLE IF NOT EXISTS active_gathers (
	id TEXT PRIMARY KEY,
	guild_id TEXT NOT NULL,
	channel_id TEXT NOT NULL,
	message_id TEXT NOT NULL,
	webhook_id TEXT NOT NULL DEFAULT '',
	author_id TEXT NOT NULL,
	author_tag TEXT NOT NULL DEFAULT '',
	voice_id TEXT,
	voice_name TEXT NOT NULL DEFAULT '',
	base_text TEXT NOT NULL DEFAULT '',
	room_info TEXT NOT NULL DEFAULT '',
	pack_password TEXT NOT NULL DEFAULT '',
	pack_name TEXT NOT NULL DEFAULT '',
	lobby_url TEXT NOT NULL DEFAULT '',
	role_ids TEXT NOT NULL DEFAULT '[]',
	status TEXT NOT NULL DEFAULT 'open',
	closed_at INTEGER,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_active_gathers_voice ON active_gathers (voice_id, status, created_at);

CREATE TABLE IF NOT EXISTS gather_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	ts INTEGER NOT NULL,
	user_id TEXT NOT NULL,
	user_tag TEXT NOT NULL DEFAULT '',
	channel_id TEXT NOT NULL,
	voice_id TEXT,
	gather_id TEXT,
	event_type TEXT NOT NULL,
	detail TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_gather_events_ts ON gather_events (ts DESC);
CREATE INDEX IF NOT EXISTS idx_gather_events_user ON gather_events (user_id, event_type, ts DESC);

CREATE TABLE IF NOT EXISTS server_backups (
	id TEXT PRIMARY KEY,
	guild_id TEXT NOT NULL,
	guild_name TEXT NOT NULL DEFAULT '',
	kind TEXT NOT NULL DEFAULT 'manual',
	label TEXT NOT NULL DEFAULT '',
	pinned INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	verified_at INTEGER NOT NULL,
	created_by TEXT NOT NULL DEFAULT '',
	schema_version INTEGER NOT NULL DEFAULT 1,
	structure_hash TEXT NOT NULL DEFAULT '',
	manifest_file TEXT NOT NULL,
	manifest_bytes INTEGER NOT NULL DEFAULT 0,
	blobs_bytes INTEGER NOT NULL DEFAULT 0,
	summary_json TEXT NOT NULL DEFAULT '{}',
	blob_hashes_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_server_backups_guild_ts
	ON server_backups (guild_id, created_at DESC);

CREATE TABLE IF NOT EXISTS backup_jobs (
	id TEXT PRIMARY KEY,
	type TEXT NOT NULL,
	backup_id TEXT,
	guild_id TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'running',
	started_at INTEGER NOT NULL,
	finished_at INTEGER,
	started_by TEXT NOT NULL DEFAULT '',
	stage TEXT NOT NULL DEFAULT '',
	done_steps INTEGER NOT NULL DEFAULT 0,
	total_steps INTEGER NOT NULL DEFAULT 0,
	options_json TEXT NOT NULL DEFAULT '{}',
	result_json TEXT NOT NULL DEFAULT '{}',
	error TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_backup_jobs_ts ON backup_jobs (started_at DESC);

CREATE TABLE IF NOT EXISTS backup_guard_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	ts INTEGER NOT NULL,
	guild_id TEXT NOT NULL,
	event_type TEXT NOT NULL,
	executor_id TEXT NOT NULL DEFAULT '',
	executor_tag TEXT NOT NULL DEFAULT '',
	action_taken TEXT NOT NULL DEFAULT '',
	detail TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_backup_guard_events_ts ON backup_guard_events (ts DESC);

CREATE TABLE IF NOT EXISTS channel_archive_state (
	channel_id TEXT PRIMARY KEY,
	guild_id TEXT NOT NULL,
	channel_name TEXT NOT NULL DEFAULT '',
	channel_type INTEGER NOT NULL DEFAULT 0,
	last_message_id TEXT NOT NULL DEFAULT '',
	last_synced_at INTEGER NOT NULL DEFAULT 0,
	message_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS archived_messages (
	message_id TEXT PRIMARY KEY,
	guild_id TEXT NOT NULL,
	channel_id TEXT NOT NULL,
	thread_id TEXT NOT NULL DEFAULT '',
	thread_name TEXT NOT NULL DEFAULT '',
	author_id TEXT NOT NULL DEFAULT '',
	author_name TEXT NOT NULL DEFAULT '',
	author_bot INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	edited_at INTEGER,
	pinned INTEGER NOT NULL DEFAULT 0,
	content TEXT NOT NULL DEFAULT '',
	embeds_json TEXT NOT NULL DEFAULT '[]',
	attachments_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_archived_messages_ch_ts ON archived_messages (channel_id, created_at ASC);
`;

export function openBotDb(dbPath) {
	if (dbPath !== ':memory:') {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	}
	const db = new DatabaseSync(dbPath);
	db.exec('PRAGMA journal_mode = WAL;');
	db.exec('PRAGMA synchronous = NORMAL;');
	db.exec('PRAGMA busy_timeout = 5000;');
	db.exec(SCHEMA_SQL);

	const gatherCols = new Set(db.prepare('PRAGMA table_info(active_gathers)').all().map(c => c.name));
	if (!gatherCols.has('pack_name')) {
		db.exec("ALTER TABLE active_gathers ADD COLUMN pack_name TEXT NOT NULL DEFAULT ''");
	}

	// Текст самого сообщения с пингом — чтобы в журнале панели было видно, что написали.
	const pingLogCols = new Set(db.prepare('PRAGMA table_info(ping_logs)').all().map(c => c.name));
	if (!pingLogCols.has('excerpt')) {
		db.exec("ALTER TABLE ping_logs ADD COLUMN excerpt TEXT NOT NULL DEFAULT ''");
	}

	const stmts = {
		getCooldown: db.prepare(`
			SELECT scope, scope_id, role_id, last_role_name, expires_at, triggered_by, channel_id, created_at
			FROM cooldowns
			WHERE scope = ? AND scope_id = ? AND role_id = ?
		`),
		upsertCooldown: db.prepare(`
			INSERT INTO cooldowns (scope, scope_id, role_id, last_role_name, expires_at, triggered_by, channel_id, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(scope, scope_id, role_id) DO UPDATE SET
				last_role_name = excluded.last_role_name,
				expires_at = excluded.expires_at,
				triggered_by = excluded.triggered_by,
				channel_id = excluded.channel_id,
				created_at = excluded.created_at
		`),
		deleteCooldown: db.prepare(`
			DELETE FROM cooldowns WHERE scope = ? AND scope_id = ? AND role_id = ?
		`),
		deleteAllCooldowns: db.prepare('DELETE FROM cooldowns'),
		listActiveCooldowns: db.prepare(`
			SELECT scope, scope_id, role_id, last_role_name, expires_at, triggered_by, channel_id, created_at
			FROM cooldowns
			WHERE expires_at > ?
			ORDER BY expires_at ASC
		`),
		pruneCooldowns: db.prepare('DELETE FROM cooldowns WHERE expires_at <= ?'),
		insertPingLog: db.prepare(`
			INSERT INTO ping_logs (ts, user_id, user_tag, channel_id, voice_id, role_ids, result, detail, remaining_sec, message_id, excerpt)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`),
		insertInviteLog: db.prepare(`
			INSERT INTO invite_logs (ts, user_id, user_tag, channel_id, invite_code, target_guild_id, source, action)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`),
		insertVipLog: db.prepare(`
			INSERT INTO vip_ping_logs (ts, user_id, user_tag, target_user_id, channel_id, strike_num, action, timeout_min, detail, message_id)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`),
		countRecentVipStrikes: db.prepare(`
			SELECT COUNT(*) AS n
			FROM vip_ping_logs
			WHERE user_id = ? AND target_user_id = ? AND ts >= ? AND action != 'dry_run'
		`),
		prunePingLogs: db.prepare('DELETE FROM ping_logs WHERE ts < ?'),
		pruneInviteLogs: db.prepare('DELETE FROM invite_logs WHERE ts < ?'),
		pruneVipLogs: db.prepare('DELETE FROM vip_ping_logs WHERE ts < ?'),
		pruneGatherEvents: db.prepare('DELETE FROM gather_events WHERE ts < ?'),
		pruneActiveGathers: db.prepare('DELETE FROM active_gathers WHERE created_at < ?'),
		pruneBackupJobs: db.prepare("DELETE FROM backup_jobs WHERE started_at < ? AND status != 'running'"),
		pruneGuardEvents: db.prepare('DELETE FROM backup_guard_events WHERE ts < ?'),
	};

	function getActiveCooldown(scope, scopeId, roleId, now = Date.now()) {
		const row = stmts.getCooldown.get(scope, scopeId, roleId);
		if (!row || Number(row.expires_at) <= now) {
			return null;
		}
		return row;
	}

	/**
	 * Атомарно сохраняет набор кулдаунов и возвращает функцию отката
	 * (на случай, если Discord API вернёт ошибку при отправке сообщения).
	 */
	function writeCooldownsAtomic(entries) {
		const backups = [];
		db.exec('BEGIN IMMEDIATE');
		try {
			for (const entry of entries) {
				const prev = stmts.getCooldown.get(entry.scope, entry.scopeId, entry.roleId) ?? null;
				backups.push({
					scope: entry.scope,
					scopeId: entry.scopeId,
					roleId: entry.roleId,
					prev,
				});
				stmts.upsertCooldown.run(
					entry.scope,
					entry.scopeId,
					entry.roleId,
					entry.lastRoleName ?? '',
					entry.expiresAt,
					entry.triggeredBy,
					entry.channelId,
					entry.createdAt,
				);
			}
			db.exec('COMMIT');
		} catch (err) {
			db.exec('ROLLBACK');
			throw err;
		}

		return function rollback() {
			db.exec('BEGIN IMMEDIATE');
			try {
				for (const item of backups) {
					if (item.prev) {
						stmts.upsertCooldown.run(
							item.prev.scope,
							item.prev.scope_id,
							item.prev.role_id,
							item.prev.last_role_name,
							item.prev.expires_at,
							item.prev.triggered_by,
							item.prev.channel_id,
							item.prev.created_at,
						);
					} else {
						stmts.deleteCooldown.run(item.scope, item.scopeId, item.roleId);
					}
				}
				db.exec('COMMIT');
			} catch {
				try { db.exec('ROLLBACK'); } catch { /* ignore */ }
			}
		};
	}

	function listActiveCooldowns(now = Date.now()) {
		return stmts.listActiveCooldowns.all(now);
	}

	function clearCooldown({ all = false, scope, scopeId, roleId } = {}) {
		if (all) {
			const res = stmts.deleteAllCooldowns.run();
			return Number(res.changes ?? 0);
		}
		if (!scope || !scopeId || !roleId) {
			return 0;
		}
		const res = stmts.deleteCooldown.run(scope, scopeId, roleId);
		return Number(res.changes ?? 0);
	}

	function logPing({
		ts = Date.now(),
		userId,
		userTag = '',
		channelId,
		voiceId = null,
		roleIds = [],
		result,
		detail = '',
		remainingSec = null,
		messageId = null,
		excerpt = '',
	}) {
		stmts.insertPingLog.run(
			ts,
			String(userId ?? ''),
			String(userTag ?? ''),
			String(channelId ?? ''),
			voiceId ? String(voiceId) : null,
			JSON.stringify(roleIds),
			String(result ?? ''),
			String(detail ?? ''),
			remainingSec === null || remainingSec === undefined ? null : Math.trunc(Number(remainingSec)),
			messageId ? String(messageId) : null,
			String(excerpt ?? '').slice(0, 500),
		);
	}

	function logInvite({
		ts = Date.now(),
		userId,
		userTag = '',
		channelId,
		inviteCode,
		targetGuildId = null,
		source = 'create',
		action = 'deleted',
	}) {
		stmts.insertInviteLog.run(
			ts,
			String(userId ?? ''),
			String(userTag ?? ''),
			String(channelId ?? ''),
			String(inviteCode ?? ''),
			targetGuildId ? String(targetGuildId) : null,
			String(source ?? 'create'),
			String(action ?? 'deleted'),
		);
	}

	/**
	 * Атомарно проверяет КД и число страйков за окно (по умолчанию 24 ч),
	 * определяет наказание и записывает КД + лог в одной SQLite-транзакции.
	 */
	function evaluateAndRecordVipPing({
		now = Date.now(),
		userId,
		userTag = '',
		targetUserId,
		channelId = '',
		messageId = null,
		source = 'create',
		outageActive = false,
		dryRun = false,
		cooldownMin = 60,
		repeatTimeoutMin = 15,
		escalateWindowHours = 24,
		escalateCount = 3,
		escalateTimeoutMin = 1440,
		outageTimeoutMin = 60,
		deleteOnRepeat = true,
	}) {
		const uid = String(userId ?? '');
		const tid = String(targetUserId ?? '');
		const cid = String(channelId ?? '');
		const windowSince = now - Math.max(1, escalateWindowHours) * 3_600_000;
		const cdScope = outageActive ? 'vip_outage' : 'vip_user';
		const cdTtlMs = (outageActive ? Math.max(1, outageTimeoutMin) : Math.max(1, cooldownMin)) * 60_000;
		const cooldownExpiresAt = now + cdTtlMs;

		db.exec('BEGIN IMMEDIATE');
		try {
			const priorStrikes = Number(stmts.countRecentVipStrikes.get(uid, tid, windowSince)?.n ?? 0);
			const cdRow = stmts.getCooldown.get(cdScope, uid, tid);
			const hasActiveCd = Boolean(cdRow && Number(cdRow.expires_at) > now);
			const strikeNum = priorStrikes + 1;

			let plannedAction;
			let shouldDelete = false;
			let timeoutMin = null;
			let shouldAlertMod = false;

			if (outageActive) {
				shouldDelete = true;
				if (hasActiveCd) {
					plannedAction = 'outage_timeout';
					timeoutMin = Math.max(1, outageTimeoutMin);
				} else {
					plannedAction = 'outage_deleted';
				}
				shouldAlertMod = strikeNum >= Math.max(2, escalateCount);
			} else if (strikeNum >= Math.max(2, escalateCount)) {
				plannedAction = 'escalated';
				shouldDelete = Boolean(deleteOnRepeat);
				timeoutMin = Math.max(1, escalateTimeoutMin);
				shouldAlertMod = true;
			} else if (hasActiveCd) {
				plannedAction = 'timeout';
				shouldDelete = Boolean(deleteOnRepeat);
				timeoutMin = Math.max(1, repeatTimeoutMin);
			} else {
				plannedAction = 'warned';
				shouldDelete = false;
			}

			const action = dryRun ? 'dry_run' : plannedAction;
			const detail = dryRun
				? `planned:${plannedAction};source:${source}`
				: `${outageActive ? 'outage' : 'normal'};source:${source}`;

			if (!dryRun) {
				stmts.upsertCooldown.run(
					cdScope,
					uid,
					tid,
					outageActive ? `VIP(сбой):${tid}` : `VIP:${tid}`,
					cooldownExpiresAt,
					uid,
					cid,
					now,
				);
			}

			stmts.insertVipLog.run(
				now,
				uid,
				String(userTag ?? ''),
				tid,
				cid,
				strikeNum,
				action,
				dryRun ? null : timeoutMin,
				detail,
				messageId ? String(messageId) : null,
			);

			db.exec('COMMIT');

			return {
				ts: now,
				userId: uid,
				targetUserId: tid,
				strikeNum,
				action,
				plannedAction,
				dryRun: Boolean(dryRun),
				outageActive: Boolean(outageActive),
				shouldDelete: dryRun ? false : shouldDelete,
				timeoutMin: dryRun ? null : timeoutMin,
				shouldAlertMod: dryRun ? false : shouldAlertMod,
				cooldownExpiresAt,
			};
		} catch (err) {
			try { db.exec('ROLLBACK'); } catch { /* ignore */ }
			throw err;
		}
	}

	function listVipPingLogs({ limit = 50, offset = 0 } = {}) {
		const lim = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)));
		const off = Math.max(0, Math.trunc(Number(offset) || 0));
		const rows = db.prepare(`
			SELECT * FROM vip_ping_logs ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?
		`).all(lim, off);
		const total = db.prepare('SELECT COUNT(*) AS n FROM vip_ping_logs').get()?.n ?? 0;
		return { rows, total: Number(total) };
	}

	// --- Состояние «Режима сбоя SIGame» и подписчики 🔔 ---

	function getOutageState() {
		const row = db.prepare('SELECT * FROM sigame_outage_state WHERE id = 1').get();
		if (!row) {
			return { active: false, startedAt: 0, reason: '', source: 'manual', startedBy: '', pinnedMessages: [] };
		}
		let pinnedMessages = [];
		try { pinnedMessages = JSON.parse(row.pinned_messages || '[]'); } catch { pinnedMessages = []; }
		return {
			active: Boolean(row.active),
			startedAt: Number(row.started_at || 0),
			reason: String(row.reason || ''),
			source: String(row.source || 'manual'),
			startedBy: String(row.started_by || ''),
			pinnedMessages: Array.isArray(pinnedMessages) ? pinnedMessages : [],
		};
	}

	function saveOutageState({ active = false, startedAt = 0, reason = '', source = 'manual', startedBy = '', pinnedMessages = [] }) {
		db.prepare(`
			INSERT INTO sigame_outage_state (id, active, started_at, reason, source, started_by, pinned_messages)
			VALUES (1, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				active = excluded.active,
				started_at = excluded.started_at,
				reason = excluded.reason,
				source = excluded.source,
				started_by = excluded.started_by,
				pinned_messages = excluded.pinned_messages
		`).run(
			active ? 1 : 0,
			Math.trunc(Number(startedAt) || 0),
			String(reason ?? ''),
			String(source ?? 'manual'),
			String(startedBy ?? ''),
			JSON.stringify(Array.isArray(pinnedMessages) ? pinnedMessages : []),
		);
		return getOutageState();
	}

	function toggleOutageSubscriber(channelId, userId, now = Date.now()) {
		const ch = String(channelId ?? '');
		const uid = String(userId ?? '');
		const exists = db.prepare('SELECT 1 FROM outage_subs WHERE channel_id = ? AND user_id = ?').get(ch, uid);
		if (exists) {
			db.prepare('DELETE FROM outage_subs WHERE channel_id = ? AND user_id = ?').run(ch, uid);
			return false;
		}
		db.prepare('INSERT INTO outage_subs (channel_id, user_id, created_at) VALUES (?, ?, ?)').run(ch, uid, now);
		return true;
	}

	function listOutageSubscribers() {
		return db.prepare('SELECT channel_id, user_id, created_at FROM outage_subs ORDER BY created_at ASC').all();
	}

	function countOutageSubscribers() {
		return Number(db.prepare('SELECT COUNT(DISTINCT user_id) AS n FROM outage_subs').get()?.n ?? 0);
	}

	function clearOutageSubscribers() {
		db.prepare('DELETE FROM outage_subs').run();
	}

	// --- Активные сборы (#поиск-игроков) и события анти-абуза ---

	function insertActiveGather(g) {
		db.prepare(`
			INSERT INTO active_gathers (
				id, guild_id, channel_id, message_id, webhook_id,
				author_id, author_tag, voice_id, voice_name,
				base_text, room_info, pack_password, pack_name, lobby_url,
				role_ids, status, closed_at, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).run(
			String(g.id),
			String(g.guildId ?? ''),
			String(g.channelId ?? ''),
			String(g.messageId ?? ''),
			String(g.webhookId ?? ''),
			String(g.authorId ?? ''),
			String(g.authorTag ?? ''),
			g.voiceId ? String(g.voiceId) : null,
			String(g.voiceName ?? ''),
			String(g.baseText ?? ''),
			String(g.roomInfo ?? ''),
			String(g.packPassword ?? ''),
			String(g.packName ?? ''),
			String(g.lobbyUrl ?? ''),
			JSON.stringify(g.roleIds ?? []),
			String(g.status ?? 'open'),
			g.closedAt ? Math.trunc(Number(g.closedAt)) : null,
			Math.trunc(Number(g.createdAt ?? Date.now())),
			Math.trunc(Number(g.updatedAt ?? Date.now())),
		);
		return getActiveGather(g.id);
	}

	function getActiveGather(id) {
		return db.prepare('SELECT * FROM active_gathers WHERE id = ?').get(String(id ?? '')) ?? null;
	}

	function updateActiveGather(id, patch = {}) {
		const cur = getActiveGather(id);
		if (!cur) return null;
		const next = {
			voice_name: patch.voiceName !== undefined ? String(patch.voiceName) : cur.voice_name,
			base_text: patch.baseText !== undefined ? String(patch.baseText) : cur.base_text,
			room_info: patch.roomInfo !== undefined ? String(patch.roomInfo) : cur.room_info,
			pack_password: patch.packPassword !== undefined ? String(patch.packPassword) : cur.pack_password,
			pack_name: patch.packName !== undefined ? String(patch.packName) : (cur.pack_name ?? ''),
			lobby_url: patch.lobbyUrl !== undefined ? String(patch.lobbyUrl) : cur.lobby_url,
			status: patch.status !== undefined ? String(patch.status) : cur.status,
			closed_at: patch.closedAt !== undefined ? (patch.closedAt === null ? null : Math.trunc(Number(patch.closedAt))) : cur.closed_at,
			updated_at: Math.trunc(Number(patch.updatedAt ?? Date.now())),
		};
		db.prepare(`
			UPDATE active_gathers
			SET voice_name = ?, base_text = ?, room_info = ?, pack_password = ?,
			    pack_name = ?, lobby_url = ?, status = ?, closed_at = ?, updated_at = ?
			WHERE id = ?
		`).run(
			next.voice_name,
			next.base_text,
			next.room_info,
			next.pack_password,
			next.pack_name,
			next.lobby_url,
			next.status,
			next.closed_at,
			next.updated_at,
			String(id),
		);
		return getActiveGather(id);
	}

	function listOpenGathersByVoice(voiceId, sinceTs = 0) {
		return db.prepare(`
			SELECT * FROM active_gathers
			WHERE voice_id = ? AND status IN ('open', 'full') AND created_at >= ?
			ORDER BY created_at DESC
		`).all(String(voiceId ?? ''), Math.trunc(Number(sinceTs) || 0));
	}

	// Все сборы с живой кнопкой войса — для сверки после перезапуска и по таймеру.
	function listOpenVoiceGathers() {
		return db.prepare(`
			SELECT * FROM active_gathers
			WHERE voice_id IS NOT NULL AND voice_id != '' AND status IN ('open', 'full')
			ORDER BY created_at DESC
		`).all();
	}

	// Сборы с войсом живы, пока в комнате кто-то есть, — считаем их все. Сборы
	// без войса никто не закрывает, поэтому их — только свежие, не старше sinceTs.
	function countActiveGathers(sinceTs = 0) {
		return Number(db.prepare(`
			SELECT COUNT(*) AS n FROM active_gathers
			WHERE status IN ('open', 'full')
			  AND ((voice_id IS NOT NULL AND voice_id != '') OR created_at >= ?)
		`).get(Math.trunc(Number(sinceTs) || 0))?.n ?? 0);
	}

	function logGatherEvent({ ts = Date.now(), userId, userTag = '', channelId = '', voiceId = null, gatherId = null, eventType, detail = '' }) {
		db.prepare(`
			INSERT INTO gather_events (ts, user_id, user_tag, channel_id, voice_id, gather_id, event_type, detail)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`).run(
			Math.trunc(Number(ts)),
			String(userId ?? ''),
			String(userTag ?? ''),
			String(channelId ?? ''),
			voiceId ? String(voiceId) : null,
			gatherId ? String(gatherId) : null,
			String(eventType ?? ''),
			String(detail ?? ''),
		);
	}

	function countGatherEvents(userId, eventType, sinceTs = 0) {
		return Number(db.prepare(`
			SELECT COUNT(*) AS n FROM gather_events
			WHERE user_id = ? AND event_type = ? AND ts >= ?
		`).get(String(userId ?? ''), String(eventType ?? ''), Math.trunc(Number(sinceTs) || 0))?.n ?? 0);
	}

	function listGatherEvents({ limit = 50, offset = 0 } = {}) {
		const lim = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)));
		const off = Math.max(0, Math.trunc(Number(offset) || 0));
		const rows = db.prepare(`
			SELECT * FROM gather_events ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?
		`).all(lim, off);
		const total = db.prepare('SELECT COUNT(*) AS n FROM gather_events').get()?.n ?? 0;
		return { rows, total: Number(total) };
	}

	function listPingLogs({ result = '', limit = 50, offset = 0 } = {}) {
		const lim = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)));
		const off = Math.max(0, Math.trunc(Number(offset) || 0));
		if (result && result !== 'all') {
			const rows = db.prepare(`
				SELECT * FROM ping_logs WHERE result = ? ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?
			`).all(result, lim, off);
			const total = db.prepare('SELECT COUNT(*) AS n FROM ping_logs WHERE result = ?').get(result)?.n ?? 0;
			return { rows: rows.map(parsePingLogRow), total: Number(total) };
		}
		const rows = db.prepare(`
			SELECT * FROM ping_logs ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?
		`).all(lim, off);
		const total = db.prepare('SELECT COUNT(*) AS n FROM ping_logs').get()?.n ?? 0;
		return { rows: rows.map(parsePingLogRow), total: Number(total) };
	}

	function listInviteLogs({ limit = 50, offset = 0 } = {}) {
		const lim = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)));
		const off = Math.max(0, Math.trunc(Number(offset) || 0));
		const rows = db.prepare(`
			SELECT * FROM invite_logs ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?
		`).all(lim, off);
		const total = db.prepare('SELECT COUNT(*) AS n FROM invite_logs').get()?.n ?? 0;
		return { rows, total: Number(total) };
	}

	function getStats24h(now = Date.now()) {
		const since = now - 86_400_000;
		const pingRows = db.prepare(`
			SELECT result, COUNT(*) AS n FROM ping_logs WHERE ts >= ? GROUP BY result
		`).all(since);
		const invitesDeleted = db.prepare(`
			SELECT COUNT(*) AS n FROM invite_logs WHERE ts >= ? AND action = 'deleted'
		`).get(since)?.n ?? 0;
		const vipActions = db.prepare(`
			SELECT COUNT(*) AS n FROM vip_ping_logs WHERE ts >= ? AND action != 'dry_run'
		`).get(since)?.n ?? 0;
		const ghostLeaves = db.prepare(`
			SELECT COUNT(*) AS n FROM gather_events WHERE ts >= ? AND event_type = 'ghost_voice_leave'
		`).get(since)?.n ?? 0;
		const pingsByResult = {};
		for (const r of pingRows) {
			pingsByResult[r.result] = Number(r.n);
		}
		return {
			pingsByResult,
			invitesDeleted: Number(invitesDeleted),
			vipActions: Number(vipActions),
			ghostLeaves: Number(ghostLeaves),
			activeGathers: countActiveGathers(now - 2 * 3_600_000),
			activeCooldowns: Number(db.prepare('SELECT COUNT(*) AS n FROM cooldowns WHERE expires_at > ?').get(now)?.n ?? 0),
		};
	}

	// --- Резервные копии Discord-сервера и фоновые задачи ---

	function parseBackupRow(row) {
		if (!row) return null;
		let summary = {};
		let blobHashes = [];
		try { summary = JSON.parse(row.summary_json || '{}'); } catch { summary = {}; }
		try { blobHashes = JSON.parse(row.blob_hashes_json || '[]'); } catch { blobHashes = []; }
		return {
			id: row.id,
			guildId: row.guild_id,
			guildName: row.guild_name,
			kind: row.kind,
			label: row.label,
			pinned: Boolean(row.pinned),
			createdAt: Number(row.created_at),
			verifiedAt: Number(row.verified_at),
			createdBy: row.created_by,
			schemaVersion: Number(row.schema_version || 1),
			structureHash: row.structure_hash,
			manifestFile: row.manifest_file,
			manifestBytes: Number(row.manifest_bytes || 0),
			blobsBytes: Number(row.blobs_bytes || 0),
			summary,
			blobHashes: Array.isArray(blobHashes) ? blobHashes : [],
		};
	}

	function parseBackupJobRow(row) {
		if (!row) return null;
		let options = {};
		let result = {};
		try { options = JSON.parse(row.options_json || '{}'); } catch { options = {}; }
		try { result = JSON.parse(row.result_json || '{}'); } catch { result = {}; }
		return {
			id: row.id,
			type: row.type,
			backupId: row.backup_id || null,
			guildId: row.guild_id,
			status: row.status,
			startedAt: Number(row.started_at),
			finishedAt: row.finished_at !== null && row.finished_at !== undefined ? Number(row.finished_at) : null,
			startedBy: row.started_by,
			stage: row.stage,
			doneSteps: Number(row.done_steps || 0),
			totalSteps: Number(row.total_steps || 0),
			options,
			result,
			error: row.error || '',
		};
	}

	function upsertServerBackup(b) {
		const now = Date.now();
		db.prepare(`
			INSERT INTO server_backups (
				id, guild_id, guild_name, kind, label, pinned,
				created_at, verified_at, created_by, schema_version,
				structure_hash, manifest_file, manifest_bytes, blobs_bytes,
				summary_json, blob_hashes_json
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				guild_name = excluded.guild_name,
				kind = excluded.kind,
				label = excluded.label,
				pinned = excluded.pinned,
				verified_at = excluded.verified_at,
				structure_hash = excluded.structure_hash,
				manifest_file = excluded.manifest_file,
				manifest_bytes = excluded.manifest_bytes,
				blobs_bytes = excluded.blobs_bytes,
				summary_json = excluded.summary_json,
				blob_hashes_json = excluded.blob_hashes_json
		`).run(
			String(b.id),
			String(b.guildId ?? ''),
			String(b.guildName ?? ''),
			String(b.kind ?? 'manual'),
			String(b.label ?? '').slice(0, 120),
			b.pinned ? 1 : 0,
			Math.trunc(Number(b.createdAt ?? now)),
			Math.trunc(Number(b.verifiedAt ?? b.createdAt ?? now)),
			String(b.createdBy ?? ''),
			Math.trunc(Number(b.schemaVersion ?? 1)),
			String(b.structureHash ?? ''),
			String(b.manifestFile ?? ''),
			Math.trunc(Number(b.manifestBytes ?? 0)),
			Math.trunc(Number(b.blobsBytes ?? 0)),
			JSON.stringify(b.summary ?? {}),
			JSON.stringify(Array.isArray(b.blobHashes) ? b.blobHashes : []),
		);
		return getServerBackup(b.id);
	}

	function getServerBackup(id) {
		const row = db.prepare('SELECT * FROM server_backups WHERE id = ?').get(String(id ?? ''));
		return parseBackupRow(row);
	}

	function listServerBackups({ guildId = '', limit = 100, offset = 0 } = {}) {
		const lim = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 100)));
		const off = Math.max(0, Math.trunc(Number(offset) || 0));
		if (guildId) {
			return db.prepare(`
				SELECT * FROM server_backups WHERE guild_id = ?
				ORDER BY created_at DESC LIMIT ? OFFSET ?
			`).all(String(guildId), lim, off).map(parseBackupRow);
		}
		return db.prepare(`
			SELECT * FROM server_backups
			ORDER BY created_at DESC LIMIT ? OFFSET ?
		`).all(lim, off).map(parseBackupRow);
	}

	function updateServerBackup(id, patch = {}) {
		const cur = getServerBackup(id);
		if (!cur) return null;
		const nextLabel = patch.label !== undefined ? String(patch.label ?? '').trim().slice(0, 120) : cur.label;
		const nextPinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : (cur.pinned ? 1 : 0);
		const nextVerified = patch.verifiedAt !== undefined ? Math.trunc(Number(patch.verifiedAt)) : cur.verifiedAt;
		db.prepare(`
			UPDATE server_backups SET label = ?, pinned = ?, verified_at = ? WHERE id = ?
		`).run(nextLabel, nextPinned, nextVerified, String(id));
		return getServerBackup(id);
	}

	function deleteServerBackup(id) {
		const res = db.prepare('DELETE FROM server_backups WHERE id = ?').run(String(id ?? ''));
		return Number(res.changes ?? 0) > 0;
	}

	function listAllBackupBlobHashes() {
		const rows = db.prepare('SELECT blob_hashes_json FROM server_backups').all();
		const set = new Set();
		for (const r of rows) {
			try {
				const arr = JSON.parse(r.blob_hashes_json || '[]');
				if (Array.isArray(arr)) {
					for (const h of arr) {
						if (typeof h === 'string' && h) set.add(h);
					}
				}
			} catch { /* ignore */ }
		}
		return set;
	}

	function insertBackupJob(job) {
		db.prepare(`
			INSERT INTO backup_jobs (
				id, type, backup_id, guild_id, status, started_at, finished_at,
				started_by, stage, done_steps, total_steps, options_json, result_json, error
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).run(
			String(job.id),
			String(job.type ?? 'create'),
			job.backupId ? String(job.backupId) : null,
			String(job.guildId ?? ''),
			String(job.status ?? 'running'),
			Math.trunc(Number(job.startedAt ?? Date.now())),
			job.finishedAt ? Math.trunc(Number(job.finishedAt)) : null,
			String(job.startedBy ?? ''),
			String(job.stage ?? ''),
			Math.trunc(Number(job.doneSteps ?? 0)),
			Math.trunc(Number(job.totalSteps ?? 0)),
			JSON.stringify(job.options ?? {}),
			JSON.stringify(job.result ?? {}),
			String(job.error ?? ''),
		);
		return getBackupJob(job.id);
	}

	function updateBackupJob(id, patch = {}) {
		const cur = getBackupJob(id);
		if (!cur) return null;
		db.prepare(`
			UPDATE backup_jobs
			SET backup_id = ?, status = ?, finished_at = ?, stage = ?,
			    done_steps = ?, total_steps = ?, result_json = ?, error = ?
			WHERE id = ?
		`).run(
			patch.backupId !== undefined ? (patch.backupId ? String(patch.backupId) : null) : cur.backupId,
			patch.status !== undefined ? String(patch.status) : cur.status,
			patch.finishedAt !== undefined ? (patch.finishedAt ? Math.trunc(Number(patch.finishedAt)) : null) : cur.finishedAt,
			patch.stage !== undefined ? String(patch.stage) : cur.stage,
			patch.doneSteps !== undefined ? Math.trunc(Number(patch.doneSteps)) : cur.doneSteps,
			patch.totalSteps !== undefined ? Math.trunc(Number(patch.totalSteps)) : cur.totalSteps,
			patch.result !== undefined ? JSON.stringify(patch.result ?? {}) : JSON.stringify(cur.result ?? {}),
			patch.error !== undefined ? String(patch.error ?? '') : cur.error,
			String(id),
		);
		return getBackupJob(id);
	}

	function getBackupJob(id) {
		const row = db.prepare('SELECT * FROM backup_jobs WHERE id = ?').get(String(id ?? ''));
		return parseBackupJobRow(row);
	}

	function listBackupJobs({ limit = 25 } = {}) {
		const lim = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 25)));
		return db.prepare('SELECT * FROM backup_jobs ORDER BY started_at DESC LIMIT ?').all(lim).map(parseBackupJobRow);
	}

	function markRunningJobsInterrupted(now = Date.now()) {
		db.prepare(`
			UPDATE backup_jobs
			SET status = 'failed', finished_at = ?, error = 'Прервано перезапуском бота'
			WHERE status = 'running'
		`).run(Math.trunc(Number(now)));
	}

	// --- Живой щит (Этап 3: дрифт-отчёты и Anti-Nuke) ---

	function logBackupGuardEvent({
		ts = Date.now(),
		guildId = '',
		eventType = '',
		executorId = '',
		executorTag = '',
		actionTaken = '',
		detail = '',
	}) {
		const res = db.prepare(`
			INSERT INTO backup_guard_events (ts, guild_id, event_type, executor_id, executor_tag, action_taken, detail)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`).run(
			Math.trunc(Number(ts)),
			String(guildId ?? ''),
			String(eventType ?? ''),
			String(executorId ?? ''),
			String(executorTag ?? '').slice(0, 120),
			String(actionTaken ?? '').slice(0, 160),
			String(detail ?? '').slice(0, 1000),
		);
		return Number(res.lastInsertRowid ?? 0);
	}

	function listBackupGuardEvents({ guildId = '', limit = 50, offset = 0 } = {}) {
		const lim = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)));
		const off = Math.max(0, Math.trunc(Number(offset) || 0));
		const rows = guildId
			? db.prepare('SELECT * FROM backup_guard_events WHERE guild_id = ? ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?').all(String(guildId), lim, off)
			: db.prepare('SELECT * FROM backup_guard_events ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?').all(lim, off);
		const total = Number(
			(guildId
				? db.prepare('SELECT COUNT(*) AS n FROM backup_guard_events WHERE guild_id = ?').get(String(guildId))
				: db.prepare('SELECT COUNT(*) AS n FROM backup_guard_events').get())?.n ?? 0,
		);
		return {
			total,
			rows: rows.map(r => ({
				id: Number(r.id),
				ts: Number(r.ts),
				guildId: r.guild_id,
				eventType: r.event_type,
				executorId: r.executor_id,
				executorTag: r.executor_tag,
				actionTaken: r.action_taken,
				detail: r.detail,
			})),
		};
	}

	// --- Инкрементальный архив избранных каналов (Этап 4) ---

	function getChannelArchiveState(channelId) {
		const r = db.prepare('SELECT * FROM channel_archive_state WHERE channel_id = ?').get(String(channelId ?? ''));
		if (!r) return null;
		return {
			channelId: r.channel_id,
			guildId: r.guild_id,
			channelName: r.channel_name,
			channelType: Number(r.channel_type ?? 0),
			lastMessageId: r.last_message_id || '',
			lastSyncedAt: Number(r.last_synced_at ?? 0),
			messageCount: Number(r.message_count ?? 0),
		};
	}

	function listChannelArchiveStates({ guildId = '' } = {}) {
		const rows = guildId
			? db.prepare('SELECT * FROM channel_archive_state WHERE guild_id = ? ORDER BY last_synced_at DESC, channel_name ASC').all(String(guildId))
			: db.prepare('SELECT * FROM channel_archive_state ORDER BY last_synced_at DESC, channel_name ASC').all();
		return rows.map(r => ({
			channelId: r.channel_id,
			guildId: r.guild_id,
			channelName: r.channel_name,
			channelType: Number(r.channel_type ?? 0),
			lastMessageId: r.last_message_id || '',
			lastSyncedAt: Number(r.last_synced_at ?? 0),
			messageCount: Number(r.message_count ?? 0),
		}));
	}

	function upsertArchivedMessages(channelInfo, messages = []) {
		const channelId = String(channelInfo?.channelId ?? '');
		if (!channelId) return { inserted: 0, total: 0 };

		const insertStmt = db.prepare(`
			INSERT INTO archived_messages (
				message_id, guild_id, channel_id, thread_id, thread_name,
				author_id, author_name, author_bot, created_at, edited_at,
				pinned, content, embeds_json, attachments_json
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(message_id) DO UPDATE SET
				edited_at = excluded.edited_at,
				pinned = excluded.pinned,
				content = excluded.content,
				embeds_json = excluded.embeds_json,
				attachments_json = excluded.attachments_json
		`);

		let inserted = 0;
		db.exec('BEGIN IMMEDIATE');
		try {
			for (const m of messages) {
				if (!m?.messageId) continue;
				const exists = db.prepare('SELECT 1 FROM archived_messages WHERE message_id = ?').get(String(m.messageId));
				insertStmt.run(
					String(m.messageId),
					String(channelInfo.guildId ?? m.guildId ?? ''),
					channelId,
					String(m.threadId ?? ''),
					String(m.threadName ?? '').slice(0, 150),
					String(m.authorId ?? ''),
					String(m.authorName ?? '').slice(0, 120),
					m.authorBot ? 1 : 0,
					Math.trunc(Number(m.createdAt ?? Date.now())),
					m.editedAt ? Math.trunc(Number(m.editedAt)) : null,
					m.pinned ? 1 : 0,
					String(m.content ?? ''),
					JSON.stringify(Array.isArray(m.embeds) ? m.embeds : []),
					JSON.stringify(Array.isArray(m.attachments) ? m.attachments : []),
				);
				if (!exists) inserted += 1;
			}

			const total = Number(
				db.prepare('SELECT COUNT(*) AS n FROM archived_messages WHERE channel_id = ?').get(channelId)?.n ?? 0,
			);
			const prev = getChannelArchiveState(channelId);
			let lastMsgId = String(channelInfo.lastMessageId || prev?.lastMessageId || '');
			for (const m of messages) {
				if (m?.messageId && !m.threadId) {
					try {
						if (!lastMsgId || BigInt(m.messageId) > BigInt(lastMsgId)) {
							lastMsgId = String(m.messageId);
						}
					} catch {
						lastMsgId = String(m.messageId);
					}
				}
			}

			db.prepare(`
				INSERT INTO channel_archive_state (
					channel_id, guild_id, channel_name, channel_type,
					last_message_id, last_synced_at, message_count
				) VALUES (?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(channel_id) DO UPDATE SET
					guild_id = excluded.guild_id,
					channel_name = excluded.channel_name,
					channel_type = excluded.channel_type,
					last_message_id = excluded.last_message_id,
					last_synced_at = excluded.last_synced_at,
					message_count = excluded.message_count
			`).run(
				channelId,
				String(channelInfo.guildId ?? prev?.guildId ?? ''),
				String(channelInfo.channelName ?? prev?.channelName ?? '').slice(0, 120),
				Math.trunc(Number(channelInfo.channelType ?? prev?.channelType ?? 0)),
				lastMsgId,
				Math.trunc(Number(channelInfo.syncedAt ?? Date.now())),
				total,
			);

			db.exec('COMMIT');
			return { inserted, total, lastMessageId: lastMsgId };
		} catch (err) {
			db.exec('ROLLBACK');
			throw err;
		}
	}

	function listArchivedMessages(channelId, { limit = 5000, offset = 0 } = {}) {
		const lim = Math.max(1, Math.min(50_000, Math.trunc(Number(limit) || 5000)));
		const off = Math.max(0, Math.trunc(Number(offset) || 0));
		const rows = db.prepare(`
			SELECT * FROM archived_messages
			WHERE channel_id = ?
			ORDER BY created_at ASC, message_id ASC
			LIMIT ? OFFSET ?
		`).all(String(channelId ?? ''), lim, off);
		return rows.map(r => {
			let embeds = [];
			let attachments = [];
			try { embeds = JSON.parse(r.embeds_json || '[]'); } catch { embeds = []; }
			try { attachments = JSON.parse(r.attachments_json || '[]'); } catch { attachments = []; }
			return {
				messageId: r.message_id,
				guildId: r.guild_id,
				channelId: r.channel_id,
				threadId: r.thread_id || '',
				threadName: r.thread_name || '',
				authorId: r.author_id || '',
				authorName: r.author_name || '',
				authorBot: Boolean(r.author_bot),
				createdAt: Number(r.created_at),
				editedAt: r.edited_at ? Number(r.edited_at) : null,
				pinned: Boolean(r.pinned),
				content: r.content || '',
				embeds: Array.isArray(embeds) ? embeds : [],
				attachments: Array.isArray(attachments) ? attachments : [],
			};
		});
	}

	function deleteChannelArchive(channelId) {
		const cid = String(channelId ?? '');
		db.exec('BEGIN IMMEDIATE');
		try {
			const msgRes = db.prepare('DELETE FROM archived_messages WHERE channel_id = ?').run(cid);
			const stRes = db.prepare('DELETE FROM channel_archive_state WHERE channel_id = ?').run(cid);
			db.exec('COMMIT');
			return {
				deletedState: Number(stRes.changes ?? 0) > 0,
				deletedMessages: Number(msgRes.changes ?? 0),
			};
		} catch (err) {
			db.exec('ROLLBACK');
			throw err;
		}
	}

	function cleanup(now = Date.now()) {
		const keepLogsSince = now - 30 * 86_400_000;
		const keepGathersSince = now - 7 * 86_400_000;
		const keepGuardSince = now - 90 * 86_400_000;
		stmts.pruneCooldowns.run(now);
		stmts.prunePingLogs.run(keepLogsSince);
		stmts.pruneInviteLogs.run(keepLogsSince);
		stmts.pruneVipLogs.run(keepLogsSince);
		stmts.pruneGatherEvents.run(keepLogsSince);
		stmts.pruneActiveGathers.run(keepGathersSince);
		stmts.pruneBackupJobs.run(keepLogsSince);
		stmts.pruneGuardEvents.run(keepGuardSince);
	}

	function close() {
		db.close();
	}

	return {
		db,
		getActiveCooldown,
		writeCooldownsAtomic,
		listActiveCooldowns,
		clearCooldown,
		logPing,
		logInvite,
		evaluateAndRecordVipPing,
		listPingLogs,
		listInviteLogs,
		listVipPingLogs,
		getOutageState,
		saveOutageState,
		toggleOutageSubscriber,
		listOutageSubscribers,
		countOutageSubscribers,
		clearOutageSubscribers,
		insertActiveGather,
		getActiveGather,
		updateActiveGather,
		listOpenGathersByVoice,
		listOpenVoiceGathers,
		countActiveGathers,
		logGatherEvent,
		countGatherEvents,
		listGatherEvents,
		getStats24h,
		upsertServerBackup,
		getServerBackup,
		listServerBackups,
		updateServerBackup,
		deleteServerBackup,
		listAllBackupBlobHashes,
		insertBackupJob,
		updateBackupJob,
		getBackupJob,
		listBackupJobs,
		markRunningJobsInterrupted,
		logBackupGuardEvent,
		listBackupGuardEvents,
		getChannelArchiveState,
		listChannelArchiveStates,
		upsertArchivedMessages,
		listArchivedMessages,
		deleteChannelArchive,
		cleanup,
		close,
	};
}

function parsePingLogRow(row) {
	let roleIds = [];
	try {
		roleIds = JSON.parse(row.role_ids || '[]');
	} catch {
		roleIds = [];
	}
	return {
		...row,
		role_ids: roleIds,
	};
}
