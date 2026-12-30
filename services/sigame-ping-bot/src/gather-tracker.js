// Обогащение сборов в #поиск-игроков (и #поиск-игроков-без-дс):
//   • URL-кнопка быстрого входа в войс с живым счётчиком (N/M);
//   • URL-кнопка «🎮 Лобби SIGame», если в тексте есть ссылка sigame.vladimirkhil.com;
//   • кнопка «✏️ Дополнить» (Discord Modal) для правки webhook-сообщения автором;
//   • кнопка «✅ Набрано» / «🔄 Открыть набор снова» (в течение 30 мин);
//   • живое автообновление по VoiceStateUpdate и закрытие пустой комнаты через 30 с;
//   • анти-абуз «пинганул и ливнул из пустого войса» (проверка через 45 с);
//   • подсказка новичкам про отдельную роль @Ведущий.

import crypto from 'node:crypto';
import { extractMentionedRoleIds, hasBypassAccess } from './pings.js';

const EPHEMERAL_FLAG = 64;
const MAX_DISCORD_CONTENT = 2000;
const SIGAME_LOBBY_RE = /https?:\/\/sigame\.vladimirkhil\.com\/[^\s<>)"'`]*gameId=[^\s<>)"'`]+/i;
const HOST_ASK_RE = /(?:(?:нуж[её]н|нужна|нужны|ищ[её]м|ищу|кто\s+провед[её]т|есть\s+ли|есть|нет|требуется)\s+ведущ[а-яё]*|ведущ(?:ий|его|ая|ую)\s*(?:есть|нужен|нужна|плиз|пж|\?))/i;

export function extractSigameLobbyUrl(text) {
	const match = SIGAME_LOBBY_RE.exec(String(text ?? ''));
	if (!match) return '';
	return match[0].replace(/[.,!?;:]+$/, '');
}

export function asksForHost(text) {
	return HOST_ASK_RE.test(String(text ?? ''));
}

function truncateLabel(str, maxLen) {
	const s = String(str ?? '').trim();
	if (s.length <= maxLen) return s;
	return `${s.slice(0, Math.max(1, maxLen - 1))}…`;
}

function countVoiceHumans(voiceChannel) {
	if (!voiceChannel?.members) return 0;
	let count = 0;
	if (typeof voiceChannel.members.values === 'function') {
		for (const m of voiceChannel.members.values()) {
			if (!m?.user?.bot) count += 1;
		}
		return count;
	}
	if (Array.isArray(voiceChannel.members)) {
		return voiceChannel.members.filter(m => !m?.user?.bot).length;
	}
	return Number(voiceChannel.members.size ?? 0);
}

function hasMemberInVoice(voiceChannel, userId) {
	if (!voiceChannel?.members || !userId) return false;
	if (typeof voiceChannel.members.has === 'function') {
		return voiceChannel.members.has(userId);
	}
	if (Array.isArray(voiceChannel.members)) {
		return voiceChannel.members.some(m => (m?.id ?? m?.user?.id) === userId);
	}
	return false;
}

function canEditGather(interaction, gather, config) {
	if (!interaction?.user || !gather) return false;
	if (interaction.user.id === gather.author_id) return true;
	if (interaction.guild?.ownerId && interaction.user.id === interaction.guild.ownerId) return true;
	if (hasBypassAccess({
		guild: interaction.guild,
		author: interaction.user,
		member: interaction.member,
	}, config)) {
		return true;
	}
	if (typeof interaction.memberPermissions?.has === 'function') {
		try {
			return Boolean(interaction.memberPermissions.has('ManageMessages'));
		} catch {
			return false;
		}
	}
	return false;
}

export function buildVoiceButtonLabel(voiceName, count, userLimit, isFull) {
	const countPart = userLimit > 0 ? `(${count}/${userLimit})` : `(${count} чел.)`;
	const prefix = isFull ? '🟢 ' : '🔊 Зайти · ';
	const maxNameLen = Math.max(8, 80 - prefix.length - countPart.length - 1);
	return `${prefix}${truncateLabel(voiceName || 'Войс', maxNameLen)} ${countPart}`;
}

export function renderGatherMessage({
	gather,
	count = 0,
	userLimit = 0,
}) {
	const isFull = gather.status === 'full' || (gather.status === 'open' && userLimit > 0 && count >= userLimit);
	const voiceName = gather.voice_name || 'Войс';

	const extraLines = [];
	const metaParts = [];
	const roomInfo = String(gather.room_info ?? '').trim();
	const packPassword = String(gather.pack_password ?? '').trim();

	if (roomInfo && !SIGAME_LOBBY_RE.test(roomInfo)) {
		metaParts.push(`🎮 Комната: **${roomInfo}**`);
	}
	if (packPassword) {
		metaParts.push(`🔑 Пароль / пак: **${packPassword}**`);
	}
	if (metaParts.length > 0) {
		extraLines.push(metaParts.join(' · '));
	}

	let statusLine = '';
	if (gather.status === 'closed') {
		statusLine = '-# 🟢 Набрано · игра началась';
	} else if (gather.status === 'finished') {
		statusLine = '-# ⚪ Сбор завершён';
	} else if (gather.status === 'ghost_left') {
		statusLine = '-# ⚠️ Автор покинул войс — комната пуста';
	} else if (gather.voice_id) {
		if (isFull) {
			statusLine = `-# 🟢 Комната заполнена (${count}/${userLimit})`;
		} else {
			const countText = userLimit > 0 ? `${count}/${userLimit}` : `${count} чел.`;
			statusLine = `-# 🔊 ${voiceName} · ${countText} в войсе`;
		}
	}

	if (statusLine) {
		extraLines.push(statusLine);
	}

	const suffix = extraLines.length > 0 ? `\n${extraLines.join('\n')}` : '';
	const maxBase = Math.max(100, MAX_DISCORD_CONTENT - suffix.length);
	let baseText = String(gather.base_text ?? '').trim();
	if (baseText.length > maxBase) {
		baseText = `${baseText.slice(0, maxBase - 1)}…`;
	}
	const content = `${baseText}${suffix}`;

	const buttons = [];
	if (gather.status === 'open' || gather.status === 'full') {
		if (gather.voice_id && gather.guild_id) {
			buttons.push({
				type: 2,
				style: 5, // Link
				url: `https://discord.com/channels/${gather.guild_id}/${gather.voice_id}`,
				label: buildVoiceButtonLabel(voiceName, count, userLimit, isFull),
			});
		}
		if (gather.lobby_url) {
			buttons.push({
				type: 2,
				style: 5, // Link
				url: gather.lobby_url,
				label: '🎮 Лобби SIGame',
			});
		}
		buttons.push(
			{
				type: 2,
				style: 2, // Secondary
				custom_id: `gather:edit:${gather.id}`,
				label: '✏️ Дополнить',
			},
			{
				type: 2,
				style: 3, // Success
				custom_id: `gather:close:${gather.id}`,
				label: '✅ Набрано',
			},
		);
	} else if (gather.status === 'closed') {
		if (gather.lobby_url) {
			buttons.push({
				type: 2,
				style: 5, // Link
				url: gather.lobby_url,
				label: '🎮 Лобби SIGame',
			});
		}
		buttons.push({
			type: 2,
			style: 2, // Secondary
			custom_id: `gather:reopen:${gather.id}`,
			label: '🔄 Открыть набор снова',
		});
	}

	const components = buttons.length > 0 ? [{ type: 1, components: buttons.slice(0, 5) }] : [];
	return { content, components };
}

export function createGatherTracker({
	db,
	getConfig,
	getGuild,
	inviteHandler = null,
	nowFn = () => Date.now(),
	scheduleDelete = null,
}) {
	const webhookCache = new Map();
	const debounceTimers = new Map();
	const emptyTimers = new Map();
	const ghostTimers = new Map();

	const scheduleNoticeDelete = scheduleDelete ?? ((msg, delayMs) => {
		const t = setTimeout(() => msg?.delete?.().catch(() => {}), delayMs);
		t.unref?.();
	});

	async function fetchGuildChannel(guild, channelId) {
		if (!guild || !channelId) return null;
		let ch = guild.channels?.cache?.get?.(channelId) ?? null;
		if (!ch && typeof guild.channels?.fetch === 'function') {
			ch = await guild.channels.fetch(channelId).catch(() => null);
		}
		return ch;
	}

	async function getChannelWebhook(guild, channelId, webhookId) {
		const cached = webhookCache.get(channelId);
		if (cached && (!webhookId || cached.id === webhookId)) {
			return cached;
		}
		const ch = await fetchGuildChannel(guild, channelId);
		if (!ch || typeof ch.fetchWebhooks !== 'function') return null;
		const hooks = await ch.fetchWebhooks().catch(() => null);
		if (!hooks) return null;
		const list = typeof hooks.values === 'function' ? [...hooks.values()] : (Array.isArray(hooks) ? hooks : []);
		const found = (webhookId ? list.find(h => h.id === webhookId) : null)
			?? list.find(h => h.name === 'SIGame Ping Relay')
			?? null;
		if (found) webhookCache.set(channelId, found);
		return found;
	}

	async function editGatherWebhookMessage(guild, gather, { count = 0, userLimit = 0 } = {}) {
		const hook = await getChannelWebhook(guild, gather.channel_id, gather.webhook_id);
		if (!hook || typeof hook.editMessage !== 'function') {
			return false;
		}
		const { content, components } = renderGatherMessage({ gather, count, userLimit });
		try {
			await hook.editMessage(gather.message_id, {
				content,
				components,
				allowedMentions: { parse: [] },
			});
			return true;
		} catch (err) {
			if (err?.code === 10015) {
				webhookCache.delete(gather.channel_id);
			}
			console.warn(`[gather] не удалось обновить сообщение сбора ${gather.id}:`, err?.message || err);
			return false;
		}
	}

	function prepareWebhookPayload({ message, channelCfg, rewrittenContent }) {
		const cfg = getConfig().gather ?? {};
		if (!cfg.enabled) return null;

		const guildId = message.guild?.id || '';
		const voiceId = channelCfg?.requireVoice ? (message.member?.voice?.channelId ?? null) : null;
		const voiceChannel = voiceId
			? (message.member?.voice?.channel ?? message.guild?.channels?.cache?.get?.(voiceId) ?? null)
			: null;
		const lobbyUrl = extractSigameLobbyUrl(rewrittenContent);

		// В каналах без войса обогащаем сбор, если есть хотя бы ссылка на лобби SIGame или это разрешённый канал поиска
		if (!voiceId && !lobbyUrl && !channelCfg) {
			return null;
		}

		const gatherId = `${nowFn().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
		const count = voiceChannel ? Math.max(1, countVoiceHumans(voiceChannel)) : 0;
		const userLimit = Number(voiceChannel?.userLimit ?? 0);
		const voiceName = voiceChannel?.name || 'Голосовой канал';
		const status = voiceId && userLimit > 0 && count >= userLimit ? 'full' : 'open';

		const draftGather = {
			id: gatherId,
			guild_id: guildId,
			channel_id: message.channelId || message.channel?.id || '',
			author_id: message.author?.id || '',
			voice_id: voiceId,
			voice_name: voiceName,
			base_text: rewrittenContent,
			room_info: '',
			pack_password: '',
			lobby_url: lobbyUrl,
			status,
		};

		const { content, components } = renderGatherMessage({
			gather: draftGather,
			count,
			userLimit,
		});

		return {
			gatherId,
			draftGather,
			content,
			components,
		};
	}

	async function runGhostCheck(gatherId) {
		ghostTimers.delete(gatherId);
		const gather = db.getActiveGather(gatherId);
		if (!gather || (gather.status !== 'open' && gather.status !== 'full') || !gather.voice_id) {
			return { checked: false };
		}

		const guild = getGuild?.();
		if (!guild) return { checked: false };

		const voiceCh = await fetchGuildChannel(guild, gather.voice_id);
		const humans = countVoiceHumans(voiceCh);
		const authorStillThere = hasMemberInVoice(voiceCh, gather.author_id);

		// Если автор ушёл И комната пуста -> ghost_voice_leave
		if (!authorStillThere && humans === 0) {
			const now = nowFn();
			const updated = db.updateActiveGather(gatherId, { status: 'ghost_left', updatedAt: now });
			await editGatherWebhookMessage(guild, updated, { count: 0, userLimit: Number(voiceCh?.userLimit ?? 0) });

			db.logGatherEvent({
				ts: now,
				userId: gather.author_id,
				userTag: gather.author_tag,
				channelId: gather.channel_id,
				voiceId: gather.voice_id,
				gatherId,
				eventType: 'ghost_voice_leave',
				detail: `voice:${gather.voice_name}`,
			});

			const textCh = await fetchGuildChannel(guild, gather.channel_id);
			if (textCh && typeof textCh.send === 'function') {
				const notice = await textCh.send({
					content: `<@${gather.author_id}>, вы пинганули игроков и сразу вышли из войса — сбор помечен как пустой.`,
					allowedMentions: { parse: [], users: [gather.author_id] },
				}).catch(() => null);
				if (notice) {
					const delSec = Math.max(3, Number(getConfig().pings?.noticeDeleteSec || 15));
					scheduleNoticeDelete(notice, delSec * 1000);
				}
			}

			// Если повторов >= порога за N дней — тихая заметка в #модерация
			const config = getConfig();
			const gCfg = config.gather ?? {};
			const threshold = Math.max(2, Number(gCfg.ghostAlertThreshold || 3));
			const windowDays = Math.max(1, Number(gCfg.ghostAlertWindowDays || 7));
			const recentCount = db.countGatherEvents(gather.author_id, 'ghost_voice_leave', now - windowDays * 86_400_000);
			const modChId = config.vipGuard?.moderationChannelId || '';

			if (recentCount >= threshold && modChId) {
				const modCh = await fetchGuildChannel(guild, modChId);
				if (modCh && typeof modCh.send === 'function') {
					await modCh.send({
						embeds: [{
							title: '⚠️ Частый выход из войса сразу после пинга',
							color: 0xe67e22,
							description: [
								`**Участник:** <@${gather.author_id}> (\`${gather.author_tag || gather.author_id}\`)`,
								`**Случаев за ${windowDays} дн.:** ${recentCount}`,
								`**Последний войс:** ${gather.voice_name} (канал <#${gather.channel_id}>)`,
							].join('\n'),
							timestamp: new Date(now).toISOString(),
						}],
						allowedMentions: { parse: [] },
					}).catch(() => {});
				}
			}

			return { checked: true, ghostLeft: true, recentCount };
		}

		return { checked: true, ghostLeft: false, humans };
	}

	async function onGatherPosted({ prepared, sentMsg, hook, message, matchedItems }) {
		if (!prepared || !sentMsg?.id) return null;
		const config = getConfig();
		const gCfg = config.gather ?? {};
		const now = nowFn();

		if (hook?.id) {
			webhookCache.set(prepared.draftGather.channel_id, hook);
		}

		const record = {
			id: prepared.gatherId,
			guildId: prepared.draftGather.guild_id,
			channelId: prepared.draftGather.channel_id,
			messageId: sentMsg.id,
			webhookId: hook?.id || '',
			authorId: message.author?.id || '',
			authorTag: message.author?.tag || message.author?.username || '',
			voiceId: prepared.draftGather.voice_id,
			voiceName: prepared.draftGather.voice_name,
			baseText: prepared.draftGather.base_text,
			roomInfo: '',
			packPassword: '',
			lobbyUrl: prepared.draftGather.lobby_url,
			roleIds: (matchedItems ?? []).map(m => m.role.realRoleId).filter(Boolean),
			status: prepared.draftGather.status,
			createdAt: now,
			updatedAt: now,
		};

		db.insertActiveGather(record);

		// Таймер анти-абуза «пинганул и ливнул»
		if (record.voiceId && Number(gCfg.ghostCheckSec ?? 45) > 0) {
			const delayMs = Math.max(5, Number(gCfg.ghostCheckSec || 45)) * 1000;
			const t = setTimeout(() => {
				runGhostCheck(record.id).catch(err => console.warn('[gather] ghost check error:', err?.message || err));
			}, delayMs);
			t.unref?.();
			ghostTimers.set(record.id, t);
		}

		// Подсказка новичкам про @Ведущий (если упомянута только игровая роль и ищут ведущего)
		if (gCfg.hostTipEnabled !== false) {
			const hasComboRole = (matchedItems ?? []).some(m => m.role?.kind === 'combo');
			if (!hasComboRole && asksForHost(record.baseText)) {
				const tip = await message.channel?.send?.({
					content: `💡 <@${record.authorId}>, подсказка: для поиска ведущего на сервере есть отдельная роль **@Ведущий** — её можно пинговать вместе с 1 игровой ролью.`,
					allowedMentions: { parse: [], users: [record.authorId] },
				}).catch(() => null);
				if (tip) {
					scheduleNoticeDelete(tip, 20_000);
				}
			}
		}

		return record;
	}

	async function syncVoiceGatherNow(gatherId) {
		debounceTimers.delete(gatherId);
		const gather = db.getActiveGather(gatherId);
		if (!gather || (gather.status !== 'open' && gather.status !== 'full') || !gather.voice_id) {
			return false;
		}
		const maxMs = Math.max(1, Number(getConfig().gather?.maxActiveHours || 2)) * 3_600_000;
		if (nowFn() - gather.created_at > maxMs) {
			return false;
		}
		const guild = getGuild?.();
		if (!guild) return false;

		const voiceCh = await fetchGuildChannel(guild, gather.voice_id);
		const count = countVoiceHumans(voiceCh);
		const userLimit = Number(voiceCh?.userLimit ?? 0);

		if (count <= 0) {
			scheduleEmptyClose(gather.id);
			return false;
		}

		cancelEmptyClose(gather.id);
		const nextStatus = userLimit > 0 && count >= userLimit ? 'full' : 'open';
		const updated = db.updateActiveGather(gather.id, {
			status: nextStatus,
			voiceName: voiceCh?.name || gather.voice_name,
			updatedAt: nowFn(),
		});
		return editGatherWebhookMessage(guild, updated, { count, userLimit });
	}

	async function finishGatherAsEmpty(gatherId) {
		emptyTimers.delete(gatherId);
		const gather = db.getActiveGather(gatherId);
		if (!gather || (gather.status !== 'open' && gather.status !== 'full')) {
			return false;
		}
		const guild = getGuild?.();
		if (!guild) return false;

		const voiceCh = gather.voice_id ? await fetchGuildChannel(guild, gather.voice_id) : null;
		const count = countVoiceHumans(voiceCh);
		if (voiceCh && count > 0) {
			return false;
		}

		const updated = db.updateActiveGather(gatherId, { status: 'finished', updatedAt: nowFn() });
		return editGatherWebhookMessage(guild, updated, { count: 0, userLimit: 0 });
	}

	function scheduleEmptyClose(gatherId) {
		if (emptyTimers.has(gatherId)) return;
		const delayMs = Math.max(0, Number(getConfig().gather?.emptyCloseSec ?? 30)) * 1000;
		if (delayMs === 0) {
			finishGatherAsEmpty(gatherId).catch(() => {});
			return;
		}
		const t = setTimeout(() => {
			finishGatherAsEmpty(gatherId).catch(() => {});
		}, delayMs);
		t.unref?.();
		emptyTimers.set(gatherId, t);
	}

	function cancelEmptyClose(gatherId) {
		const t = emptyTimers.get(gatherId);
		if (t) {
			clearTimeout(t);
			emptyTimers.delete(gatherId);
		}
	}

	function scheduleVoiceSync(gatherId) {
		if (debounceTimers.has(gatherId)) return;
		const delayMs = Math.max(0, Number(getConfig().gather?.updateDebounceSec ?? 12)) * 1000;
		if (delayMs === 0) {
			syncVoiceGatherNow(gatherId).catch(() => {});
			return;
		}
		const t = setTimeout(() => {
			syncVoiceGatherNow(gatherId).catch(() => {});
		}, delayMs);
		t.unref?.();
		debounceTimers.set(gatherId, t);
	}

	function handleVoiceStateUpdate(oldState, newState) {
		const config = getConfig();
		if (!config.gather?.enabled) return;
		const guildId = newState?.guild?.id || oldState?.guild?.id || '';
		if (config.guildId && guildId !== config.guildId) return;

		const affectedVoices = new Set([oldState?.channelId, newState?.channelId].filter(Boolean));
		if (affectedVoices.size === 0 || oldState?.channelId === newState?.channelId) return;

		const maxMs = Math.max(1, Number(config.gather?.maxActiveHours || 2)) * 3_600_000;
		const since = nowFn() - maxMs;

		for (const voiceId of affectedVoices) {
			const gathers = db.listOpenGathersByVoice(voiceId, since);
			if (gathers.length === 0) continue;
			const guild = newState?.guild || oldState?.guild || getGuild?.();
			const voiceCh = guild?.channels?.cache?.get?.(voiceId) ?? null;
			const count = countVoiceHumans(voiceCh);

			for (const g of gathers) {
				if (count <= 0) {
					scheduleEmptyClose(g.id);
				} else {
					cancelEmptyClose(g.id);
					scheduleVoiceSync(g.id);
				}
			}
		}
	}

	async function handleChannelDelete(channel) {
		const config = getConfig();
		if (!config.gather?.enabled || !channel?.id) return;
		if (config.guildId && channel.guild?.id !== config.guildId) return;

		const maxMs = Math.max(1, Number(config.gather?.maxActiveHours || 2)) * 3_600_000;
		const gathers = db.listOpenGathersByVoice(channel.id, nowFn() - maxMs);
		for (const g of gathers) {
			cancelEmptyClose(g.id);
			const updated = db.updateActiveGather(g.id, { status: 'finished', updatedAt: nowFn() });
			await editGatherWebhookMessage(channel.guild || getGuild?.(), updated, { count: 0, userLimit: 0 });
		}
	}

	async function handleInteraction(interaction) {
		if (!interaction || typeof interaction.customId !== 'string' || !interaction.customId.startsWith('gather:')) {
			return false;
		}
		const config = getConfig();
		const parts = interaction.customId.split(':');
		const op = parts[1];
		const gatherId = parts[2];
		if (!gatherId) return false;

		const gather = db.getActiveGather(gatherId);
		if (!gather) {
			await interaction.reply?.({ content: 'Этот сбор уже устарел или не найден.', flags: EPHEMERAL_FLAG }).catch(() => {});
			return true;
		}

		// 1. Кнопка «✏️ Дополнить» -> открываем Modal
		if (op === 'edit') {
			if (gather.status === 'finished' || gather.status === 'ghost_left') {
				await interaction.reply?.({ content: 'Этот сбор уже завершён.', flags: EPHEMERAL_FLAG }).catch(() => {});
				return true;
			}
			if (!canEditGather(interaction, gather, config)) {
				await interaction.reply?.({ content: 'Редактировать сбор может только его автор.', flags: EPHEMERAL_FLAG }).catch(() => {});
				return true;
			}
			await interaction.showModal?.({
				custom_id: `gather:edit_modal:${gatherId}`,
				title: 'Дополнить сбор',
				components: [
					{
						type: 1,
						components: [{
							type: 4,
							custom_id: 'base_text',
							label: 'Текст объявления',
							style: 2, // Paragraph
							required: true,
							max_length: 1500,
							value: String(gather.base_text ?? '').slice(0, 1500),
						}],
					},
					{
						type: 1,
						components: [{
							type: 4,
							custom_id: 'room_info',
							label: 'Комната SIGame или ссылка на лобби',
							style: 1, // Short
							required: false,
							max_length: 250,
							placeholder: 'Название комнаты или https://sigame.vladimirkhil.com/?gameId=...',
							value: String(gather.room_info ?? '').slice(0, 250),
						}],
					},
					{
						type: 1,
						components: [{
							type: 4,
							custom_id: 'pack_password',
							label: 'Пароль / название пака',
							style: 1, // Short
							required: false,
							max_length: 150,
							placeholder: 'Например: 1234 · Солянка #42',
							value: String(gather.pack_password ?? '').slice(0, 150),
						}],
					},
				],
			}).catch(() => {});
			return true;
		}

		// 2. Отправка Modal «Дополнить сбор»
		if (op === 'edit_modal') {
			if (!canEditGather(interaction, gather, config)) {
				await interaction.reply?.({ content: 'Редактировать сбор может только его автор.', flags: EPHEMERAL_FLAG }).catch(() => {});
				return true;
			}
			const nextBaseText = String(interaction.fields?.getTextInputValue?.('base_text') ?? '').trim();
			const nextRoomInfo = String(interaction.fields?.getTextInputValue?.('room_info') ?? '').trim();
			const nextPackPassword = String(interaction.fields?.getTextInputValue?.('pack_password') ?? '').trim();
			const combined = `${nextBaseText}\n${nextRoomInfo}\n${nextPackPassword}`;

			// Запрещаем дописывать @everyone / @here и новые упоминания ролей
			const origRoles = new Set(extractMentionedRoleIds({ content: gather.base_text }));
			const nextRoles = extractMentionedRoleIds({ content: combined });
			const addedNewRole = nextRoles.some(id => !origRoles.has(id));
			if (/@(?:everyone|here)\b/i.test(combined) || addedNewRole) {
				await interaction.reply?.({
					content: 'Нельзя добавлять новые упоминания ролей, `@everyone` или `@here` при редактировании сбора.',
					flags: EPHEMERAL_FLAG,
				}).catch(() => {});
				return true;
			}

			// Проверяем чужие Discord-инвайты
			if (inviteHandler?.findForeignInviteInText) {
				const foreign = await inviteHandler.findForeignInviteInText(combined, interaction.guild, interaction.client);
				if (foreign) {
					await interaction.reply?.({
						content: 'Приглашения на другие серверы Discord запрещены.',
						flags: EPHEMERAL_FLAG,
					}).catch(() => {});
					return true;
				}
			}

			const nextLobbyUrl = extractSigameLobbyUrl(nextRoomInfo) || extractSigameLobbyUrl(nextBaseText);
			const updated = db.updateActiveGather(gatherId, {
				baseText: nextBaseText || gather.base_text,
				roomInfo: nextRoomInfo,
				packPassword: nextPackPassword,
				lobbyUrl: nextLobbyUrl,
				updatedAt: nowFn(),
			});

			const guild = interaction.guild || getGuild?.();
			const voiceCh = updated.voice_id ? await fetchGuildChannel(guild, updated.voice_id) : null;
			const count = countVoiceHumans(voiceCh);
			const userLimit = Number(voiceCh?.userLimit ?? 0);
			await editGatherWebhookMessage(guild, updated, { count, userLimit });

			await interaction.reply?.({ content: '✅ Сбор обновлён.', flags: EPHEMERAL_FLAG }).catch(() => {});
			return true;
		}

		// 3. Кнопка «✅ Набрано»
		if (op === 'close') {
			if (!canEditGather(interaction, gather, config)) {
				await interaction.reply?.({ content: 'Закрыть сбор может только его автор или модератор.', flags: EPHEMERAL_FLAG }).catch(() => {});
				return true;
			}
			cancelEmptyClose(gatherId);
			const now = nowFn();
			const updated = db.updateActiveGather(gatherId, {
				status: 'closed',
				closedAt: now,
				updatedAt: now,
			});
			await editGatherWebhookMessage(interaction.guild || getGuild?.(), updated);
			await interaction.reply?.({ content: '🟢 Сбор отмечен как набранный.', flags: EPHEMERAL_FLAG }).catch(() => {});
			return true;
		}

		// 4. Кнопка «🔄 Открыть набор снова»
		if (op === 'reopen') {
			if (!canEditGather(interaction, gather, config)) {
				await interaction.reply?.({ content: 'Открыть набор снова может только автор сбора или модератор.', flags: EPHEMERAL_FLAG }).catch(() => {});
				return true;
			}
			const reopenMs = Math.max(1, Number(config.gather?.reopenWindowMin || 30)) * 60_000;
			const now = nowFn();
			if (gather.closed_at && now - gather.closed_at > reopenMs) {
				await interaction.reply?.({
					content: `Окно повторного открытия (${Math.max(1, Number(config.gather?.reopenWindowMin || 30))} мин) уже истекло.`,
					flags: EPHEMERAL_FLAG,
				}).catch(() => {});
				return true;
			}

			const guild = interaction.guild || getGuild?.();
			const voiceCh = gather.voice_id ? await fetchGuildChannel(guild, gather.voice_id) : null;
			const count = countVoiceHumans(voiceCh);
			const userLimit = Number(voiceCh?.userLimit ?? 0);
			const nextStatus = gather.voice_id && userLimit > 0 && count >= userLimit ? 'full' : 'open';

			const updated = db.updateActiveGather(gatherId, {
				status: nextStatus,
				closedAt: null,
				updatedAt: now,
			});
			await editGatherWebhookMessage(guild, updated, { count, userLimit });
			await interaction.reply?.({ content: '🔄 Набор снова открыт (без повторного пинга ролей).', flags: EPHEMERAL_FLAG }).catch(() => {});
			return true;
		}

		return false;
	}

	function stop() {
		for (const t of debounceTimers.values()) clearTimeout(t);
		for (const t of emptyTimers.values()) clearTimeout(t);
		for (const t of ghostTimers.values()) clearTimeout(t);
		debounceTimers.clear();
		emptyTimers.clear();
		ghostTimers.clear();
	}

	return {
		prepareWebhookPayload,
		onGatherPosted,
		handleVoiceStateUpdate,
		handleChannelDelete,
		handleInteraction,
		runGhostCheck,
		syncVoiceGatherNow,
		finishGatherAsEmpty,
		stop,
	};
}
