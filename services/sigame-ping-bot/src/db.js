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

	function cleanup(now = Date.now()) {
		const keepLogsSince = now - 30 * 86_400_000;
		const keepGathersSince = now - 7 * 86_400_000;
		stmts.pruneCooldowns.run(now);
		stmts.prunePingLogs.run(keepLogsSince);
		stmts.pruneInviteLogs.run(keepLogsSince);
		stmts.pruneVipLogs.run(keepLogsSince);
		stmts.pruneGatherEvents.run(keepLogsSince);
		stmts.pruneActiveGathers.run(keepGathersSince);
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
