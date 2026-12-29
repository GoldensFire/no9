// Защита от спам-пингов защищённых пользователей (по умолчанию — Владимир Хиль).
//
// Как устроено, чтобы не было ложных срабатываний:
// - Проверяются только явные упоминания <@id> / <@!id> в тексте message.content.
//   Обычный Discord Reply на реплику разработчика в живом диалоге НЕ добавляет <@id>
//   в content и поэтому спокойно пропускается.
// - Игнорируются роли иммунитета (bypassRoleIds) и сами защищённые пользователи.
// - Решение, запись КД и инкремент страйков выполняются синхронно в одной SQLite-транзакции
//   до первого await — исключена гонка при двойных отправках.
// - Поддерживает переключение в «Режим сбоя SIGame» через isOutageActive() (Волна 1.2).

import { hasBypassAccess } from './pings.js';

const USER_MENTION_RE = /<@!?(\d{17,21})>/g;
const MAX_TIMEOUT_MIN = 28 * 24 * 60; // лимит Discord: 28 дней
const EPHEMERAL_FLAG = 64;

export function extractDirectUserMentions(content) {
	const ids = new Set();
	const text = String(content ?? '');
	for (const match of text.matchAll(USER_MENTION_RE)) {
		ids.add(match[1]);
	}
	return [...ids];
}

export function formatTimeoutRu(totalMin) {
	const min = Math.max(1, Math.trunc(Number(totalMin) || 1));
	if (min < 60) {
		return `${min} мин`;
	}
	const hours = Math.floor(min / 60);
	const rem = min % 60;
	if (rem === 0) {
		return `${hours} ч`;
	}
	return `${hours} ч ${rem} мин`;
}

function renderTemplate(tpl, vars) {
	return String(tpl ?? '').replace(/\{(\w+)\}/g, (_m, key) => (
		vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : ''
	));
}

function sanitizeExcerpt(raw, maxLen = 300) {
	const clean = String(raw ?? '')
		.replace(/```/g, 'ʼʼʼ')
		.replace(/\s+/g, ' ')
		.trim();
	if (!clean) return '_(пусто)_';
	return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function canModerateInteraction(interaction, config, permissionName) {
	if (!interaction?.guild || !interaction.user) return false;
	if (interaction.guild.ownerId && interaction.user.id === interaction.guild.ownerId) {
		return true;
	}
	if (hasBypassAccess({
		guild: interaction.guild,
		author: interaction.user,
		member: interaction.member,
	}, config)) {
		return true;
	}
	if (typeof interaction.memberPermissions?.has === 'function') {
		try {
			return Boolean(interaction.memberPermissions.has(permissionName));
		} catch {
			return false;
		}
	}
	return false;
}

export function createVipGuard({
	db,
	getConfig,
	isOutageActive = () => false,
	nowFn = () => Date.now(),
	scheduleDelete = null,
}) {
	const scheduleNoticeDelete = scheduleDelete ?? ((msg, delayMs) => {
		const timer = setTimeout(() => {
			msg?.delete?.().catch(() => {});
		}, delayMs);
		timer.unref?.();
	});

	async function sendModerationCard(message, config, decision) {
		const modChannelId = config.vipGuard?.moderationChannelId;
		if (!modChannelId) {
			return false;
		}
		const guild = message.guild;
		let modChannel = guild?.channels?.cache?.get?.(modChannelId) ?? null;
		if (!modChannel && typeof guild?.channels?.fetch === 'function') {
			modChannel = await guild.channels.fetch(modChannelId).catch(() => null);
		}
		if (!modChannel || typeof modChannel.send !== 'function') {
			return false;
		}

		const userId = message.author.id;
		const userTag = message.author.tag || message.author.username || userId;
		const channelId = message.channelId || message.channel?.id || '';
		const windowH = Number(config.vipGuard?.escalateWindowHours || 24);
		const timeoutStr = decision.timeoutMin ? formatTimeoutRu(decision.timeoutMin) : 'нет';
		const modeLabel = decision.outageActive ? 'Режим сбоя SIGame' : 'Обычный режим';

		const embed = {
			title: '🛡️ Спам-пинги защищённого пользователя',
			color: 0xe74c3c,
			description: [
				`**Нарушитель:** <@${userId}> (\`${userTag}\`, ID \`${userId}\`)`,
				`**Кого пинговал:** <@${decision.targetUserId}>`,
				`**Канал:** <#${channelId}>`,
				`**Нарушение:** #${decision.strikeNum} за последние ${windowH} ч (${modeLabel})`,
				`**Авто-наказание:** таймаут на ${timeoutStr}`,
				`**Текст сообщения:** ${sanitizeExcerpt(message.content)}`,
			].join('\n'),
			timestamp: new Date(decision.ts).toISOString(),
		};

		const components = [
			{
				type: 1, // ActionRow
				components: [
					{
						type: 2, // Button
						style: 4, // Danger
						custom_id: `vip:ban:${userId}`,
						label: '🔨 Бан',
					},
					{
						type: 2, // Button
						style: 2, // Secondary
						custom_id: `vip:unmute:${userId}`,
						label: '✅ Снять таймаут',
					},
				],
			},
		];

		try {
			await modChannel.send({
				embeds: [embed],
				components,
				allowedMentions: { parse: [] },
			});
			return true;
		} catch (err) {
			console.warn('[vip-guard] не удалось отправить карточку в канал модерации:', err?.message || err);
			return false;
		}
	}

	async function handleMessage(message, source = 'create', oldMessage = null) {
		if (!message || message.author?.bot || message.webhookId || !message.guild) {
			return { handled: false };
		}

		const config = getConfig();
		const vipCfg = config.vipGuard;
		if (!vipCfg?.enabled) {
			return { handled: false };
		}
		if (config.guildId && message.guild.id !== config.guildId) {
			return { handled: false };
		}

		const protectedIds = vipCfg.protectedUserIds ?? [];
		if (protectedIds.length === 0) {
			return { handled: false };
		}
		if (hasBypassAccess(message, config)) {
			return { handled: false };
		}
		if (protectedIds.includes(message.author.id)) {
			return { handled: false };
		}

		const directIds = extractDirectUserMentions(message.content);
		const targetUserId = directIds.find(id => protectedIds.includes(id));
		if (!targetUserId) {
			return { handled: false };
		}

		// При редактировании не наказываем повторно, если этот же <@id> уже был в исходном тексте
		if (source === 'update' && oldMessage && !oldMessage.partial) {
			const oldDirectIds = extractDirectUserMentions(oldMessage.content);
			if (oldDirectIds.includes(targetUserId)) {
				return { handled: false };
			}
		}

		const now = nowFn();
		const userId = message.author.id;
		const userTag = message.author.tag || message.author.username || userId;
		const channelId = message.channelId || message.channel?.id || '';
		const outageActive = Boolean(isOutageActive());
		const dryRun = Boolean(vipCfg.dryRun);

		// Атомарная проверка + запись КД и страйка ДО первого await
		const decision = db.evaluateAndRecordVipPing({
			now,
			userId,
			userTag,
			targetUserId,
			channelId,
			messageId: message.id,
			source,
			outageActive,
			dryRun,
			cooldownMin: Number(vipCfg.cooldownMin || 60),
			repeatTimeoutMin: Number(vipCfg.repeatTimeoutMin || 15),
			escalateWindowHours: Number(vipCfg.escalateWindowHours || 24),
			escalateCount: Number(vipCfg.escalateCount || 3),
			escalateTimeoutMin: Number(vipCfg.escalateTimeoutMin || 1440),
			outageTimeoutMin: Number(vipCfg.outageTimeoutMin || 60),
			deleteOnRepeat: vipCfg.deleteOnRepeat !== false,
		});

		if (decision.dryRun) {
			return { handled: true, ...decision, deleted: false, timedOut: false, modAlertSent: false };
		}

		let deleted = false;
		if (decision.shouldDelete && typeof message.delete === 'function') {
			try {
				await message.delete();
				deleted = true;
			} catch (err) {
				if (err?.code === 10008 || err?.status === 404) {
					deleted = true;
				} else {
					console.warn('[vip-guard] не удалось удалить сообщение:', err?.message || err);
				}
			}
		}

		let timedOut = false;
		if (decision.timeoutMin > 0) {
			const clampedMin = Math.min(MAX_TIMEOUT_MIN, Math.max(1, decision.timeoutMin));
			const reason = decision.outageActive
				? 'Повторный пинг разработчика во время сбоя SIGame'
				: `Спам-пинги защищённого пользователя (#${decision.strikeNum})`;
			try {
				let member = message.member;
				if ((!member || typeof member.timeout !== 'function') && typeof message.guild?.members?.fetch === 'function') {
					member = await message.guild.members.fetch(userId).catch(() => null);
				}
				if (typeof member?.timeout === 'function') {
					await member.timeout(clampedMin * 60_000, reason);
					timedOut = true;
				}
			} catch (err) {
				console.warn('[vip-guard] не удалось выдать таймаут:', err?.message || err);
			}
		}

		const shouldSendNotice = decision.action !== 'warned' || vipCfg.warnOnFirst !== false;
		let noticeText = '';
		if (shouldSendNotice) {
			const msgs = config.messages ?? {};
			let tpl = msgs.vipFirstPing;
			if (decision.action === 'outage_deleted') tpl = msgs.vipOutagePing;
			else if (decision.action === 'outage_timeout') tpl = msgs.vipOutageRepeatPing;
			else if (decision.action === 'timeout') tpl = msgs.vipRepeatPing;
			else if (decision.action === 'escalated') tpl = msgs.vipEscalatePing;

			noticeText = renderTemplate(tpl, {
				user: `<@${userId}>`,
				target: `<@${targetUserId}>`,
				unix: Math.ceil(decision.cooldownExpiresAt / 1000),
				cooldownMin: Number(vipCfg.cooldownMin || 60),
				timeout: formatTimeoutRu(decision.timeoutMin || 0),
			});

			const notice = await message.channel?.send?.({
				content: noticeText,
				// Упоминаем только нарушителя, чтобы бот сам не пинганул защищённого пользователя
				allowedMentions: { parse: [], users: [userId] },
			}).catch(() => null);

			if (notice) {
				const delaySec = Number(vipCfg.noticeDeleteSec || config.pings?.noticeDeleteSec || 15);
				scheduleNoticeDelete(notice, Math.max(3, delaySec) * 1000);
			}
		}

		let modAlertSent = false;
		if (decision.shouldAlertMod) {
			modAlertSent = await sendModerationCard(message, config, decision);
		}

		return {
			handled: true,
			...decision,
			deleted,
			timedOut,
			modAlertSent,
			text: noticeText,
		};
	}

	async function handleInteraction(interaction) {
		if (!interaction || typeof interaction.customId !== 'string') {
			return false;
		}
		const match = /^vip:(ban|unmute):(\d{17,21})$/.exec(interaction.customId);
		if (!match) {
			return false;
		}

		const [, op, targetUserId] = match;
		const config = getConfig();
		const reqPerm = op === 'ban' ? 'BanMembers' : 'ModerateMembers';

		if (!canModerateInteraction(interaction, config, reqPerm)) {
			await interaction.reply?.({
				content: 'Недостаточно прав для этого действия.',
				flags: EPHEMERAL_FLAG,
			}).catch(() => {});
			return true;
		}

		if (op === 'ban' && (config.vipGuard?.protectedUserIds ?? []).includes(targetUserId)) {
			await interaction.reply?.({
				content: 'Нельзя забанить защищённого пользователя.',
				flags: EPHEMERAL_FLAG,
			}).catch(() => {});
			return true;
		}

		const modTag = interaction.user.tag || interaction.user.username || interaction.user.id;
		const guild = interaction.guild;

		try {
			if (op === 'ban') {
				if (typeof guild?.members?.ban !== 'function') {
					throw new Error('guild.members.ban недоступен');
				}
				await guild.members.ban(targetUserId, {
					reason: `Спам-пинги разработчика (кнопка модератора ${modTag})`,
					deleteMessageSeconds: 3600,
				});
			} else {
				const member = await guild?.members?.fetch?.(targetUserId).catch(() => null);
				if (!member || typeof member.timeout !== 'function') {
					throw new Error('Участник не найден на сервере');
				}
				await member.timeout(null, `Таймаут снят модератором ${modTag}`);
			}
		} catch (err) {
			await interaction.reply?.({
				content: `Не удалось выполнить действие: ${err?.message || err}`,
				flags: EPHEMERAL_FLAG,
			}).catch(() => {});
			return true;
		}

		const statusLine = op === 'ban'
			? `🔨 Забанен модератором <@${interaction.user.id}>`
			: `✅ Таймаут снят модератором <@${interaction.user.id}>`;

		const disabledComponents = (interaction.message?.components ?? []).map(row => ({
			type: 1,
			components: (row.components ?? []).map(btn => ({
				type: 2,
				style: btn.style ?? 2,
				custom_id: btn.customId ?? btn.custom_id,
				label: btn.label,
				disabled: true,
			})),
		}));

		const origEmbed = interaction.message?.embeds?.[0];
		const baseEmbed = origEmbed && typeof origEmbed.toJSON === 'function'
			? origEmbed.toJSON()
			: (origEmbed ? { ...origEmbed } : null);

		const updatedEmbeds = baseEmbed
			? [{
				...baseEmbed,
				color: op === 'ban' ? 0x992d22 : 0x2ecc71,
				description: `${baseEmbed.description || ''}\n\n${statusLine}`.trim(),
			}]
			: undefined;

		if (typeof interaction.update === 'function') {
			await interaction.update({
				...(updatedEmbeds ? { embeds: updatedEmbeds } : { content: statusLine }),
				components: disabledComponents,
				allowedMentions: { parse: [] },
			}).catch(() => {});
		} else {
			await interaction.reply?.({
				content: statusLine,
				flags: EPHEMERAL_FLAG,
				allowedMentions: { parse: [] },
			}).catch(() => {});
		}

		return true;
	}

	return {
		handleMessage,
		handleInteraction,
	};
}
