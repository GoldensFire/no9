// Двухконтурный мониторинг серверов SIGame (API + веб-клиент + контент-сервер)
// и «Режим сбоя» с закреплённой карточкой, подпиской «🔔 Уведомить, когда починят»,
// мягким автоответчиком, детектором массовых жалоб в чате и командами /sigame, /outage.

import { hasBypassAccess } from './pings.js';

const EPHEMERAL_FLAG = 64;
const PROBE_TIMEOUT_MS = 8_000;
const MENTION_CHUNK_SIZE = 40;
const SUB_EDIT_DEBOUNCE_MS = 15_000;

const COMPLAINT_RE = /(плох[а-яё]*\s+пакет|ошибк[а-яё]*\s+предзагрузк|сервер[а-яё]*\s+(?:легл[а-яё]*|упал[а-яё]*|сдох[а-яё]*|не\s*работ[а-яё]*|леж[а-яё]*|умер[а-яё]*)|сигейм[а-яё]*\s*(?:лег|лёг|упал|сдох|не\s*работ[а-яё]*|лежит)|sigame\s*(?:down|не\s*работ[а-яё]*)|у\s+всех\s+(?:не\s*грузит[а-яё]*|не\s*работает|вылетает|ошибка|плох[а-яё]*\s+пакет))/i;

export function formatDurationRu(totalSec) {
	const sec = Math.max(0, Math.trunc(Number(totalSec) || 0));
	if (sec < 60) {
		return `${Math.max(1, sec)} сек`;
	}
	const totalMin = Math.floor(sec / 60);
	if (totalMin < 60) {
		return `${totalMin} мин`;
	}
	const hours = Math.floor(totalMin / 60);
	const remMin = totalMin % 60;
	if (remMin === 0) {
		return `${hours} ч`;
	}
	return `${hours} ч ${remMin} мин`;
}

export function isOutageComplaintText(text) {
	return COMPLAINT_RE.test(String(text ?? ''));
}

function sanitizeExcerpt(raw, maxLen = 110) {
	const clean = String(raw ?? '').replace(/```/g, 'ʼʼʼ').replace(/\s+/g, ' ').trim();
	if (!clean) return '';
	return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function renderTemplate(tpl, vars) {
	return String(tpl ?? '').replace(/\{(\w+)\}/g, (_m, key) => (
		vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : ''
	));
}

function truncateLabel(str, maxLen = 80) {
	const s = String(str ?? '').trim();
	return s.length <= maxLen ? s : `${s.slice(0, Math.max(1, maxLen - 1))}…`;
}

function canModerateInteraction(interaction, config) {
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
			return Boolean(interaction.memberPermissions.has('ManageMessages'));
		} catch {
			return false;
		}
	}
	return false;
}

async function probeEndpoint(url, { fetchFn, expectJsonArray = false }) {
	const t0 = Date.now();
	try {
		const res = await fetchFn(url, {
			method: 'GET',
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
		const ms = Date.now() - t0;
		const status = Number(res.status || 0);
		if (expectJsonArray) {
			if (status < 200 || status >= 300) {
				return { ok: false, status, ms, nodes: 0, error: `HTTP ${status}` };
			}
			const data = await res.json().catch(() => null);
			const nodes = Array.isArray(data) ? data.length : 0;
			const ok = nodes > 0;
			return { ok, status, ms, nodes, error: ok ? null : 'Пустой список серверов' };
		}
		const ok = status >= 200 && status < 400;
		return { ok, status, ms, error: ok ? null : `HTTP ${status}` };
	} catch (err) {
		return {
			ok: false,
			status: 0,
			ms: Date.now() - t0,
			nodes: 0,
			error: err?.name === 'TimeoutError' ? 'Таймаут' : (err?.message || 'Ошибка сети'),
		};
	}
}

function fmtProbeShort(probe) {
	if (!probe) return '⚪ Нет данных';
	if (probe.ok) return `🟢 OK · ${probe.ms} мс`;
	return `🔴 Ошибка (${probe.error || `HTTP ${probe.status}`})`;
}

export function buildHealthEmbed(health, outageState, messages = {}) {
	const allOk = Boolean(health?.ok) && !outageState?.active;
	const title = outageState?.active
		? (messages.sigameOutageTitle || '🔴 Активен режим сбоя серверов SIGame')
		: (health?.ok
			? (messages.sigameOkTitle || '🟢 Серверы SIGame работают штатно')
			: (messages.sigameWarnTitle || '🟠 Обнаружены проблемы на серверах SIGame'));

	const lines = [
		`• **API серверов:** ${fmtProbeShort(health?.api)}${health?.api?.ok ? ` (узлов: ${health.api.nodes})` : ''}`,
		`• **Веб-клиент:** ${fmtProbeShort(health?.web)}`,
		`• **Контент-сервер:** ${fmtProbeShort(health?.content)}`,
		`• **Последняя проверка:** <t:${Math.floor((health?.checkedAt || Date.now()) / 1000)}:R>`,
	];

	if (outageState?.active) {
		if (outageState.reason) {
			lines.push(`• **Причина сбоя:** ${outageState.reason}`);
		}
		lines.push(`• **Сбой идёт:** с <t:${Math.floor(outageState.startedAt / 1000)}:t> (<t:${Math.floor(outageState.startedAt / 1000)}:R>)`);
	}

	return {
		title,
		color: outageState?.active ? 0xe74c3c : (allOk ? 0x2ecc71 : 0xe67e22),
		description: lines.join('\n'),
		timestamp: new Date(health?.checkedAt || Date.now()).toISOString(),
	};
}

export function buildOutageCardPayload({ state, health, subCount, resolved = false, endedAt = null, comment = '', messages = {} }) {
	const startUnix = Math.floor((state.startedAt || Date.now()) / 1000);
	const btnSubLabel = truncateLabel(messages.outageBtnSub || '🔔 Уведомить, когда починят');

	if (resolved) {
		const endTs = endedAt || Date.now();
		const endUnix = Math.floor(endTs / 1000);
		const dur = formatDurationRu(Math.max(1, Math.round((endTs - (state.startedAt || endTs)) / 1000)));
		const lines = [
			`Сбой длился **${dur}** (с <t:${startUnix}:t> по <t:${endUnix}:t>).`,
		];
		if (state.reason) lines.push(`**Причина:** ${state.reason}`);
		if (comment) lines.push(`**Комментарий:** ${comment}`);
		return {
			embeds: [{
				title: messages.outageResolvedTitle || '🟢 Сбой завершён',
				color: 0x2ecc71,
				description: lines.join('\n'),
				timestamp: new Date(endTs).toISOString(),
			}],
			components: [{
				type: 1,
				components: [{
					type: 2,
					style: 1,
					custom_id: 'sigame:sub',
					label: btnSubLabel,
					disabled: true,
				}],
			}],
			allowedMentions: { parse: [] },
		};
	}

	const reasonPart = state.reason ? ` (${state.reason})` : '';
	const apiShort = health ? (health.api?.ok ? `🟢 OK (${health.api.ms} мс)` : '🔴 Ошибка') : '⚪ Проверка…';
	const contentShort = health ? (health.content?.ok ? `🟢 OK (${health.content.ms} мс)` : '🔴 Ошибка') : '⚪ Проверка…';

	const bodyTpl = messages.outageBody
		|| 'Сейчас серверы SIGame работают нестабильно или недоступны{reason}.\n\n• **Ваш пак не сломан** — проблема на стороне серверов игры.\n• **Не тегайте разработчика** — о проблеме уже известно (прямые упоминания временно удаляются).\n• Нажмите кнопку ниже — бот упомянет вас, как только серверы снова заработают.';

	const lines = [
		renderTemplate(bodyTpl, { reason: reasonPart }),
		'',
		`**Статус:** API ${apiShort} · Контент ${contentShort} · Начало: <t:${startUnix}:R>`,
		`**Ждут восстановления:** ${subCount} чел.`,
	];

	return {
		embeds: [{
			title: messages.outageTitle || '🔴 Наблюдаются сбои на серверах SIGame',
			color: 0xe74c3c,
			description: lines.join('\n'),
			timestamp: new Date(state.startedAt || Date.now()).toISOString(),
		}],
		components: [{
			type: 1,
			components: [{
				type: 2,
				style: 1,
				custom_id: 'sigame:sub',
				label: btnSubLabel,
			}],
		}],
		allowedMentions: { parse: [] },
	};
}

export function createSigameMonitor({
	db,
	getConfig,
	getGuild,
	fetchFn = globalThis.fetch,
	nowFn = () => Date.now(),
	subDebounceMs = SUB_EDIT_DEBOUNCE_MS,
}) {
	let lastHealth = null;
	let consecutiveFails = 0;
	let consecutiveOk = 0;
	let timer = null;
	let spikeIgnoreUntil = 0;
	let subRefreshTimer = null;

	// RAM-буферы для детектора всплеска жалоб и антифлуда автоответчика
	const complaints = [];
	const lastAutoReplyByChannel = new Map();

	function getOutageState() {
		return db.getOutageState();
	}

	function isOutageActive() {
		return Boolean(db.getOutageState().active);
	}

	async function checkHealth() {
		const cfg = getConfig().sigameMonitor ?? {};
		const apiUrl = cfg.apiUrl || 'https://server2.vladimirkhil.com/api/si/servers/';
		const webUrl = cfg.webUrl || 'https://sigame.vladimirkhil.com/';
		const contentUrl = cfg.contentUrl || 'https://content2.vladimirkhil.com/';

		const [api, web, content] = await Promise.all([
			probeEndpoint(apiUrl, { fetchFn, expectJsonArray: true }),
			probeEndpoint(webUrl, { fetchFn, expectJsonArray: false }),
			probeEndpoint(contentUrl, { fetchFn, expectJsonArray: false }),
		]);

		lastHealth = {
			checkedAt: nowFn(),
			ok: Boolean(api.ok && web.ok && content.ok),
			api,
			web,
			content,
		};
		return lastHealth;
	}

	async function fetchGuildChannel(guild, channelId) {
		if (!guild || !channelId) return null;
		let ch = guild.channels?.cache?.get?.(channelId) ?? null;
		if (!ch && typeof guild.channels?.fetch === 'function') {
			ch = await guild.channels.fetch(channelId).catch(() => null);
		}
		return ch;
	}

	async function refreshPinnedCards() {
		const state = db.getOutageState();
		if (!state.active || state.pinnedMessages.length === 0) return;
		const guild = getGuild?.();
		if (!guild) return;

		const subCount = db.countOutageSubscribers();
		const payload = buildOutageCardPayload({ state, health: lastHealth, subCount, messages: getConfig().messages ?? {} });

		for (const ref of state.pinnedMessages) {
			const ch = await fetchGuildChannel(guild, ref.channelId);
			if (!ch || typeof ch.messages?.fetch !== 'function') continue;
			const msg = await ch.messages.fetch(ref.messageId).catch(() => null);
			if (msg && typeof msg.edit === 'function') {
				await msg.edit(payload).catch(() => {});
			}
		}
	}

	function scheduleSubRefresh() {
		if (subRefreshTimer) return;
		if (subDebounceMs <= 0) {
			refreshPinnedCards().catch(() => {});
			return;
		}
		subRefreshTimer = setTimeout(() => {
			subRefreshTimer = null;
			refreshPinnedCards().catch(() => {});
		}, subDebounceMs);
		subRefreshTimer.unref?.();
	}

	async function activateOutage({ reason = '', source = 'manual', startedBy = '', guild = null } = {}) {
		const cfg = getConfig().sigameMonitor ?? {};
		const targetGuild = guild ?? getGuild?.();
		const prev = db.getOutageState();
		const now = nowFn();
		const cleanReason = String(reason ?? '').trim().slice(0, 200);

		if (prev.active) {
			const updated = db.saveOutageState({
				...prev,
				reason: cleanReason || prev.reason,
			});
			await refreshPinnedCards();
			return { alreadyActive: true, state: updated, postedCount: prev.pinnedMessages.length };
		}

		const nextState = {
			active: true,
			startedAt: now,
			reason: cleanReason,
			source,
			startedBy: String(startedBy ?? ''),
			pinnedMessages: [],
		};

		const payload = buildOutageCardPayload({ state: nextState, health: lastHealth, subCount: 0, messages: getConfig().messages ?? {} });
		const statusChannels = cfg.statusChannelIds ?? [];
		const pinnedMessages = [];

		if (targetGuild) {
			for (const chId of statusChannels) {
				const ch = await fetchGuildChannel(targetGuild, chId);
				if (!ch || typeof ch.send !== 'function') continue;
				const sent = await ch.send(payload).catch(err => {
					console.warn(`[sigame-monitor] не удалось отправить плашку в ${chId}:`, err?.message || err);
					return null;
				});
				if (!sent) continue;
				if (cfg.autoPin !== false && typeof sent.pin === 'function') {
					await sent.pin().catch(() => {});
				}
				pinnedMessages.push({ channelId: chId, messageId: sent.id });
			}
		}

		nextState.pinnedMessages = pinnedMessages;
		db.saveOutageState(nextState);
		lastAutoReplyByChannel.clear();
		complaints.length = 0;

		return { alreadyActive: false, state: nextState, postedCount: pinnedMessages.length };
	}

	async function deactivateOutage({ comment = '', source = 'manual', guild = null } = {}) {
		const prev = db.getOutageState();
		if (!prev.active) {
			return { wasActive: false, notifiedCount: 0 };
		}

		const targetGuild = guild ?? getGuild?.();
		const now = nowFn();
		const cleanComment = String(comment ?? '').trim().slice(0, 200);
		const dur = formatDurationRu(Math.max(1, Math.round((now - (prev.startedAt || now)) / 1000)));
		const subs = db.listOutageSubscribers();

		if (subRefreshTimer) {
			clearTimeout(subRefreshTimer);
			subRefreshTimer = null;
		}

		db.saveOutageState({
			active: false,
			startedAt: 0,
			reason: '',
			source,
			startedBy: '',
			pinnedMessages: [],
		});
		db.clearOutageSubscribers();
		lastAutoReplyByChannel.clear();

		// 1. Открепляем и обновляем плашки
		const msgs = getConfig().messages ?? {};
		const resolvedPayload = buildOutageCardPayload({
			state: prev,
			health: lastHealth,
			subCount: subs.length,
			resolved: true,
			endedAt: now,
			comment: cleanComment,
			messages: msgs,
		});

		const notifiedChannels = new Set();
		if (targetGuild) {
			for (const ref of prev.pinnedMessages ?? []) {
				const ch = await fetchGuildChannel(targetGuild, ref.channelId);
				if (!ch) continue;
				notifiedChannels.add(ref.channelId);
				if (typeof ch.messages?.fetch === 'function') {
					const msg = await ch.messages.fetch(ref.messageId).catch(() => null);
					if (msg) {
						await msg.unpin?.().catch(() => {});
						await msg.edit?.(resolvedPayload).catch(() => {});
					}
				}
			}

			// 2. Группируем подписчиков по каналам и отправляем уведомление о восстановлении
			const byChannel = new Map();
			for (const s of subs) {
				if (!byChannel.has(s.channel_id)) byChannel.set(s.channel_id, []);
				byChannel.get(s.channel_id).push(s.user_id);
			}
			for (const chId of notifiedChannels) {
				if (!byChannel.has(chId)) byChannel.set(chId, []);
			}

			const header = renderTemplate(
				msgs.outageRecovered || '🟢 **Серверы SIGame снова работают!** *(простой: {duration})*',
				{ duration: dur },
			) + (cleanComment ? `\n${cleanComment}` : '');

			for (const [chId, userIds] of byChannel) {
				const ch = await fetchGuildChannel(targetGuild, chId);
				if (!ch || typeof ch.send !== 'function') continue;

				if (userIds.length === 0) {
					await ch.send({ content: header, allowedMentions: { parse: [] } }).catch(() => {});
					continue;
				}

				for (let i = 0; i < userIds.length; i += MENTION_CHUNK_SIZE) {
					const chunk = userIds.slice(i, i + MENTION_CHUNK_SIZE);
					const mentions = chunk.map(id => `<@${id}>`).join(' ');
					const mentionLine = renderTemplate(
						msgs.outageRecoveredMentions || 'Уведомление для тех, кто нажимал 🔔: {mentions}',
						{ mentions },
					);
					const content = i === 0
						? `${header}\n${mentionLine}`
						: `Уведомление 🔔 (продолжение): ${mentions}`;
					await ch.send({
						content,
						allowedMentions: { parse: [], users: chunk },
					}).catch(() => {});
				}
			}
		}

		return { wasActive: true, notifiedCount: subs.length, duration: dur };
	}

	function buildAutoFailureReason(health) {
		const broken = [];
		if (!health.api?.ok) broken.push(`API серверов (${health.api?.error || 'ошибка'})`);
		if (!health.content?.ok) broken.push(`контент-сервер (${health.content?.error || 'ошибка'})`);
		if (!health.web?.ok) broken.push(`веб-клиент (${health.web?.error || 'ошибка'})`);
		return broken.length > 0 ? `Недоступно: ${broken.join(', ')}` : 'Сбой ответа серверов';
	}

	async function runCheckTick() {
		const cfg = getConfig().sigameMonitor ?? {};
		if (!cfg.enabled) return null;

		const health = await checkHealth();
		const state = db.getOutageState();
		const failThreshold = Math.max(1, Number(cfg.failThreshold || 3));
		const recoverThreshold = Math.max(1, Number(cfg.recoverThreshold || 2));

		if (!health.ok) {
			consecutiveFails += 1;
			consecutiveOk = 0;
			if (!state.active && consecutiveFails >= failThreshold) {
				await activateOutage({
					reason: buildAutoFailureReason(health),
					source: 'auto',
					startedBy: 'auto-monitor',
				});
			} else if (state.active) {
				await refreshPinnedCards();
			}
		} else {
			consecutiveOk += 1;
			consecutiveFails = 0;
			if (state.active && state.source === 'auto' && consecutiveOk >= recoverThreshold) {
				await deactivateOutage({ source: 'auto' });
			} else if (state.active) {
				await refreshPinnedCards();
			}
		}
		return health;
	}

	function start() {
		stop();
		const cfg = getConfig().sigameMonitor ?? {};
		if (!cfg.enabled) return;
		const intervalMs = Math.max(30, Number(cfg.checkIntervalSec || 150)) * 1000;

		// Первый мягкий замер через 5 с после старта, чтобы /sigame и /status сразу имели данные
		const initial = setTimeout(() => {
			runCheckTick().catch(err => console.warn('[sigame-monitor] check error:', err?.message || err));
		}, 5_000);
		initial.unref?.();

		timer = setInterval(() => {
			runCheckTick().catch(err => console.warn('[sigame-monitor] tick error:', err?.message || err));
		}, intervalMs);
		timer.unref?.();
	}

	function stop() {
		if (timer) {
			clearInterval(timer);
			timer = null;
		}
		if (subRefreshTimer) {
			clearTimeout(subRefreshTimer);
			subRefreshTimer = null;
		}
	}

	async function handleMessage(message) {
		if (!message || message.author?.bot || message.webhookId || !message.guild) {
			return { handled: false };
		}
		const config = getConfig();
		const cfg = config.sigameMonitor ?? {};
		if (!cfg.enabled) return { handled: false };
		if (config.guildId && message.guild.id !== config.guildId) return { handled: false };

		const channelId = message.channelId || message.channel?.id || '';
		const statusChannels = cfg.statusChannelIds ?? [];
		if (statusChannels.length === 0 || !statusChannels.includes(channelId)) {
			return { handled: false };
		}

		if (!isOutageComplaintText(message.content)) {
			return { handled: false };
		}

		const now = nowFn();
		const state = db.getOutageState();

		// 1. Во время активного сбоя — мягкий автоответчик (не чаще 1 раза в N мин на канал)
		if (state.active) {
			const cdMs = Math.max(1, Number(cfg.autoReplyCooldownMin || 10)) * 60_000;
			const lastAt = lastAutoReplyByChannel.get(channelId) ?? 0;
			if (now - lastAt < cdMs) {
				return { handled: false, reason: 'autoreply_cooldown' };
			}
			lastAutoReplyByChannel.set(channelId, now);
			const text = config.messages?.outageAutoReply
				|| '🔴 Да, сейчас общий сбой серверов SIGame — ваш пак не сломан. Следите за закреплённым сообщением или нажмите «🔔 Уведомить, когда починят».';
			if (typeof message.reply === 'function') {
				await message.reply({ content: text, allowedMentions: { parse: [], repliedUser: true } }).catch(() => {});
			} else {
				await message.channel?.send?.({ content: text, allowedMentions: { parse: [] } }).catch(() => {});
			}
			return { handled: true, action: 'outage_autoreply' };
		}

		// 2. Вне сбоя — детектор массовых жалоб в чате (алерт в #чат-стаффа)
		if (cfg.spikeEnabled === false || !cfg.staffChannelId) {
			return { handled: false };
		}
		if (now < spikeIgnoreUntil) {
			return { handled: false, reason: 'spike_ignored' };
		}

		const windowMs = Math.max(1, Number(cfg.spikeWindowMin || 10)) * 60_000;
		const minUsers = Math.max(1, Number(cfg.spikeMinUsers || 4));
		const cutoff = now - windowMs;

		// Чистим устаревшие записи
		while (complaints.length > 0 && complaints[0].ts < cutoff) {
			complaints.shift();
		}

		complaints.push({
			ts: now,
			userId: message.author.id,
			channelId,
			excerpt: sanitizeExcerpt(message.content),
		});

		const uniqueUsers = new Set(complaints.map(c => c.userId));
		if (uniqueUsers.size < minUsers) {
			return { handled: false, spikeCount: uniqueUsers.size };
		}

		const ignoreMin = Math.max(5, Number(cfg.spikeIgnoreMin || 30));
		spikeIgnoreUntil = now + ignoreMin * 60_000;

		const uniqueChannels = [...new Set(complaints.map(c => `<#${c.channelId}>`))];
		const examples = complaints
			.slice(-3)
			.map(c => `«${c.excerpt}»`)
			.filter(Boolean)
			.join(', ');

		const health = lastHealth ?? await checkHealth().catch(() => null);
		const staffChannel = await fetchGuildChannel(message.guild, cfg.staffChannelId);
		if (!staffChannel || typeof staffChannel.send !== 'function') {
			return { handled: false, reason: 'no_staff_channel' };
		}

		const msgs = config.messages ?? {};
		const embed = {
			title: msgs.outageStaffAlertTitle || '⚠️ Возможный сбой SIGame (всплеск жалоб в чате)',
			color: 0xe67e22,
			description: [
				`За последние ${Math.max(1, Number(cfg.spikeWindowMin || 10))} мин **${uniqueUsers.size} участников** сообщили об ошибках (${uniqueChannels.join(', ')}).`,
				examples ? `**Примеры:** ${examples}` : '',
				`**API серверов:** ${fmtProbeShort(health?.api)} · **Контент-сервер:** ${fmtProbeShort(health?.content)}`,
			].filter(Boolean).join('\n'),
			timestamp: new Date(now).toISOString(),
		};

		const components = [{
			type: 1,
			components: [
				{
					type: 2,
					style: 4,
					custom_id: 'sigame:staff_outage_on',
					label: truncateLabel(msgs.outageStaffBtnOn || '🔴 Включить режим сбоя'),
				},
				{
					type: 2,
					style: 2,
					custom_id: 'sigame:staff_ignore',
					label: truncateLabel(renderTemplate(msgs.outageStaffBtnIgnore || '🔕 Игнорировать {min} мин', { min: ignoreMin })),
				},
			],
		}];

		await staffChannel.send({
			embeds: [embed],
			components,
			allowedMentions: { parse: [] },
		}).catch(err => console.warn('[sigame-monitor] не удалось отправить алерт стаффу:', err?.message || err));

		complaints.length = 0;
		return { handled: true, action: 'spike_alert', uniqueUsers: uniqueUsers.size };
	}

	async function handleInteraction(interaction) {
		if (!interaction) return false;
		const config = getConfig();
		const cfg = config.sigameMonitor ?? {};

		// Слэш-команды /sigame и /outage
		if (typeof interaction.isChatInputCommand === 'function' ? interaction.isChatInputCommand() : Boolean(interaction.commandName)) {
			if (interaction.commandName === 'sigame') {
				if (typeof interaction.deferReply === 'function') {
					await interaction.deferReply({ flags: EPHEMERAL_FLAG }).catch(() => {});
				}
				const health = await checkHealth();
				const state = db.getOutageState();
				const msgs = config.messages ?? {};
				const payload = {
					embeds: [buildHealthEmbed(health, state, msgs)],
					components: [{
						type: 1,
						components: [{
							type: 2,
							style: 2,
							custom_id: 'sigame:share',
							label: truncateLabel(msgs.sigameBtnShare || '📢 Показать в чат'),
						}],
					}],
				};
				if (typeof interaction.editReply === 'function' && interaction.deferred) {
					await interaction.editReply(payload).catch(() => {});
				} else {
					await interaction.reply?.({ ...payload, flags: EPHEMERAL_FLAG }).catch(() => {});
				}
				return true;
			}

			if (interaction.commandName === 'outage') {
				if (!canModerateInteraction(interaction, config)) {
					await interaction.reply?.({
						content: 'Команда `/outage` доступна только модераторам.',
						flags: EPHEMERAL_FLAG,
					}).catch(() => {});
					return true;
				}
				const sub = interaction.options?.getSubcommand?.() || 'status';
				if (typeof interaction.deferReply === 'function') {
					await interaction.deferReply({ flags: EPHEMERAL_FLAG }).catch(() => {});
				}
				const replyFn = (content) => (
					typeof interaction.editReply === 'function' && interaction.deferred
						? interaction.editReply({ content })
						: interaction.reply?.({ content, flags: EPHEMERAL_FLAG })
				);

				if (sub === 'on') {
					const reason = interaction.options?.getString?.('reason') || '';
					const res = await activateOutage({
						reason,
						source: 'manual',
						startedBy: interaction.user?.id || '',
						guild: interaction.guild,
					});
					const msg = res.alreadyActive
						? `🔴 Режим сбоя уже был активен — плашки обновлены (${res.postedCount} кан.).`
						: `🔴 Режим сбоя SIGame включён. Плашки опубликованы в каналах: ${res.postedCount}. VIP-антипинг переведён в строгий режим.`;
					await replyFn(msg).catch(() => {});
					return true;
				}

				if (sub === 'off') {
					const comment = interaction.options?.getString?.('comment') || '';
					const res = await deactivateOutage({
						comment,
						source: 'manual',
						guild: interaction.guild,
					});
					const msg = res.wasActive
						? `🟢 Режим сбоя выключен (простой: ${res.duration}). Уведомлено подписчиков: ${res.notifiedCount}.`
						: 'Режим сбоя сейчас не активен.';
					await replyFn(msg).catch(() => {});
					return true;
				}

				const state = db.getOutageState();
				const subs = db.countOutageSubscribers();
				const statusText = state.active
					? `🔴 **Режим сбоя активен** (${state.source === 'auto' ? 'авто' : 'ручной'}, с <t:${Math.floor(state.startedAt / 1000)}:t>).\nПричина: ${state.reason || 'не указана'}\nПодписчиков 🔔: **${subs}**`
					: `🟢 **Режим сбоя выключен.** Последняя проверка: ${lastHealth ? (lastHealth.ok ? 'OK' : 'ошибка') : 'ещё не выполнялась'}.`;
				await replyFn(statusText).catch(() => {});
				return true;
			}

			return false;
		}

		// Модальное окно включения сбоя из алерта стаффа
		if (interaction.customId === 'sigame:staff_outage_modal') {
			if (!canModerateInteraction(interaction, config)) {
				await interaction.reply?.({ content: 'Недостаточно прав.', flags: EPHEMERAL_FLAG }).catch(() => {});
				return true;
			}
			const reason = interaction.fields?.getTextInputValue?.('reason') || '';
			if (typeof interaction.deferReply === 'function') {
				await interaction.deferReply({ flags: EPHEMERAL_FLAG }).catch(() => {});
			}
			const res = await activateOutage({
				reason,
				source: 'manual',
				startedBy: interaction.user?.id || '',
				guild: interaction.guild,
			});
			const text = `🔴 Режим сбоя SIGame включён (каналов: ${res.postedCount}).`;
			if (typeof interaction.editReply === 'function' && interaction.deferred) {
				await interaction.editReply({ content: text }).catch(() => {});
			} else {
				await interaction.reply?.({ content: text, flags: EPHEMERAL_FLAG }).catch(() => {});
			}
			return true;
		}

		if (typeof interaction.customId !== 'string' || !interaction.customId.startsWith('sigame:')) {
			return false;
		}

		// Кнопка «🔔 Уведомить, когда починят»
		if (interaction.customId === 'sigame:sub') {
			const state = db.getOutageState();
			const msgs = config.messages ?? {};
			if (!state.active) {
				await interaction.reply?.({
					content: msgs.outageSubAlreadyEnded || '🟢 Сбой уже завершён — серверы SIGame снова работают.',
					flags: EPHEMERAL_FLAG,
				}).catch(() => {});
				return true;
			}
			const channelId = interaction.channelId || interaction.channel?.id || '';
			const userId = interaction.user.id;
			const added = db.toggleOutageSubscriber(channelId, userId, nowFn());
			scheduleSubRefresh();
			await interaction.reply?.({
				content: added
					? (msgs.outageSubAdded || '🔔 Вы подписаны на уведомление. Как только серверы SIGame восстановятся, бот упомянет вас в этом канале.')
					: (msgs.outageSubRemoved || '🔕 Подписка на уведомление отменена.'),
				flags: EPHEMERAL_FLAG,
			}).catch(() => {});
			return true;
		}

		// Кнопка «📢 Показать в чат» из /sigame
		if (interaction.customId === 'sigame:share') {
			const health = lastHealth ?? await checkHealth();
			const state = db.getOutageState();
			const msgs = config.messages ?? {};
			await interaction.channel?.send?.({
				embeds: [buildHealthEmbed(health, state, msgs)],
				allowedMentions: { parse: [] },
			}).catch(() => {});
			const sharedText = msgs.sigameShared || '✅ Статус опубликован в чат.';
			if (typeof interaction.update === 'function') {
				await interaction.update({
					content: sharedText,
					embeds: [],
					components: [],
				}).catch(() => {});
			} else {
				await interaction.reply?.({ content: sharedText, flags: EPHEMERAL_FLAG }).catch(() => {});
			}
			return true;
		}

		// Кнопка стаффа «🔴 Включить режим сбоя» -> открываем модалку
		if (interaction.customId === 'sigame:staff_outage_on') {
			if (!canModerateInteraction(interaction, config)) {
				await interaction.reply?.({ content: 'Недостаточно прав.', flags: EPHEMERAL_FLAG }).catch(() => {});
				return true;
			}
			if (typeof interaction.showModal === 'function') {
				await interaction.showModal({
					custom_id: 'sigame:staff_outage_modal',
					title: 'Включить режим сбоя SIGame',
					components: [{
						type: 1,
						components: [{
							type: 4, // TextInput
							custom_id: 'reason',
							label: 'Причина или пояснение (необязательно)',
							style: 1, // Short
							required: false,
							max_length: 200,
							placeholder: 'Ошибка «Плохой пакет вопросов» на контент-сервере',
						}],
					}],
				}).catch(() => {});
			} else {
				const res = await activateOutage({
					reason: 'Включено из алерта стаффа',
					source: 'manual',
					startedBy: interaction.user?.id || '',
					guild: interaction.guild,
				});
				await interaction.reply?.({
					content: `🔴 Режим сбоя включён (каналов: ${res.postedCount}).`,
					flags: EPHEMERAL_FLAG,
				}).catch(() => {});
			}
			return true;
		}

		// Кнопка стаффа «🔕 Игнорировать 30 мин»
		if (interaction.customId === 'sigame:staff_ignore') {
			if (!canModerateInteraction(interaction, config)) {
				await interaction.reply?.({ content: 'Недостаточно прав.', flags: EPHEMERAL_FLAG }).catch(() => {});
				return true;
			}
			const ignoreMin = Math.max(5, Number(cfg.spikeIgnoreMin || 30));
			spikeIgnoreUntil = nowFn() + ignoreMin * 60_000;
			const origEmbed = interaction.message?.embeds?.[0];
			const baseEmbed = origEmbed && typeof origEmbed.toJSON === 'function' ? origEmbed.toJSON() : (origEmbed ? { ...origEmbed } : null);
			const statusLine = `🔕 Игнорируется на ${ignoreMin} мин (<@${interaction.user.id}>)`;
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
			if (typeof interaction.update === 'function') {
				await interaction.update({
					...(baseEmbed ? { embeds: [{ ...baseEmbed, color: 0x95a5a6, description: `${baseEmbed.description || ''}\n\n${statusLine}`.trim() }] } : { content: statusLine }),
					components: disabledComponents,
					allowedMentions: { parse: [] },
				}).catch(() => {});
			}
			return true;
		}

		return false;
	}

	function getStatusSnapshot() {
		const state = db.getOutageState();
		return {
			enabled: Boolean(getConfig().sigameMonitor?.enabled),
			outage: {
				...state,
				subscriberCount: state.active ? db.countOutageSubscribers() : 0,
			},
			lastHealth,
			consecutiveFails,
			consecutiveOk,
		};
	}

	return {
		start,
		stop,
		checkHealth,
		runCheckTick,
		activateOutage,
		deactivateOutage,
		isOutageActive,
		getOutageState,
		getStatusSnapshot,
		handleMessage,
		handleInteraction,
	};
}
