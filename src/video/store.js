// Общий слой D1 для внешних видеоплощадок (VK Видео Live, VK Видео, Rutube):
// таблицы ext_videos и ext_channels + запись найденных паков в pack_streams
// через savePackStreams / linkGames / notifyStreamOwners из src/twitch/store.js.

import { askRows } from '../../scripts/deploy/d1.js';
import { PLATFORM_PREFIX } from '../stream-platform.js';
import { ensureSchema, linkGames, notifyStreamOwners, parseTwitchChannelLogin, savePackStreams } from '../twitch/store.js';

const EXT_SCHEMA = [
	`CREATE TABLE IF NOT EXISTS ext_videos (
		vod_id TEXT PRIMARY KEY,
		platform TEXT NOT NULL,
		channel_id TEXT NOT NULL,
		channel_title TEXT NOT NULL DEFAULT '',
		title TEXT NOT NULL DEFAULT '',
		published_at INTEGER NOT NULL,
		length_s INTEGER NOT NULL,
		source TEXT NOT NULL DEFAULT '',
		status TEXT NOT NULL,
		frames INTEGER NOT NULL DEFAULT 0,
		signs INTEGER,
		plan_key TEXT,
		scanned_at INTEGER,
		tries INTEGER NOT NULL DEFAULT 0,
		error TEXT,
		views INTEGER,
		embed_url TEXT,
		embeddable INTEGER NOT NULL DEFAULT 1
	)`,
	'CREATE INDEX IF NOT EXISTS ix_ext_videos_plat_pub ON ext_videos (platform, published_at)',
	'CREATE INDEX IF NOT EXISTS ix_ext_videos_ch ON ext_videos (platform, channel_id)',
	`CREATE TABLE IF NOT EXISTS ext_channels (
		platform TEXT NOT NULL,
		channel_id TEXT NOT NULL,
		title TEXT NOT NULL DEFAULT '',
		twitch_login TEXT,
		source TEXT NOT NULL DEFAULT '',
		sigame_videos INTEGER NOT NULL DEFAULT 0,
		last_checked_at INTEGER,
		added_at INTEGER NOT NULL,
		PRIMARY KEY (platform, channel_id)
	)`,
];

const str = v => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const num = v => (v != null && v !== '' && Number.isFinite(Number(v)) ? String(Math.round(Number(v))) : 'NULL');

export async function ensureExtSchema() {
	await ensureSchema();
	for (const sql of EXT_SCHEMA) await askRows(sql);
}

/** Все уже известные записи площадки: vod_id → строка. */
export async function knownExtVideos(platform) {
	const rows = await askRows(`SELECT vod_id, channel_id, channel_title, title, published_at, length_s, status, plan_key, tries, signs, embed_url
		FROM ext_videos WHERE platform = ${str(platform)}`);
	return new Map(rows.map(r => [String(r.vod_id), r]));
}

/** Все известные каналы площадки. */
export async function knownExtChannels(platform) {
	return await askRows(`SELECT channel_id, title, twitch_login, source, sigame_videos, last_checked_at
		FROM ext_channels WHERE platform = ${str(platform)}`);
}

/**
 * Отдача каналов площадки: сколько видео просмотрено и на скольких нашлись паки из базы.
 *
 * @returns {Promise<Map<string, { scanned: number, withPacks: number }>>}
 */
export async function extChannelYieldStats(platform) {
	const rows = await askRows(`SELECT e.channel_id,
		COUNT(*) AS scanned,
		COUNT(DISTINCT CASE WHEN ps.vod_id IS NOT NULL THEN e.vod_id END) AS with_packs
		FROM ext_videos e
		LEFT JOIN pack_streams ps ON ps.vod_id = e.vod_id
		WHERE e.platform = ${str(platform)} AND e.status = 'done'
		GROUP BY e.channel_id`);
	return new Map(rows.map(r => [String(r.channel_id), {
		scanned: Number(r.scanned || 0),
		withPacks: Number(r.with_packs || 0),
	}]));
}

/**
 * Подтверждённые Twitch-логины для моста socialMedias:
 *   1) twitch_vods (signs >= 5 или есть в pack_streams);
 *   2) twitch_seen_channels (живые SIGame-стримеры, включая ~300 каналов без VOD!);
 *   3) user_twitch (привязанные аккаунты стримеров на сайте);
 *   4) author_texts.twitch (ссылки авторов паков).
 */
export async function confirmedTwitchLogins() {
	const out = new Set();
	const add = raw => {
		const l = String(raw || '').trim().toLowerCase();
		if (l && /^[a-z0-9_]{3,25}$/.test(l)) out.add(l);
	};

	const vodRows = await askRows(`SELECT DISTINCT LOWER(channel) AS login FROM twitch_vods
		WHERE status = 'done' AND (
			signs >= 5
			OR vod_id IN (SELECT DISTINCT vod_id FROM pack_streams WHERE vod_id NOT LIKE '%:%')
		)`);
	for (const r of vodRows) add(r.login);

	try {
		const seenRows = await askRows('SELECT DISTINCT LOWER(channel) AS login FROM twitch_seen_channels');
		for (const r of seenRows) add(r.login);
	} catch { /* опционально */ }

	try {
		const utRows = await askRows("SELECT DISTINCT LOWER(login) AS login FROM user_twitch WHERE login IS NOT NULL AND login <> ''");
		for (const r of utRows) add(r.login);
	} catch { /* опционально */ }

	try {
		const atRows = await askRows("SELECT twitch FROM author_texts WHERE twitch IS NOT NULL AND twitch <> ''");
		for (const r of atRows) add(parseTwitchChannelLogin(r.twitch));
	} catch { /* опционально */ }

	return [...out];
}

/** Служебные метки времени и JSON в twitch_kv. */
export async function getKvTime(key) {
	const [row] = await askRows(`SELECT value FROM twitch_kv WHERE key = ${str(key)}`);
	const n = Number(row?.value || 0);
	return Number.isFinite(n) ? n : 0;
}

export async function setKvTime(key, ts = Date.now()) {
	await askRows(`INSERT INTO twitch_kv (key, value, expires_at) VALUES (${str(key)}, ${str(ts)}, NULL)
		ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
}

export async function getKvJson(key, fallback = null) {
	const [row] = await askRows(`SELECT value FROM twitch_kv WHERE key = ${str(key)}`);
	if (!row?.value) return fallback;
	try {
		return JSON.parse(String(row.value));
	} catch {
		return fallback;
	}
}

export async function setKvJson(key, value) {
	await askRows(`INSERT INTO twitch_kv (key, value, expires_at) VALUES (${str(key)}, ${str(JSON.stringify(value))}, NULL)
		ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
}

const TG_QUEUE_MAX = 300;
const tgQueueKey = platform => `tg_queue_${platform}`;

/** Прочитать очередь прямых видео из Telegram-моста для указанной площадки. */
export async function readTelegramQueue(platform) {
	const list = await getKvJson(tgQueueKey(platform), []);
	return Array.isArray(list) ? list : [];
}

/** Добавить новые видео в очередь Telegram-моста в twitch_kv (с лимитом TG_QUEUE_MAX). */
export async function enqueueTelegramVideos(platform, items, knownIds = new Set()) {
	if (!items.length) return 0;
	const existing = await readTelegramQueue(platform);
	const byId = new Map(existing.map(x => [String(x.id), x]));
	const now = Date.now();
	let added = 0;

	for (const item of items) {
		const id = String(item.id || '').trim();
		if (!id || knownIds.has(id)) continue;
		const prev = byId.get(id);
		if (!prev) {
			byId.set(id, {
				id,
				sigameHint: Boolean(item.sigameHint),
				slug: item.slug || '',
				postedAt: item.postedAt || 0,
				source: item.source || 'telegram',
				foundAt: now,
			});
			added++;
		} else if (item.sigameHint && !prev.sigameHint) {
			prev.sigameHint = true;
		}
	}

	if (added > 0) {
		const merged = [...byId.values()]
			.sort((a, b) => (b.postedAt || b.foundAt || 0) - (a.postedAt || a.foundAt || 0))
			.slice(0, TG_QUEUE_MAX);
		await setKvJson(tgQueueKey(platform), merged);
	}
	return added;
}

/** Удалить уже обработанные или известные видео из очереди Telegram-моста. */
export async function pruneTelegramQueue(platform, doneIds) {
	if (!doneIds || doneIds.size === 0) return 0;
	const existing = await readTelegramQueue(platform);
	if (!existing.length) return 0;
	const kept = existing.filter(x => !doneIds.has(String(x.id)));
	const removed = existing.length - kept.length;
	if (removed > 0) {
		await setKvJson(tgQueueKey(platform), kept);
	}
	return removed;
}

/** Сохранить/обновить просмотренные записи в ext_videos. */
export async function saveExtVideos(platform, rows) {
	const now = Date.now();
	for (let i = 0; i < rows.length; i += 30) {
		const values = rows.slice(i, i + 30).map(r => `(${[
			str(r.vodId),
			str(platform),
			str(r.channelId || ''),
			str((r.channelTitle || '').slice(0, 200)),
			str((r.title || '').slice(0, 300)),
			num(r.publishedAt || now),
			num(r.length || 0),
			str(r.source || ''),
			str(r.status),
			num(r.frames || 0),
			num(r.signs),
			str(r.planKey ?? null),
			num(now),
			r.status === 'error' ? '1' : '0',
			str(r.error ? String(r.error).slice(0, 300) : null),
			num(r.views),
			str(r.embedUrl || null),
			r.embeddable === false ? '0' : '1',
		].join(', ')})`);

		await askRows(`INSERT INTO ext_videos (
				vod_id, platform, channel_id, channel_title, title, published_at, length_s, source,
				status, frames, signs, plan_key, scanned_at, tries, error, views, embed_url, embeddable
			) VALUES ${values.join(',\n')}
			ON CONFLICT (vod_id) DO UPDATE SET
				channel_id = CASE WHEN excluded.channel_id <> '' THEN excluded.channel_id ELSE ext_videos.channel_id END,
				channel_title = CASE WHEN excluded.channel_title <> '' THEN excluded.channel_title ELSE ext_videos.channel_title END,
				title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE ext_videos.title END,
				length_s = CASE WHEN excluded.length_s > 0 THEN excluded.length_s ELSE ext_videos.length_s END,
				status = excluded.status,
				frames = excluded.frames,
				signs = COALESCE(excluded.signs, ext_videos.signs),
				plan_key = excluded.plan_key,
				scanned_at = excluded.scanned_at,
				error = excluded.error,
				views = COALESCE(excluded.views, ext_videos.views),
				embed_url = COALESCE(excluded.embed_url, ext_videos.embed_url),
				embeddable = excluded.embeddable,
				tries = CASE WHEN excluded.status = 'error' THEN ext_videos.tries + 1 ELSE ext_videos.tries END`);
	}
}

/** Добавить или обновить каналы в ext_channels. */
export async function upsertExtChannels(platform, channels) {
	const valid = channels.filter(c => c?.channelId && String(c.channelId).trim());
	if (!valid.length) return;
	const now = Date.now();
	for (let i = 0; i < valid.length; i += 40) {
		const values = valid.slice(i, i + 40).map(c => `(${[
			str(platform),
			str(c.channelId),
			str((c.title || '').slice(0, 200)),
			str(c.twitchLogin || null),
			str(c.source || 'search'),
			num(c.sigameDelta || 0),
			num(c.lastCheckedAt ?? null),
			num(now),
		].join(', ')})`);

		await askRows(`INSERT INTO ext_channels (
				platform, channel_id, title, twitch_login, source, sigame_videos, last_checked_at, added_at
			) VALUES ${values.join(',\n')}
			ON CONFLICT (platform, channel_id) DO UPDATE SET
				title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE ext_channels.title END,
				twitch_login = COALESCE(excluded.twitch_login, ext_channels.twitch_login),
				sigame_videos = ext_channels.sigame_videos + excluded.sigame_videos,
				last_checked_at = COALESCE(excluded.last_checked_at, ext_channels.last_checked_at)`);
	}
}

/** Отметить время обхода проверенных каналов. */
export async function markExtChannelsChecked(platform, channelIds) {
	if (!channelIds.length) return;
	const now = Date.now();
	for (let i = 0; i < channelIds.length; i += 50) {
		const ids = channelIds.slice(i, i + 50).map(str).join(', ');
		await askRows(`UPDATE ext_channels SET last_checked_at = ${now}
			WHERE platform = ${str(platform)} AND channel_id IN (${ids})`);
	}
}

/** Сохранить найденные паки внешней записи в pack_streams, склеить столы и оповестить авторов. */
export async function saveExtPackStreams(video, packs) {
	const adapter = {
		id: video.vodId,
		channel: video.channelId,
		channelName: video.channelTitle || video.channelId,
		createdAt: video.publishedAt || Date.now(),
	};
	const fresh = await savePackStreams(adapter, packs);
	const linked = await linkGames(adapter, packs);
	const notified = await notifyStreamOwners(adapter, fresh);
	return { fresh, linked, notified };
}

/** Живые записи указанной площадки в pack_streams (возвращает полные vod_id с префиксом). */
export async function aliveExtVideos(platform) {
	const prefix = PLATFORM_PREFIX[platform];
	if (!prefix) throw new Error(`aliveExtVideos: неизвестный префикс для ${platform}`);
	const rows = await askRows(`SELECT DISTINCT vod_id FROM pack_streams
		WHERE alive = 1 AND vod_id LIKE ${str(`${prefix}%`)}`);
	return rows.map(r => String(r.vod_id)).filter(Boolean);
}

/**
 * Обновить живость, просмотры и embed_url для записей указанной площадки.
 *
 * @param {string} platform
 * @param {string[]} deadVodIds полные vod_id с префиксом
 * @param {Array<{ vodId: string, views?: number|null, embedUrl?: string|null, embeddable?: boolean }>} liveUpdates
 */
export async function markAliveExt(platform, deadVodIds, liveUpdates = []) {
	const prefix = PLATFORM_PREFIX[platform];
	if (!prefix) throw new Error(`markAliveExt: неизвестный префикс для ${platform}`);
	const now = Date.now();

	for (let i = 0; i < deadVodIds.length; i += 50) {
		const ids = deadVodIds.slice(i, i + 50).map(str).join(', ');
		await askRows(`DELETE FROM pack_streams WHERE vod_id IN (${ids});
			UPDATE ext_videos SET status = 'gone' WHERE vod_id IN (${ids})`);
	}

	for (let i = 0; i < liveUpdates.length; i += 30) {
		const part = liveUpdates.slice(i, i + 30);
		const statements = part.map(v => `UPDATE ext_videos SET
			views = COALESCE(${num(v.views)}, views),
			embed_url = COALESCE(${str(v.embedUrl || null)}, embed_url),
			embeddable = ${v.embeddable === false ? 0 : 1}
			WHERE vod_id = ${str(v.vodId)}`);
		await askRows(statements.join('; '));
	}

	await askRows(`UPDATE pack_streams SET checked_at = ${now}
		WHERE alive = 1 AND vod_id LIKE ${str(`${prefix}%`)}`);
}
