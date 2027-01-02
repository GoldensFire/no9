// Этап 4 — Инкрементальный архив избранных каналов (форум, #модерация, #логи-жалоб, #чат-стаффа)
// с хранением в SQLite (таблицы channel_archive_state / archived_messages)
// и экспортом в читаемый HTML или JSON.

import { maskWebhookUrls, sanitizeEmbed } from './schema.js';

const MAX_PAGES_PER_CHANNEL = 50;

function toArray(collection) {
	if (!collection) return [];
	if (Array.isArray(collection)) return collection;
	if (typeof collection.values === 'function') return [...collection.values()];
	return [];
}

function checkAborted(signal) {
	if (signal?.aborted) {
		const err = new Error('Операция отменена');
		err.name = 'AbortError';
		throw err;
	}
}

function serializeArchiveMessage(msg, { threadId = '', threadName = '' } = {}) {
	const embeds = [];
	for (const e of msg.embeds ?? []) {
		const raw = typeof e?.toJSON === 'function' ? e.toJSON() : e;
		const cleaned = sanitizeEmbed(raw);
		if (cleaned) embeds.push(cleaned);
	}
	const attachments = toArray(msg.attachments).map(a => ({
		name: String(a.name ?? 'file'),
		url: String(a.url ?? ''),
		size: Number(a.size ?? 0),
		contentType: String(a.contentType ?? ''),
	}));

	return {
		messageId: String(msg.id),
		threadId: String(threadId ?? ''),
		threadName: String(threadName ?? ''),
		authorId: String(msg.author?.id ?? ''),
		authorName: String(msg.author?.globalName ?? msg.author?.username ?? msg.author?.tag ?? 'Unknown'),
		authorBot: Boolean(msg.author?.bot),
		createdAt: Number(msg.createdTimestamp ?? Date.now()),
		editedAt: msg.editedTimestamp ? Number(msg.editedTimestamp) : null,
		pinned: Boolean(msg.pinned),
		content: maskWebhookUrls(String(msg.content ?? '')),
		embeds,
		attachments,
	};
}

/**
 * Докачивает сообщения из текстового канала:
 * - если задан afterId: идёт вперёд (after=afterId), собирая только новые сообщения;
 * - если afterId пуст: забирает последние maxMessages сообщений (before=...).
 */
async function fetchIncrementalMessages(channel, { afterId = '', maxMessages = 500, signal = null } = {}) {
	if (!channel || typeof channel.messages?.fetch !== 'function') return [];
	const out = [];

	if (afterId) {
		let cursor = afterId;
		for (let page = 0; page < MAX_PAGES_PER_CHANNEL && out.length < maxMessages; page++) {
			checkAborted(signal);
			const limit = Math.min(100, maxMessages - out.length);
			const batch = await channel.messages.fetch({ limit, after: cursor });
			const arr = toArray(batch).sort((a, b) => Number(a.createdTimestamp ?? 0) - Number(b.createdTimestamp ?? 0));
			if (arr.length === 0) break;
			out.push(...arr);
			const newest = arr[arr.length - 1]?.id;
			if (!newest || newest === cursor || arr.length < limit) break;
			cursor = String(newest);
		}
		return out;
	}

	let before = undefined;
	for (let page = 0; page < MAX_PAGES_PER_CHANNEL && out.length < maxMessages; page++) {
		checkAborted(signal);
		const limit = Math.min(100, maxMessages - out.length);
		const batch = await channel.messages.fetch({ limit, ...(before ? { before } : {}) });
		const arr = toArray(batch);
		if (arr.length === 0) break;
		out.push(...arr);
		if (arr.length < limit) break;
		const oldest = arr.reduce((min, cur) => (
			Number(cur.createdTimestamp ?? Infinity) < Number(min.createdTimestamp ?? Infinity) ? cur : min
		), arr[0]);
		if (!oldest?.id || String(oldest.id) === before) break;
		before = String(oldest.id);
	}

	return out.sort((a, b) => Number(a.createdTimestamp ?? 0) - Number(b.createdTimestamp ?? 0));
}

export async function syncChannelArchive({
	guild,
	db,
	config = {},
	channelIds = null,
	maxMessagesPerSync = null,
	signal = null,
	onProgress = null,
}) {
	if (!guild) throw new Error('Бот не подключён к серверу Discord');
	const arcCfg = config.backup?.archive ?? {};
	const targets = [...new Set(
		(Array.isArray(channelIds) && channelIds.length > 0 ? channelIds : (arcCfg.channelIds ?? []))
			.map(id => String(id ?? '').trim())
			.filter(Boolean),
	)];
	const limitPerCh = Math.max(50, Math.min(5000, Number(maxMessagesPerSync ?? arcCfg.maxMessagesPerSync ?? 500)));

	if (targets.length === 0) {
		return {
			ok: true,
			syncedChannels: 0,
			totalInserted: 0,
			results: [],
			warnings: ['Список каналов архива пуст (укажите backup.archive.channelIds)'],
		};
	}

	const results = [];
	const warnings = [];
	let totalInserted = 0;

	for (let i = 0; i < targets.length; i++) {
		checkAborted(signal);
		const cid = targets[i];
		onProgress?.({ stage: `Архивирование канала ${i + 1}/${targets.length} (${cid})`, doneSteps: i, totalSteps: targets.length });

		let ch = guild.channels?.cache?.get?.(cid) ?? null;
		if (!ch && typeof guild.channels?.fetch === 'function') {
			ch = await guild.channels.fetch(cid).catch(() => null);
		}
		if (!ch) {
			warnings.push(`Канал ${cid} не найден на сервере`);
			continue;
		}

		const chType = Number(ch.type ?? 0);
		const prevState = db.getChannelArchiveState(cid);
		const collected = [];

		try {
			if (chType === 15 || chType === 16) {
				// Форум / медиа-форум: обходим активные и архивные ветки
				const rawThreads = [];
				if (typeof ch.threads?.fetchActive === 'function') {
					const act = await ch.threads.fetchActive().catch(() => null);
					if (act) rawThreads.push(...toArray(act.threads ?? act));
				}
				if (typeof ch.threads?.fetchArchived === 'function') {
					const arch = await ch.threads.fetchArchived({ limit: 50 }).catch(() => null);
					if (arch) rawThreads.push(...toArray(arch.threads ?? arch));
				}
				const seen = new Set();
				for (const th of rawThreads) {
					if (!th?.id || seen.has(String(th.id))) continue;
					seen.add(String(th.id));
					checkAborted(signal);
					const thMsgs = await fetchIncrementalMessages(th, { maxMessages: 100, signal }).catch(() => []);
					for (const m of thMsgs) {
						collected.push(serializeArchiveMessage(m, { threadId: th.id, threadName: th.name || '' }));
					}
				}
			} else {
				const rawMsgs = await fetchIncrementalMessages(ch, {
					afterId: prevState?.lastMessageId || '',
					maxMessages: limitPerCh,
					signal,
				});
				for (const m of rawMsgs) {
					collected.push(serializeArchiveMessage(m));
				}
			}

			const saved = db.upsertArchivedMessages({
				channelId: String(ch.id),
				guildId: String(guild.id),
				channelName: String(ch.name ?? ''),
				channelType: chType,
				syncedAt: Date.now(),
			}, collected);

			totalInserted += saved.inserted;
			results.push({
				channelId: String(ch.id),
				channelName: String(ch.name ?? ''),
				channelType: chType,
				fetched: collected.length,
				inserted: saved.inserted,
				total: saved.total,
				incremental: Boolean(prevState?.lastMessageId),
			});
		} catch (err) {
			if (err?.name === 'AbortError' || signal?.aborted) throw err;
			warnings.push(`Канал #${ch.name || cid}: ${err.message}`);
		}
	}

	onProgress?.({ stage: 'Синхронизация архива завершена', doneSteps: targets.length, totalSteps: targets.length });

	return {
		ok: true,
		syncedChannels: results.length,
		totalInserted,
		results,
		warnings,
	};
}

function escapeHtml(str) {
	return String(str ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function formatIsoTime(ts) {
	try {
		return new Date(Number(ts)).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
	} catch {
		return String(ts);
	}
}

export function renderArchiveHtml(state, messages) {
	const title = `#${state?.channelName || state?.channelId || 'archive'}`;
	const rows = messages.map(m => {
		const threadBadge = m.threadName
			? `<span class="badge badge--thread">🧵 ${escapeHtml(m.threadName)}</span>`
			: '';
		const botBadge = m.authorBot ? '<span class="badge badge--bot">BOT</span>' : '';
		const pinBadge = m.pinned ? '<span class="badge badge--pin">📌</span>' : '';
		const contentHtml = m.content
			? `<div class="msg__content">${escapeHtml(m.content).replace(/\n/g, '<br>')}</div>`
			: '';
		const embedsHtml = (m.embeds ?? []).map(e => {
			const parts = [];
			if (e.title) parts.push(`<div class="embed__title">${escapeHtml(e.title)}</div>`);
			if (e.description) parts.push(`<div class="embed__desc">${escapeHtml(e.description).replace(/\n/g, '<br>')}</div>`);
			if (Array.isArray(e.fields) && e.fields.length > 0) {
				parts.push(e.fields.map(f => `<div class="embed__field"><b>${escapeHtml(f.name)}:</b> ${escapeHtml(f.value)}</div>`).join(''));
			}
			return `<div class="embed">${parts.join('')}</div>`;
		}).join('');
		const attsHtml = (m.attachments ?? []).length > 0
			? `<div class="atts">${m.attachments.map(a => `<span class="att">📎 ${escapeHtml(a.name)}${a.size ? ` (${Math.round(a.size / 1024)} КБ)` : ''}</span>`).join(' ')}</div>`
			: '';
		return `<article class="msg" id="m-${escapeHtml(m.messageId)}">
	<header class="msg__head">
		<strong class="msg__author">${escapeHtml(m.authorName)}</strong>${botBadge}${pinBadge}${threadBadge}
		<time class="msg__time">${escapeHtml(formatIsoTime(m.createdAt))}</time>
		<span class="msg__id">${escapeHtml(m.messageId)}</span>
	</header>
	${contentHtml}${embedsHtml}${attsHtml}
</article>`;
	}).join('\n');

	return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Архив ${escapeHtml(title)}</title>
<style>
:root { color-scheme: dark; }
body { margin: 0; padding: 24px; background: #1e1f22; color: #dbdee1; font: 14px/1.5 system-ui, -apple-system, sans-serif; }
.wrap { max-width: 960px; margin: 0 auto; }
.top { border-bottom: 1px solid #35373c; padding-bottom: 12px; margin-bottom: 18px; }
.top h1 { margin: 0 0 6px; font-size: 20px; }
.meta { color: #949ba4; font-size: 13px; }
.msg { padding: 10px 12px; border-radius: 6px; border: 1px solid #2b2d31; background: #2b2d31; margin-bottom: 8px; }
.msg__head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 4px; }
.msg__author { color: #f2f3f5; }
.msg__time, .msg__id { color: #949ba4; font-size: 12px; }
.msg__id { margin-left: auto; font-family: monospace; }
.msg__content { white-space: pre-wrap; word-break: break-word; }
.badge { font-size: 11px; padding: 1px 6px; border-radius: 4px; font-weight: 600; }
.badge--bot { background: #5865f2; color: #fff; }
.badge--pin { background: #4e5058; color: #fff; }
.badge--thread { background: #383a40; color: #b5bac1; }
.embed { margin-top: 6px; padding: 8px 10px; border-left: 3px solid #5865f2; background: #232428; border-radius: 4px; }
.embed__title { font-weight: 700; margin-bottom: 4px; }
.embed__field { margin-top: 4px; font-size: 13px; }
.atts { margin-top: 6px; display: flex; flex-wrap: wrap; gap: 6px; }
.att { font-size: 12px; padding: 2px 8px; background: #1e1f22; border-radius: 4px; color: #b5bac1; }
</style>
</head>
<body>
<div class="wrap">
	<header class="top">
		<h1>Архив канала ${escapeHtml(title)}</h1>
		<div class="meta">ID канала: ${escapeHtml(state?.channelId || '')} · Сообщений: ${messages.length} · Обновлён: ${escapeHtml(formatIsoTime(state?.lastSyncedAt || Date.now()))}</div>
	</header>
	<main>
		${rows || '<p class="meta">Сообщений в архиве нет.</p>'}
	</main>
</div>
</body>
</html>`;
}

export function exportChannelArchive({ db, channelId, format = 'html' }) {
	const cid = String(channelId ?? '').trim();
	const state = db.getChannelArchiveState(cid);
	if (!state) {
		throw new Error(`Архив канала ${cid} не найден`);
	}
	const messages = db.listArchivedMessages(cid, { limit: 50_000 });
	const safeSlug = String(state.channelName || cid).replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40) || cid;

	if (format === 'json') {
		const payload = JSON.stringify({
			exportedAt: new Date().toISOString(),
			channel: state,
			messageCount: messages.length,
			messages,
		}, null, 2);
		return {
			filename: `archive-${safeSlug}-${cid}.json`,
			contentType: 'application/json; charset=utf-8',
			buffer: Buffer.from(payload, 'utf8'),
		};
	}

	const html = renderArchiveHtml(state, messages);
	return {
		filename: `archive-${safeSlug}-${cid}.html`,
		contentType: 'text/html; charset=utf-8',
		buffer: Buffer.from(html, 'utf8'),
	};
}
