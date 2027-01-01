// 8-шаговый контроль пингов отслеживаемых ролей (Прокси-роль + Бот).
// Все проверки и запись кулдаунов выполняются синхронно до первого await,
// чтобы исключить гонку (race condition) при двойных отправках.

import { request as undiciRequest } from 'undici';

const ROLE_MENTION_RE = /<@&(\d{17,21})>/g;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export function sanitizeWebhookUsername(raw) {
	let name = String(raw ?? '').trim().replace(/```/g, '');
	// Discord отклоняет вебхуки с подстроками discord / clyde / everyone / here
	name = name.replace(/(discord|clyde|everyone|here)/gi, m => `${m[0]}\u200B${m.slice(1)}`);
	if (name.length > 80) {
		name = name.slice(0, 80).trim();
	}
	return name.length >= 1 ? name : 'Игрок';
}

async function fetchAttachmentBuffer(url, restAgent) {
	const res = await undiciRequest(url, {
		method: 'GET',
		dispatcher: restAgent,
		headersTimeout: 10_000,
		bodyTimeout: 15_000,
	});
	if (res.statusCode < 200 || res.statusCode >= 300) {
		await res.body.dump().catch(() => {});
		throw new Error(`HTTP ${res.statusCode}`);
	}
	const chunks = [];
	let total = 0;
	for await (const chunk of res.body) {
		total += chunk.length;
		if (total > MAX_ATTACHMENT_BYTES) {
			throw new Error('Attachment too large');
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

export function formatRemainingRu(totalSec) {
	const sec = Math.max(1, Math.ceil(totalSec));
	const min = Math.floor(sec / 60);
	const rem = sec % 60;
	if (min <= 0) {
		return `${rem} сек`;
	}
	return `${min} мин ${String(rem).padStart(2, '0')} сек`;
}

function renderTemplate(tpl, vars) {
	return String(tpl ?? '').replace(/\{(\w+)\}/g, (_m, key) => (
		vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : ''
	));
}

export function extractMentionedRoleIds(message) {
	const ids = new Set();
	const content = String(message.content ?? '');
	for (const match of content.matchAll(ROLE_MENTION_RE)) {
		ids.add(match[1]);
	}
	const rolesCol = message.mentions?.roles;
	if (rolesCol) {
		if (typeof rolesCol.keys === 'function') {
			for (const id of rolesCol.keys()) ids.add(String(id));
		} else if (Array.isArray(rolesCol)) {
			for (const r of rolesCol) ids.add(String(typeof r === 'string' ? r : r.id));
		}
	}
	return [...ids];
}

export function hasBypassAccess(message, config) {
	const guild = message.guild;
	if (config.pings?.bypassGuildOwner && guild?.ownerId && message.author?.id === guild.ownerId) {
		return true;
	}
	const bypassSet = new Set(config.bypassRoleIds ?? []);
	if (bypassSet.size === 0) {
		return false;
	}
	const memberRoles = message.member?.roles?.cache ?? message.member?.roles;
	if (!memberRoles) return false;
	if (typeof memberRoles.has === 'function') {
		for (const id of bypassSet) {
			if (memberRoles.has(id)) return true;
		}
		return false;
	}
	if (Array.isArray(memberRoles)) {
		return memberRoles.some(r => bypassSet.has(String(typeof r === 'string' ? r : r.id)));
	}
	return false;
}

export function createPingHandler({
	db,
	getConfig,
	restAgent = undefined,
	gatherTracker = null,
	nowFn = () => Date.now(),
	scheduleDelete = null,
	deleteRetryDelays = [0, 500, 1500],
}) {
	const webhookCache = new Map();

	const scheduleNoticeDelete = scheduleDelete ?? ((msg, delayMs) => {
		const timer = setTimeout(() => {
			msg?.delete?.().catch(() => {});
		}, delayMs);
		timer.unref?.();
	});

	async function deleteMessageReliable(message, label) {
		if (typeof message?.delete !== 'function') {
			return false;
		}
		for (let i = 0; i < deleteRetryDelays.length; i++) {
			const delay = Number(deleteRetryDelays[i]) || 0;
			if (delay > 0) {
				await new Promise(resolve => {
					const timer = setTimeout(resolve, delay);
					timer.unref?.();
				});
			}
			try {
				await message.delete();
				return true;
			} catch (err) {
				// 10008 = Unknown Message (сообщение уже удалено вручную или AutoMod)
				if (err?.code === 10008 || err?.status === 404) {
					return true;
				}
				const isLast = i === deleteRetryDelays.length - 1;
				console.warn(
					`[pings] не удалось удалить сообщение ${message.id || '?'} (${label}, попытка ${i + 1}/${deleteRetryDelays.length}): `
					+ `${err?.code || err?.status || ''} ${err?.message || err}`.trim(),
				);
				if (err?.code === 50013 || err?.status === 403 || isLast) {
					return false;
				}
			}
		}
		return false;
	}

	async function sendRejection(message, config, text) {
		const isLive = config.pings.mode === 'live';
		if (!isLive) {
			return;
		}
		if (config.pings.deleteRejected !== false) {
			await deleteMessageReliable(message, 'rejected');
		}
		const notice = await message.channel?.send?.({
			content: text,
			allowedMentions: { parse: [], users: [message.author.id] },
		}).catch(() => null);
		if (notice) {
			const delayMs = Math.max(3, Number(config.pings.noticeDeleteSec || 15)) * 1000;
			scheduleNoticeDelete(notice, delayMs);
		}
	}

	async function getOrCreateChannelWebhook(channel, forceRefresh = false) {
		if (!channel || typeof channel.fetchWebhooks !== 'function') {
			return null;
		}
		if (forceRefresh) {
			webhookCache.delete(channel.id);
		}
		let hook = webhookCache.get(channel.id);
		if (!hook) {
			const hooks = await channel.fetchWebhooks().catch(() => null);
			hook = hooks?.find(h => h.name === 'SIGame Ping Relay') ?? null;
			if (!hook && typeof channel.createWebhook === 'function') {
				hook = await channel.createWebhook({ name: 'SIGame Ping Relay' }).catch(() => null);
			}
			if (hook) {
				webhookCache.set(channel.id, hook);
			}
		}
		return hook;
	}

	async function buildWebhookFiles(message) {
		if (!message.attachments?.size) return undefined;
		const items = [...message.attachments.values()];
		if (!restAgent) {
			return items.map(a => ({ attachment: a.url, name: a.name || 'file' }));
		}
		const files = [];
		for (const att of items) {
			try {
				const buf = await fetchAttachmentBuffer(att.url, restAgent);
				files.push({ attachment: buf, name: att.name || 'file' });
			} catch {
				// Если вложение не скачалось через прокси, пропускаем, чтобы не потерять сам пинг
			}
		}
		return files.length > 0 ? files : undefined;
	}

	async function deliverViaWebhook(message, matchedItems, realRoleIds, channelCfg = null) {
		const channel = message.channel;
		let hook = await getOrCreateChannelWebhook(channel, false);
		if (!hook) {
			return false;
		}

		let rewritten = String(message.content ?? '');
		for (const item of matchedItems) {
			if (item.role.proxyRoleId && item.role.realRoleId) {
				rewritten = rewritten.replaceAll(`<@&${item.role.proxyRoleId}>`, `<@&${item.role.realRoleId}>`);
			}
		}

		const rawName = message.member?.displayName || message.author?.globalName || message.author?.username || 'Игрок';
		const displayName = sanitizeWebhookUsername(rawName);
		const avatarURL = typeof message.member?.displayAvatarURL === 'function'
			? message.member.displayAvatarURL({ extension: 'png', size: 256 })
			: (typeof message.author?.displayAvatarURL === 'function'
				? message.author.displayAvatarURL({ extension: 'png', size: 256 })
				: undefined);

		const files = await buildWebhookFiles(message);
		const baseContent = rewritten || realRoleIds.map(id => `<@&${id}>`).join(' ');
		const prepared = gatherTracker?.prepareWebhookPayload?.({
			message,
			channelCfg,
			rewrittenContent: baseContent,
		}) ?? null;

		const payload = {
			content: prepared ? prepared.content : baseContent,
			username: displayName,
			avatarURL,
			files,
			...(prepared?.components?.length ? { components: prepared.components } : {}),
			allowedMentions: { parse: [], roles: realRoleIds },
		};

		let sentMsg = null;
		try {
			sentMsg = await hook.send(payload);
		} catch (err) {
			if (payload.components && (err?.code === 50035 || err?.code === 50013)) {
				// Фолбэк на случай не-application-owned вебхука, который не принимает components
				const fallbackPayload = { ...payload, content: baseContent };
				delete fallbackPayload.components;
				sentMsg = await hook.send(fallbackPayload);
			} else {
				// Если кэшированный вебхук был удалён вручную (10015), пересоздаём один раз
				hook = await getOrCreateChannelWebhook(channel, true);
				if (!hook) throw err;
				sentMsg = await hook.send(payload);
			}
		}

		if (prepared && sentMsg) {
			await gatherTracker?.onGatherPosted?.({
				prepared,
				sentMsg,
				hook,
				message,
				matchedItems,
			}).catch(err => console.warn('[pings] gatherTracker.onGatherPosted error:', err?.message || err));
		}

		await deleteMessageReliable(message, 'webhook_relay');
		return true;
	}

	async function deliverSuccess(message, config, matchedItems, channelCfg = null) {
		const realRoleIds = matchedItems.map(m => m.role.realRoleId).filter(Boolean);
		if (realRoleIds.length === 0) return;

		if (config.pings.deliveryMode === 'webhook') {
			const sent = await deliverViaWebhook(message, matchedItems, realRoleIds, channelCfg).catch(() => false);
			if (sent) return;
		}

		const content = realRoleIds.map(id => `<@&${id}>`).join(' ');

		if (typeof message.reply === 'function') {
			await message.reply({
				content,
				allowedMentions: { parse: [], roles: realRoleIds },
			});
		} else {
			await message.channel.send({
				content,
				allowedMentions: { parse: [], roles: realRoleIds },
			});
		}
	}

	async function handleMessage(message) {
		if (!message || message.author?.bot || message.webhookId || !message.guild) {
			return { handled: false };
		}

		const config = getConfig();
		if (config.guildId && message.guild.id !== config.guildId) {
			return { handled: false };
		}
		if (config.pings.mode === 'off') {
			return { handled: false };
		}

		const mentionedIds = extractMentionedRoleIds(message);
		if (mentionedIds.length === 0) {
			return { handled: false };
		}

		// Сопоставляем упомянутые ID с 14 отслеживаемыми ролями (дедупликация по realRoleId)
		const matchedByReal = new Map();
		for (const rawId of mentionedIds) {
			for (const role of config.roles ?? []) {
				if (!role.enabled || !role.realRoleId) continue;
				if (rawId === role.proxyRoleId || rawId === role.realRoleId) {
					const existing = matchedByReal.get(role.realRoleId);
					const viaProxy = rawId === role.proxyRoleId && rawId !== role.realRoleId;
					if (!existing) {
						matchedByReal.set(role.realRoleId, { role, viaProxy });
					} else if (viaProxy) {
						existing.viaProxy = true;
					}
				}
			}
		}

		if (matchedByReal.size === 0) {
			return { handled: false };
		}

		const matchedItems = [...matchedByReal.values()];
		const allRealIds = matchedItems.map(m => m.role.realRoleId);
		const gameItems = matchedItems.filter(m => m.role.kind === 'game');
		const userId = message.author.id;
		const userTag = message.author.tag || message.author.username || userId;
		const channelId = message.channelId || message.channel?.id || '';
		const voiceId = message.member?.voice?.channelId ?? null;
		const isLive = config.pings.mode === 'live';
		const now = nowFn();
		// Что человек написал — в журнал панели (колонка excerpt в ping_logs, src/db.js).
		const excerpt = String(message.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
			|| (message.attachments?.size ? '📎 вложение' : '');

		// Шаг 1. Иммунитет (Модератор и выше)
		if (hasBypassAccess(message, config)) {
			const proxyRelayed = matchedItems.filter(m => m.viaProxy).map(m => m.role.realRoleId);
			db.logPing({
				ts: now,
				userId,
				userTag,
				channelId,
				voiceId,
				roleIds: allRealIds,
				result: 'bypass',
				detail: proxyRelayed.length > 0 ? 'proxy_relayed' : 'direct_real',
				messageId: message.id,
				excerpt,
			});
			if (isLive && proxyRelayed.length > 0) {
				const bypassChCfg = (config.channels ?? []).find(c => c.enabled && c.id === channelId) ?? null;
				let delivered = false;
				if (config.pings.deliveryMode === 'webhook') {
					delivered = await deliverViaWebhook(message, matchedItems, proxyRelayed, bypassChCfg).catch(() => false);
				}
				if (!delivered) {
					const content = proxyRelayed.map(id => `<@&${id}>`).join(' ');
					if (typeof message.reply === 'function') {
						await message.reply({ content, allowedMentions: { parse: [], roles: proxyRelayed } }).catch(() => {});
					} else {
						await message.channel?.send?.({ content, allowedMentions: { parse: [], roles: proxyRelayed } }).catch(() => {});
					}
				}
			}
			return { handled: true, result: 'bypass', relayed: proxyRelayed };
		}

		// Шаг 2. Точная проверка канала (ветки имеют свой channelId и отклоняются здесь)
		const enabledChannels = (config.channels ?? []).filter(c => c.enabled && c.id);
		const channelCfg = enabledChannels.find(c => c.id === channelId) ?? null;
		if (!channelCfg) {
			const channelsList = enabledChannels.map(c => `<#${c.id}>`).join(', ') || 'разрешённых каналах';
			const text = renderTemplate(config.messages.wrongChannel, {
				user: `<@${userId}>`,
				channels: channelsList,
			});
			db.logPing({
				ts: now,
				userId,
				userTag,
				channelId,
				voiceId,
				roleIds: allRealIds,
				result: 'wrong_channel',
				detail: isLive ? 'rejected' : 'dry_run',
				messageId: message.id,
				excerpt,
			});
			await sendRejection(message, config, text);
			return { handled: true, result: 'wrong_channel', text };
		}

		// Шаг 3. Запрет >= 2 игровых ролей одновременно (Ведущий не считается игровой)
		if (config.pings.forbidMultiGameRoles !== false && gameItems.length > 1) {
			const roleNames = gameItems.map(m => `**${m.role.name}**`).join(', ');
			const text = renderTemplate(config.messages.multiRole, {
				user: `<@${userId}>`,
				roles: roleNames,
			});
			db.logPing({
				ts: now,
				userId,
				userTag,
				channelId,
				voiceId,
				roleIds: allRealIds,
				result: 'multi_role',
				detail: gameItems.map(m => m.role.name).join(', '),
				messageId: message.id,
				excerpt,
			});
			await sendRejection(message, config, text);
			return { handled: true, result: 'multi_role', text };
		}

		// Шаг 4. Обязательный войс (только для #поиск-игроков; AFK не считается)
		const afkId = message.guild.afkChannelId ?? null;
		if (channelCfg.requireVoice && (!voiceId || (afkId && voiceId === afkId))) {
			const noVoiceChannels = enabledChannels
				.filter(c => !c.requireVoice)
				.map(c => `<#${c.id}>`)
				.join(' или ') || 'каналы без войса';
			const text = renderTemplate(config.messages.notInVoice, {
				user: `<@${userId}>`,
				channel: `<#${channelId}>`,
				noVoiceChannels,
			});
			db.logPing({
				ts: now,
				userId,
				userTag,
				channelId,
				voiceId,
				roleIds: allRealIds,
				result: 'not_in_voice',
				detail: voiceId && afkId && voiceId === afkId ? 'afk_channel' : 'no_voice',
				messageId: message.id,
				excerpt,
			});
			await sendRejection(message, config, text);
			return { handled: true, result: 'not_in_voice', text };
		}

		// Шаг 5. Атомарная проверка личного КД (20 мин) по всем ролям в сообщении
		const activeUserCds = [];
		for (const item of matchedItems) {
			const row = db.getActiveCooldown('user', userId, item.role.realRoleId, now);
			if (row) {
				const remSec = Math.max(1, Math.ceil((Number(row.expires_at) - now) / 1000));
				activeUserCds.push({
					role: item.role,
					remSec,
					unix: Math.ceil(Number(row.expires_at) / 1000),
				});
			}
		}
		if (activeUserCds.length > 0) {
			const maxRem = Math.max(...activeUserCds.map(c => c.remSec));
			const rolesStr = activeUserCds.length === 1
				? `роль **${activeUserCds[0].role.name}**`
				: `роли ${activeUserCds.map(c => `**${c.role.name}**`).join(', ')}`;
			const detailsStr = activeUserCds.length === 1
				? `<t:${activeUserCds[0].unix}:R>`
				: activeUserCds.map(c => `**${c.role.name}** — <t:${c.unix}:R>`).join('; ');
			const text = renderTemplate(config.messages.userCooldown, {
				user: `<@${userId}>`,
				roles: rolesStr,
				details: detailsStr,
			});
			db.logPing({
				ts: now,
				userId,
				userTag,
				channelId,
				voiceId,
				roleIds: allRealIds,
				result: 'user_cd',
				detail: activeUserCds.map(c => `${c.role.name}:${c.remSec}s`).join(', '),
				remainingSec: maxRem,
				messageId: message.id,
				excerpt,
			});
			await sendRejection(message, config, text);
			return { handled: true, result: 'user_cd', remainingSec: maxRem, text };
		}

		// Шаг 6. Атомарная проверка войс-КД (20 мин) — только в каналах с useVoiceCooldown
		if (channelCfg.useVoiceCooldown && voiceId) {
			const activeVoiceCds = [];
			for (const item of matchedItems) {
				const row = db.getActiveCooldown('voice', voiceId, item.role.realRoleId, now);
				if (row) {
					const remSec = Math.max(1, Math.ceil((Number(row.expires_at) - now) / 1000));
					activeVoiceCds.push({
						role: item.role,
						remSec,
						unix: Math.ceil(Number(row.expires_at) / 1000),
					});
				}
			}
			if (activeVoiceCds.length > 0) {
				const maxRem = Math.max(...activeVoiceCds.map(c => c.remSec));
				const rolesStr = activeVoiceCds.length === 1
					? `роль **${activeVoiceCds[0].role.name}**`
					: `роли ${activeVoiceCds.map(c => `**${c.role.name}**`).join(', ')}`;
				const detailsStr = activeVoiceCds.length === 1
					? `<t:${activeVoiceCds[0].unix}:R>`
					: activeVoiceCds.map(c => `**${c.role.name}** — <t:${c.unix}:R>`).join('; ');
				const text = renderTemplate(config.messages.voiceCooldown, {
					user: `<@${userId}>`,
					voice: `<#${voiceId}>`,
					roles: rolesStr,
					details: detailsStr,
				});
				db.logPing({
					ts: now,
					userId,
					userTag,
					channelId,
					voiceId,
					roleIds: allRealIds,
					result: 'voice_cd',
					detail: activeVoiceCds.map(c => `${c.role.name}:${c.remSec}s`).join(', '),
					remainingSec: maxRem,
					messageId: message.id,
					excerpt,
				});
				await sendRejection(message, config, text);
				return { handled: true, result: 'voice_cd', remainingSec: maxRem, text };
			}
		}

		// Шаг 7. Межролевой КД (по умолчанию 60 с) — только для игровых ролей, Ведущий не участвует
		const interSec = Number(config.pings.interRoleCooldownSec || 0);
		if (gameItems.length === 1 && interSec > 0) {
			const userInter = db.getActiveCooldown('user_any_game', userId, '*', now);
			if (userInter) {
				const remSec = Math.max(1, Math.ceil((Number(userInter.expires_at) - now) / 1000));
				const unix = Math.ceil(Number(userInter.expires_at) / 1000);
				const prevRole = userInter.last_role_name || 'другой роли';
				const text = renderTemplate(config.messages.userInterRoleCooldown, {
					user: `<@${userId}>`,
					prevRole,
					remaining: formatRemainingRu(remSec),
					unix,
				});
				db.logPing({
					ts: now,
					userId,
					userTag,
					channelId,
					voiceId,
					roleIds: allRealIds,
					result: 'user_inter_role_cd',
					detail: `after:${prevRole}`,
					remainingSec: remSec,
					messageId: message.id,
					excerpt,
				});
				await sendRejection(message, config, text);
				return { handled: true, result: 'user_inter_role_cd', remainingSec: remSec, text };
			}

			if (channelCfg.useVoiceCooldown && config.pings.interRoleAppliesToVoice !== false && voiceId) {
				const voiceInter = db.getActiveCooldown('voice_any_game', voiceId, '*', now);
				if (voiceInter) {
					const remSec = Math.max(1, Math.ceil((Number(voiceInter.expires_at) - now) / 1000));
					const unix = Math.ceil(Number(voiceInter.expires_at) / 1000);
					const prevRole = voiceInter.last_role_name || 'другой роли';
					const text = renderTemplate(config.messages.voiceInterRoleCooldown, {
						user: `<@${userId}>`,
						voice: `<#${voiceId}>`,
						prevRole,
						remaining: formatRemainingRu(remSec),
						unix,
					});
					db.logPing({
						ts: now,
						userId,
						userTag,
						channelId,
						voiceId,
						roleIds: allRealIds,
						result: 'voice_inter_role_cd',
						detail: `after:${prevRole}`,
						remainingSec: remSec,
						messageId: message.id,
						excerpt,
					});
					await sendRejection(message, config, text);
					return { handled: true, result: 'voice_inter_role_cd', remainingSec: remSec, text };
				}
			}
		}

		// Шаг 8. Синхронная запись КД в SQLite ДО первого await (защита от двойной отправки за 50 мс)
		if (!isLive) {
			db.logPing({
				ts: now,
				userId,
				userTag,
				channelId,
				voiceId,
				roleIds: allRealIds,
				result: 'ok',
				detail: 'dry_run',
				messageId: message.id,
				excerpt,
			});
			return { handled: true, result: 'ok', dryRun: true };
		}

		const cdEntries = [];
		const defaultMin = Number(config.pings.defaultCooldownMin || 20);
		for (const item of matchedItems) {
			const ttlMs = Number(item.role.cooldownMin || defaultMin) * 60_000;
			cdEntries.push({
				scope: 'user',
				scopeId: userId,
				roleId: item.role.realRoleId,
				lastRoleName: item.role.name,
				expiresAt: now + ttlMs,
				triggeredBy: userId,
				channelId,
				createdAt: now,
			});
			if (channelCfg.useVoiceCooldown && voiceId) {
				cdEntries.push({
					scope: 'voice',
					scopeId: voiceId,
					roleId: item.role.realRoleId,
					lastRoleName: item.role.name,
					expiresAt: now + ttlMs,
					triggeredBy: userId,
					channelId,
					createdAt: now,
				});
			}
		}

		if (gameItems.length === 1 && interSec > 0) {
			const gameRole = gameItems[0].role;
			cdEntries.push({
				scope: 'user_any_game',
				scopeId: userId,
				roleId: '*',
				lastRoleName: gameRole.name,
				expiresAt: now + interSec * 1000,
				triggeredBy: userId,
				channelId,
				createdAt: now,
			});
			if (channelCfg.useVoiceCooldown && config.pings.interRoleAppliesToVoice !== false && voiceId) {
				cdEntries.push({
					scope: 'voice_any_game',
					scopeId: voiceId,
					roleId: '*',
					lastRoleName: gameRole.name,
					expiresAt: now + interSec * 1000,
					triggeredBy: userId,
					channelId,
					createdAt: now,
				});
			}
		}

		const rollback = db.writeCooldownsAtomic(cdEntries);

		try {
			await deliverSuccess(message, config, matchedItems, channelCfg);
		} catch (err) {
			rollback();
			db.logPing({
				ts: now,
				userId,
				userTag,
				channelId,
				voiceId,
				roleIds: allRealIds,
				result: 'error',
				detail: `send_failed: ${err?.message || err}`,
				messageId: message.id,
				excerpt,
			});
			return { handled: true, result: 'error', error: err?.message || String(err) };
		}

		db.logPing({
			ts: now,
			userId,
			userTag,
			channelId,
			voiceId,
			roleIds: allRealIds,
			result: 'ok',
			detail: config.pings.deliveryMode,
			messageId: message.id,
			excerpt,
		});
		return { handled: true, result: 'ok', roleIds: allRealIds };
	}

	return { handleMessage };
}
