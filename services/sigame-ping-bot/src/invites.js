// Фильтр приглашений на чужие серверы Discord (MESSAGE_CREATE + MESSAGE_UPDATE)
// с мгновенным пропуском свежих войс-инвайтов своего сервера (TempVoice).

import { hasBypassAccess } from './pings.js';

const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD]/g;
const OFFICIAL_INVITE_RE = /(?:https?:\/\/)?(?:www\.)?(?:discord\.gg|discord(?:app)?\.com\/invites?)\/([a-zA-Z0-9-]{2,64})/gi;
const RESOLVED_CACHE_TTL_MS = 10 * 60_000;

function escapeRegExp(str) {
	return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeInviteText(raw) {
	return String(raw ?? '')
		.replace(INVISIBLE_RE, '')
		.replace(/<([^>\s]+)>/g, ' $1 ')
		.replace(/\[[^\]]*\]\(([^)\s]+)\)/g, ' $1 ');
}

export function extractInvites(rawText, blockedDomains = []) {
	const cleaned = normalizeInviteText(rawText);
	const official = new Set();
	const thirdParty = new Set();

	for (const match of cleaned.matchAll(OFFICIAL_INVITE_RE)) {
		if (match[1]) official.add(match[1]);
	}

	const domains = (blockedDomains ?? []).filter(Boolean).map(escapeRegExp);
	if (domains.length > 0) {
		const re = new RegExp(`(?:https?:\\/\\/)?(?:www\\.)?(?:${domains.join('|')})\\/([a-zA-Z0-9._-]{1,64})`, 'gi');
		for (const match of cleaned.matchAll(re)) {
			thirdParty.add(match[0].replace(/^https?:\/\//i, ''));
		}
	}

	return {
		official: [...official],
		thirdParty: [...thirdParty],
	};
}

export function createInviteHandler({ db, getConfig, nowFn = () => Date.now(), scheduleDelete = null }) {
	// Кэш кодов активных приглашений своего сервера (обновляется по INVITE_CREATE / INVITE_DELETE)
	const ownInvites = new Set();
	// 10-минутный кэш проверок через GET /invites/{code}
	const resolvedCache = new Map();

	const scheduleNoticeDelete = scheduleDelete ?? ((msg, delayMs) => {
		const timer = setTimeout(() => {
			msg?.delete?.().catch(() => {});
		}, delayMs);
		timer.unref?.();
	});

	async function syncGuildInvites(guild) {
		if (!guild || typeof guild.invites?.fetch !== 'function') return 0;
		try {
			const invites = await guild.invites.fetch();
			ownInvites.clear();
			for (const inv of invites.values()) {
				if (inv.code) ownInvites.add(inv.code);
			}
			return ownInvites.size;
		} catch (err) {
			console.error('Не удалось загрузить список инвайтов сервера:', err.message);
			return ownInvites.size;
		}
	}

	function onInviteCreate(invite) {
		const config = getConfig();
		if (config.guildId && invite?.guild?.id !== config.guildId) return;
		if (invite?.code) ownInvites.add(invite.code);
	}

	function onInviteDelete(invite) {
		const config = getConfig();
		if (config.guildId && invite?.guild?.id !== config.guildId) return;
		if (invite?.code) ownInvites.delete(invite.code);
	}

	function getCachedResolution(code, now) {
		const item = resolvedCache.get(code);
		if (!item) return null;
		if (item.expiresAt <= now) {
			resolvedCache.delete(code);
			return null;
		}
		return item;
	}

	async function checkOfficialCode(client, guild, code, now) {
		// Шаг 1 (0 мс): vanity URL своего сервера
		if (guild.vanityURLCode && code.toLowerCase() === String(guild.vanityURLCode).toLowerCase()) {
			return { allowed: true, targetGuildId: guild.id };
		}

		// Шаг 2 (0 мс): кэш инвайтов своего сервера (включая свежие TempVoice)
		if (ownInvites.has(code)) {
			return { allowed: true, targetGuildId: guild.id };
		}

		// Шаг 3: 10-минутный кэш + GET /invites/{code}
		const cached = getCachedResolution(code, now);
		if (cached) {
			return cached;
		}

		let result;
		try {
			const invite = await client.fetchInvite(code);
			const targetGuildId = invite?.guild?.id ?? null;
			const inviteType = invite?.type;
			// Разрешаем только приглашения типа Guild (type 0 или undefined в моках с guild.id) на ЭТОТ сервер
			const isGuildInvite = inviteType === undefined || inviteType === 0;
			const allowed = Boolean(isGuildInvite && targetGuildId && targetGuildId === guild.id);
			result = { allowed, targetGuildId };
		} catch {
			// 404 / неизвестный код / Group DM без доступа → запрещаем
			result = { allowed: false, targetGuildId: null };
		}

		resolvedCache.set(code, { ...result, expiresAt: now + RESOLVED_CACHE_TTL_MS });
		if (resolvedCache.size > 2000) {
			for (const [k, v] of resolvedCache) {
				if (v.expiresAt <= now) resolvedCache.delete(k);
			}
		}
		return result;
	}

	async function handleMessage(message, source = 'create') {
		if (!message || message.author?.bot || message.webhookId || !message.guild) {
			return { handled: false };
		}

		const config = getConfig();
		if (!config.invites.enabled) {
			return { handled: false };
		}
		if (config.guildId && message.guild.id !== config.guildId) {
			return { handled: false };
		}
		if (hasBypassAccess(message, config)) {
			return { handled: false };
		}

		const { official, thirdParty } = extractInvites(message.content, config.invites.blockedDomains);
		if (official.length === 0 && thirdParty.length === 0) {
			return { handled: false };
		}

		const now = nowFn();
		let violation = null;

		if (thirdParty.length > 0) {
			violation = { code: thirdParty[0], targetGuildId: null };
		} else {
			for (const code of official) {
				const check = await checkOfficialCode(message.client, message.guild, code, now);
				if (!check.allowed) {
					violation = { code, targetGuildId: check.targetGuildId };
					break;
				}
			}
		}

		if (!violation) {
			return { handled: true, allowed: true };
		}

		const userId = message.author.id;
		const userTag = message.author.tag || message.author.username || userId;
		const channelId = message.channelId || message.channel?.id || '';
		const dryRun = Boolean(config.invites.dryRun);

		if (dryRun) {
			db.logInvite({
				ts: now,
				userId,
				userTag,
				channelId,
				inviteCode: violation.code,
				targetGuildId: violation.targetGuildId,
				source,
				action: 'dry_run',
			});
			return { handled: true, allowed: false, dryRun: true, violation };
		}

		let action = 'deleted';
		try {
			await message.delete?.();
		} catch {
			action = 'error';
		}

		const text = String(config.messages.foreignInvite || '{user}, приглашения на другие серверы запрещены.')
			.replace('{user}', `<@${userId}>`);

		const notice = await message.channel?.send?.({
			content: text,
			allowedMentions: { parse: [], users: [userId] },
		}).catch(() => null);

		if (notice) {
			const delayMs = Math.max(3, Number(config.pings.noticeDeleteSec || 15)) * 1000;
			scheduleNoticeDelete(notice, delayMs);
		}

		db.logInvite({
			ts: now,
			userId,
			userTag,
			channelId,
			inviteCode: violation.code,
			targetGuildId: violation.targetGuildId,
			source,
			action,
		});

		return { handled: true, allowed: false, action, violation };
	}

	async function findForeignInviteInText(rawText, guild, client) {
		const config = getConfig();
		if (!config.invites?.enabled) return null;
		const { official, thirdParty } = extractInvites(rawText, config.invites.blockedDomains);
		if (thirdParty.length > 0) {
			return { code: thirdParty[0], targetGuildId: null };
		}
		if (official.length === 0) return null;
		const now = nowFn();
		for (const code of official) {
			const check = await checkOfficialCode(client, guild, code, now);
			if (!check.allowed) {
				return { code, targetGuildId: check.targetGuildId };
			}
		}
		return null;
	}

	return {
		syncGuildInvites,
		onInviteCreate,
		onInviteDelete,
		handleMessage,
		findForeignInviteInText,
		getCacheStats: () => ({ ownInvites: ownInvites.size, resolvedCache: resolvedCache.size }),
	};
}
