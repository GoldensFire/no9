// Этап 3 — Живой щит (Backup Guard):
//   1) Тихий ежедневный отчёт о конфиг-дрифте (сравнение последнего снапшота с живым сервером);
//   2) Опциональный Anti-Nuke детектор (по умолчанию выключен):
//      скользящее окно N секунд для массового удаления каналов, ролей или банов
//      исполнителем вне белого списка (ownerId + ownerUserIds + trustedUserIds).
//      При срабатывании снимает опасные роли нарушителя (или кикает взломанного бота)
//      и отправляет алерт владельцу с кнопкой «План восстановления из последнего снапшота».

const AUDIT_EVENT = {
	CHANNEL_DELETE: 12,
	MEMBER_BAN_ADD: 22,
	ROLE_DELETE: 32,
	AUTOMOD_RULE_DELETE: 142,
};

const DRIFT_TICK_MS = 30 * 60_000;
const AUDIT_MAX_AGE_MS = 25_000;

function utcDateStr(ts = Date.now()) {
	const d = new Date(ts);
	return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function toArray(collection) {
	if (!collection) return [];
	if (Array.isArray(collection)) return collection;
	if (typeof collection.values === 'function') return [...collection.values()];
	return [];
}

export function isGuardWhitelisted(userId, guild, config, botUserId = '') {
	const uid = String(userId ?? '').trim();
	if (!uid) return false;
	if (botUserId && String(botUserId) === uid) return true;
	if (guild?.ownerId && String(guild.ownerId) === uid) return true;
	const owners = config?.backup?.ownerUserIds ?? [];
	if (owners.some(id => String(id) === uid)) return true;
	const trusted = config?.backup?.guard?.trustedUserIds ?? [];
	return trusted.some(id => String(id) === uid);
}

function buildDriftSummaryLines(diff) {
	const lines = [];
	const c = diff.counts ?? {};
	if (c.guild) lines.push(`• Настройки гильдии: ~${c.guild}`);
	if (c.roles) lines.push(`• Роли: +${diff.roles.added.length} / -${diff.roles.removed.length} / ~${diff.roles.modified.length}`);
	if (c.channels) lines.push(`• Каналы и права: +${diff.channels.added.length} / -${diff.channels.removed.length} / ~${diff.channels.modified.length}`);
	if (c.autoMod) lines.push(`• AutoMod: +${diff.autoModRules.added.length} / -${diff.autoModRules.removed.length} / ~${diff.autoModRules.modified.length}`);
	if (c.onboarding) lines.push('• Onboarding: изменён');
	if (c.welcomeScreen) lines.push('• Welcome Screen: изменён');
	if (c.emojis) lines.push(`• Эмодзи: +${diff.emojis.added.length} / -${diff.emojis.removed.length} / ~${diff.emojis.modified.length}`);
	if (c.stickers) lines.push(`• Стикеры: +${diff.stickers.added.length} / -${diff.stickers.removed.length} / ~${diff.stickers.modified.length}`);
	if (c.soundboard) lines.push(`• Soundboard: +${diff.soundboardSounds.added.length} / -${diff.soundboardSounds.removed.length} / ~${diff.soundboardSounds.modified.length}`);

	const details = [];
	for (const r of (diff.roles?.removed ?? []).slice(0, 4)) details.push(`- роль @${r.name}`);
	for (const r of (diff.roles?.added ?? []).slice(0, 4)) details.push(`+ роль @${r.name}`);
	for (const r of (diff.roles?.modified ?? []).slice(0, 4)) details.push(`~ роль @${r.name} (${r.changes.map(x => x.field).join(', ')})`);
	for (const ch of (diff.channels?.removed ?? []).slice(0, 4)) details.push(`- канал #${ch.name}`);
	for (const ch of (diff.channels?.added ?? []).slice(0, 4)) details.push(`+ канал #${ch.name}`);
	for (const ch of (diff.channels?.modified ?? []).slice(0, 4)) details.push(`~ канал #${ch.name} (${ch.changes.map(x => x.field).join(', ')})`);

	if (details.length > 0) {
		lines.push('', '```diff', ...details.slice(0, 12), '```');
	}
	return lines.join('\n').slice(0, 3800);
}

const KIND_LABEL_RU = {
	channel_delete: 'массовое удаление каналов',
	role_delete: 'массовое удаление ролей',
	ban_add: 'массовые баны участников',
};

export function createBackupGuard({
	db,
	configStore,
	getClient,
	getGuild,
	backupManager,
	nowFn = () => Date.now(),
}) {
	// bucketKey (`${guildId}:${executorId}:${kind}`) -> [{ ts, targetId, targetName }]
	const buckets = new Map();
	// mitigationCooldown (`${guildId}:${executorId}`) -> expiresAt
	const mitigatedUntil = new Map();

	let driftTimer = null;
	let lastDriftCheck = null;
	let lastSentDriftKey = '';

	function resolveGuild(guildId = '') {
		const client = getClient?.();
		const gid = String(guildId ?? '').trim();
		if (gid && client?.guilds?.cache?.get) {
			return client.guilds.cache.get(gid) ?? null;
		}
		return getGuild?.() ?? null;
	}

	async function sendAlert(guild, config, payload, { alsoDmOwner = false } = {}) {
		const sentTo = [];
		const reportChId = String(config?.backup?.guard?.driftReportChannelId ?? '').trim();
		if (reportChId && guild) {
			let ch = guild.channels?.cache?.get?.(reportChId) ?? null;
			if (!ch && typeof guild.channels?.fetch === 'function') {
				ch = await guild.channels.fetch(reportChId).catch(() => null);
			}
			if (ch && typeof ch.send === 'function') {
				await ch.send({ ...payload, allowedMentions: { parse: [] } }).catch(() => {});
				sentTo.push(`channel:${reportChId}`);
			}
		}

		if ((alsoDmOwner || sentTo.length === 0) && guild?.ownerId) {
			try {
				let owner = null;
				if (typeof guild.fetchOwner === 'function') {
					owner = await guild.fetchOwner().catch(() => null);
				}
				if (!owner) {
					const client = getClient?.();
					if (typeof client?.users?.fetch === 'function') {
						owner = await client.users.fetch(guild.ownerId).catch(() => null);
					}
				}
				if (owner && typeof owner.send === 'function') {
					await owner.send({ ...payload, allowedMentions: { parse: [] } }).catch(() => {});
					sentTo.push(`dm:${guild.ownerId}`);
				}
			} catch {
				// DM может быть закрыт приватностью
			}
		}
		return sentTo;
	}

	async function resolveAuditExecutor(guild, auditType, targetId, now) {
		if (!guild || typeof guild.fetchAuditLogs !== 'function') {
			return null;
		}
		try {
			const logs = await guild.fetchAuditLogs({ type: auditType, limit: 6 });
			const entries = toArray(logs?.entries ?? logs);
			const tid = String(targetId ?? '');
			// Сначала ищем точное совпадение по targetId в свежем окне
			let match = entries.find(e => {
				const ts = Number(e?.createdTimestamp ?? 0);
				if (ts && now - ts > AUDIT_MAX_AGE_MS) return false;
				const eTid = String(e?.targetId ?? e?.target?.id ?? '');
				return tid && eTid === tid;
			});
			// Фолбэк: самая свежая запись данного типа не старше 6 секунд
			if (!match) {
				match = entries.find(e => {
					const ts = Number(e?.createdTimestamp ?? 0);
					return !ts || (now - ts <= 6_000);
				});
			}
			if (!match) return null;
			const executorId = String(match.executorId ?? match.executor?.id ?? '');
			if (!executorId) return null;
			const executorTag = String(match.executor?.tag ?? match.executor?.username ?? executorId);
			return { executorId, executorTag, reason: match.reason ?? '' };
		} catch {
			return null;
		}
	}

	async function neutralizeExecutor({ guild, executorId, executorTag, kind, count, targets, config }) {
		const reason = `SIGame Anti-Nuke: ${KIND_LABEL_RU[kind] || kind} (${count} за ${config.backup?.guard?.windowSec ?? 30}с)`;
		let member = null;
		try {
			member = guild.members?.cache?.get?.(executorId) ?? null;
			if (!member && typeof guild.members?.fetch === 'function') {
				member = await guild.members.fetch(executorId).catch(() => null);
			}
		} catch {
			member = null;
		}

		if (!member) {
			return { mitigated: false, actionTaken: 'member_not_found', error: 'Участник уже покинул сервер или недоступен' };
		}

		let botMember = guild.members?.me ?? null;
		if (!botMember && typeof guild.members?.fetchMe === 'function') {
			botMember = await guild.members.fetchMe().catch(() => null);
		}
		const botHighestPos = Number(botMember?.roles?.highest?.position ?? 999);
		const targetHighestPos = Number(member.roles?.highest?.position ?? 0);

		if (botMember && targetHighestPos >= botHighestPos) {
			return {
				mitigated: false,
				actionTaken: 'hierarchy_blocked',
				error: `Роль нарушителя (${targetHighestPos}) выше или равна роли бота (${botHighestPos})`,
			};
		}

		const memberRoles = toArray(member.roles?.cache ?? member.roles);
		const removable = memberRoles.filter(r => r && !r.managed && String(r.id) !== String(guild.id) && Number(r.position ?? 0) < botHighestPos);
		const keepRoles = memberRoles
			.filter(r => r && (r.managed || String(r.id) === String(guild.id)))
			.map(r => String(r.id));

		const actions = [];
		let mitigated = false;

		if (removable.length > 0) {
			try {
				if (typeof member.roles?.set === 'function') {
					await member.roles.set(keepRoles, reason);
				} else if (typeof member.roles?.remove === 'function') {
					await member.roles.remove(removable.map(r => String(r.id)), reason);
				}
				actions.push(`снято ролей: ${removable.length}`);
				mitigated = true;
			} catch (err) {
				actions.push(`ошибка снятия ролей: ${err.message}`);
			}
		}

		const isBot = Boolean(member.user?.bot);
		const shouldKickBot = isBot && (config.backup?.guard?.kickCompromisedBots !== false);
		if (shouldKickBot && typeof member.kick === 'function') {
			try {
				await member.kick(reason);
				actions.push('бот кикнут');
				mitigated = true;
			} catch (err) {
				actions.push(`ошибка кика бота: ${err.message}`);
			}
		}

		const detail = `${KIND_LABEL_RU[kind] || kind}: ${count} шт. (${targets.slice(0, 6).join(', ')})`;
		db.logBackupGuardEvent({
			ts: nowFn(),
			guildId: String(guild.id),
			eventType: mitigated ? 'anti_nuke_mitigated' : 'anti_nuke_failed',
			executorId,
			executorTag,
			actionTaken: actions.join('; ') || 'no_removable_roles',
			detail,
		});

		const latest = db.listServerBackups({ guildId: String(guild.id), limit: 1 })[0] ?? null;
		const components = latest ? [{
			type: 1,
			components: [{
				type: 2,
				style: 4,
				custom_id: `bak:dry:${latest.id}`,
				label: '🚑 План восстановления из последнего снапшота',
			}],
		}] : [];

		await sendAlert(guild, config, {
			embeds: [{
				title: mitigated ? '🛡️ Anti-Nuke: атака остановлена' : '🚨 Anti-Nuke: требуется срочное вмешательство!',
				color: mitigated ? 0xe67e22 : 0xe74c3c,
				description: [
					`**Сервер:** ${guild.name}`,
					`**Исполнитель:** <@${executorId}> (\`${executorTag}\`${isBot ? ' · BOT' : ''})`,
					`**Триггер:** ${KIND_LABEL_RU[kind] || kind} (**${count}** за ${config.backup?.guard?.windowSec ?? 30} с)`,
					targets.length > 0 ? `**Затронуто:** ${targets.slice(0, 6).join(', ')}` : '',
					`**Реакция бота:** ${actions.join('; ') || 'не удалось снять роли (проверьте иерархию)'}`,
					latest ? `**Последний снапшот:** \`${latest.id}\` (<t:${Math.floor(latest.createdAt / 1000)}:R>)` : '**Последний снапшот:** отсутствует',
				].filter(Boolean).join('\n'),
				timestamp: new Date(nowFn()).toISOString(),
			}],
			components,
		}, { alsoDmOwner: true });

		return {
			mitigated,
			actionTaken: actions.join('; ') || 'no_removable_roles',
			latestBackupId: latest?.id ?? null,
		};
	}

	async function recordDestructiveEvent({ kind, guild, targetId, targetName, auditType, executorOverride = null }) {
		if (!guild?.id) return { ignored: true, reason: 'no_guild' };
		const config = configStore.get();
		if (config.guildId && String(guild.id) !== String(config.guildId)) {
			return { ignored: true, reason: 'other_guild' };
		}
		const bcfg = config.backup ?? {};
		const gcfg = bcfg.guard ?? {};
		if (!bcfg.enabled || !gcfg.enabled || !gcfg.antiNukeEnabled) {
			return { ignored: true, reason: 'disabled' };
		}

		const now = nowFn();
		const audit = executorOverride ?? await resolveAuditExecutor(guild, auditType, targetId, now);
		if (!audit?.executorId) {
			return { ignored: true, reason: 'no_audit_executor' };
		}

		const botUserId = getClient?.()?.user?.id ?? '';
		if (isGuardWhitelisted(audit.executorId, guild, config, botUserId)) {
			return { ignored: true, reason: 'whitelisted', executorId: audit.executorId };
		}

		const windowMs = Math.max(10, Number(gcfg.windowSec ?? 30)) * 1000;
		const threshold = kind === 'channel_delete'
			? Math.max(2, Number(gcfg.maxChannelDeletes ?? 3))
			: (kind === 'role_delete'
				? Math.max(2, Number(gcfg.maxRoleDeletes ?? 3))
				: Math.max(2, Number(gcfg.maxBans ?? 5)));

		const key = `${guild.id}:${audit.executorId}:${kind}`;
		const prev = (buckets.get(key) ?? []).filter(item => now - item.ts <= windowMs);
		prev.push({ ts: now, targetId: String(targetId ?? ''), targetName: String(targetName ?? targetId ?? '') });
		buckets.set(key, prev);

		if (prev.length < threshold) {
			return { triggered: false, count: prev.length, threshold, executorId: audit.executorId };
		}

		const coolKey = `${guild.id}:${audit.executorId}`;
		const until = mitigatedUntil.get(coolKey) ?? 0;
		if (until > now) {
			return { triggered: true, alreadyMitigated: true, count: prev.length, executorId: audit.executorId };
		}
		mitigatedUntil.set(coolKey, now + windowMs * 2);

		const res = await neutralizeExecutor({
			guild,
			executorId: audit.executorId,
			executorTag: audit.executorTag,
			kind,
			count: prev.length,
			targets: prev.map(x => x.targetName).filter(Boolean),
			config,
		});
		buckets.delete(key);

		return {
			triggered: true,
			count: prev.length,
			threshold,
			executorId: audit.executorId,
			executorTag: audit.executorTag,
			...res,
		};
	}

	async function handleChannelDelete(channel, opts = {}) {
		if (!channel?.guild) return { ignored: true };
		return recordDestructiveEvent({
			kind: 'channel_delete',
			guild: channel.guild,
			targetId: channel.id,
			targetName: `#${channel.name || channel.id}`,
			auditType: AUDIT_EVENT.CHANNEL_DELETE,
			executorOverride: opts.executorOverride ?? null,
		});
	}

	async function handleRoleDelete(role, opts = {}) {
		if (!role?.guild) return { ignored: true };
		return recordDestructiveEvent({
			kind: 'role_delete',
			guild: role.guild,
			targetId: role.id,
			targetName: `@${role.name || role.id}`,
			auditType: AUDIT_EVENT.ROLE_DELETE,
			executorOverride: opts.executorOverride ?? null,
		});
	}

	async function handleGuildBanAdd(ban, opts = {}) {
		if (!ban?.guild) return { ignored: true };
		return recordDestructiveEvent({
			kind: 'ban_add',
			guild: ban.guild,
			targetId: ban.user?.id,
			targetName: ban.user?.username || ban.user?.id || 'user',
			auditType: AUDIT_EVENT.MEMBER_BAN_ADD,
			executorOverride: opts.executorOverride ?? null,
		});
	}

	async function handleAutoModRuleDelete(rule, opts = {}) {
		if (!rule?.guild) return { ignored: true };
		const config = configStore.get();
		if (config.guildId && String(rule.guild.id) !== String(config.guildId)) {
			return { ignored: true };
		}
		if (!config.backup?.enabled || !config.backup?.guard?.enabled) {
			return { ignored: true };
		}
		const now = nowFn();
		const audit = opts.executorOverride ?? await resolveAuditExecutor(rule.guild, AUDIT_EVENT.AUTOMOD_RULE_DELETE, rule.id, now);
		const botUserId = getClient?.()?.user?.id ?? '';
		if (audit?.executorId && isGuardWhitelisted(audit.executorId, rule.guild, config, botUserId)) {
			return { ignored: true, reason: 'whitelisted' };
		}
		db.logBackupGuardEvent({
			ts: now,
			guildId: String(rule.guild.id),
			eventType: 'automod_deleted',
			executorId: audit?.executorId ?? '',
			executorTag: audit?.executorTag ?? '',
			actionTaken: 'alert_sent',
			detail: `Удалено правило AutoMod: ${rule.name || rule.id}`,
		});
		const latest = db.listServerBackups({ guildId: String(rule.guild.id), limit: 1 })[0] ?? null;
		await sendAlert(rule.guild, config, {
			embeds: [{
				title: '⚠️ Удалено правило Discord AutoMod',
				color: 0xf1c40f,
				description: [
					`**Правило:** ${rule.name || rule.id}`,
					audit?.executorId ? `**Исполнитель:** <@${audit.executorId}> (\`${audit.executorTag}\`)` : '',
					latest ? `Для восстановления используйте \`/backup restore ${latest.id} selective\` или \`/admin\`.` : '',
				].filter(Boolean).join('\n'),
				timestamp: new Date(now).toISOString(),
			}],
		});
		return { alerted: true };
	}

	async function runDriftCheck({ force = false, guildId = '' } = {}) {
		const config = configStore.get();
		const bcfg = config.backup ?? {};
		const gcfg = bcfg.guard ?? {};
		if (!force && (!bcfg.enabled || !gcfg.enabled || gcfg.driftReportEnabled === false)) {
			return { ok: true, skipped: 'disabled' };
		}

		const guild = resolveGuild(guildId);
		if (!guild) return { ok: false, skipped: 'no_guild' };

		const latest = db.listServerBackups({ guildId: String(guild.id), limit: 1 })[0] ?? null;
		if (!latest) return { ok: true, skipped: 'no_backup' };

		const { diff } = await backupManager.diffBackup(latest.id, 'live');
		const now = nowFn();
		lastDriftCheck = {
			checkedAt: now,
			backupId: latest.id,
			guildId: String(guild.id),
			hasChanges: Boolean(diff.hasChanges),
			totalChanges: Number(diff.totalChanges ?? 0),
			counts: diff.counts ?? {},
		};

		if (!diff.hasChanges) {
			return { ok: true, hasChanges: false, backupId: latest.id, diff };
		}

		const driftKey = `${utcDateStr(now)}:${latest.id}:${diff.totalChanges}:${JSON.stringify(diff.counts)}`;
		if (!force && driftKey === lastSentDriftKey) {
			return { ok: true, hasChanges: true, skipped: 'already_reported_today', backupId: latest.id, diff };
		}
		lastSentDriftKey = driftKey;

		const summary = buildDriftSummaryLines(diff);
		const sentTo = await sendAlert(guild, config, {
			embeds: [{
				title: `🔍 Дрифт конфигурации сервера (${diff.totalChanges} изм.)`,
				color: 0x3498db,
				description: `Сравнение живого сервера **${guild.name}** со снапшотом \`${latest.id}\` (<t:${Math.floor(latest.createdAt / 1000)}:R>):\n\n${summary}`,
				timestamp: new Date(now).toISOString(),
			}],
			components: [{
				type: 1,
				components: [
					{ type: 2, style: 1, custom_id: `bak:diff:${latest.id}`, label: '🔍 Повторить Diff' },
					{ type: 2, style: 3, custom_id: `bak:dry:${latest.id}`, label: '🧪 Dry-Run отката' },
				],
			}],
		});

		db.logBackupGuardEvent({
			ts: now,
			guildId: String(guild.id),
			eventType: 'drift_report',
			executorId: '',
			executorTag: force ? 'manual' : 'scheduler',
			actionTaken: sentTo.length > 0 ? `sent:${sentTo.join(',')}` : 'logged_only',
			detail: `Отличий от ${latest.id}: ${diff.totalChanges}`,
		});

		return { ok: true, hasChanges: true, backupId: latest.id, sentTo, diff };
	}

	async function runScheduledDriftTick() {
		const cfg = configStore.get();
		const bcfg = cfg.backup ?? {};
		const gcfg = bcfg.guard ?? {};
		if (!bcfg.enabled || !gcfg.enabled || gcfg.driftReportEnabled === false) return;
		const now = nowFn();
		const d = new Date(now);
		// Запускаем тихий дрифт-отчёт за час до авто-бэкапа (или в указанный час), 1 раз в сутки
		const targetHour = (Number(bcfg.autoHourUtc ?? 4) + 23) % 24;
		if (d.getUTCHours() !== targetHour) return;
		if (lastDriftCheck && utcDateStr(lastDriftCheck.checkedAt) === utcDateStr(now)) return;
		await runDriftCheck({ force: false });
	}

	function getStatus({ guildId = '', limit = 25 } = {}) {
		const cfg = configStore.get();
		const gcfg = cfg.backup?.guard ?? {};
		const events = db.listBackupGuardEvents({ guildId, limit });
		return {
			enabled: Boolean(cfg.backup?.enabled && gcfg.enabled),
			driftReportEnabled: gcfg.driftReportEnabled !== false,
			driftReportChannelId: gcfg.driftReportChannelId || '',
			antiNukeEnabled: Boolean(gcfg.antiNukeEnabled),
			windowSec: Number(gcfg.windowSec ?? 30),
			maxChannelDeletes: Number(gcfg.maxChannelDeletes ?? 3),
			maxRoleDeletes: Number(gcfg.maxRoleDeletes ?? 3),
			maxBans: Number(gcfg.maxBans ?? 5),
			kickCompromisedBots: gcfg.kickCompromisedBots !== false,
			trustedUserIds: gcfg.trustedUserIds ?? [],
			lastDriftCheck,
			events: events.rows,
			eventsTotal: events.total,
		};
	}

	function start() {
		stop();
		driftTimer = setInterval(() => {
			runScheduledDriftTick().catch(err => console.warn('[backup-guard] drift tick error:', err?.message || err));
		}, DRIFT_TICK_MS);
		driftTimer.unref?.();
	}

	function stop() {
		if (driftTimer) {
			clearInterval(driftTimer);
			driftTimer = null;
		}
	}

	return {
		start,
		stop,
		handleChannelDelete,
		handleRoleDelete,
		handleGuildBanAdd,
		handleAutoModRuleDelete,
		runDriftCheck,
		runScheduledDriftTick,
		getStatus,
	};
}
