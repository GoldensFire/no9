// Чтение, нормализация и атомарное сохранение конфигурации sigame-ping-bot.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '..', 'config.default.json');

const SNOWFLAKE_RE = /^\d{17,21}$/;
const PING_MODES = new Set(['off', 'dry_run', 'live']);
const DELIVERY_MODES = new Set(['reply', 'webhook']);

function cleanSnowflake(val) {
	const s = String(val ?? '').trim();
	return SNOWFLAKE_RE.test(s) ? s : '';
}

function clampInt(val, min, max, fallback) {
	const n = Math.trunc(Number(val));
	if (!Number.isFinite(n)) return fallback;
	return Math.max(min, Math.min(max, n));
}

export function loadDefaultConfig() {
	return JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8'));
}

export function normalizeConfig(raw = {}, base = loadDefaultConfig()) {
	const pingsIn = raw.pings ?? {};
	const invitesIn = raw.invites ?? {};
	const vipIn = raw.vipGuard ?? {};
	const monIn = raw.sigameMonitor ?? {};
	const gatherIn = raw.gather ?? {};
	const automodIn = raw.automod ?? {};
	const backupIn = raw.backup ?? {};
	const backupGuardIn = backupIn.guard ?? {};
	const backupArchiveIn = backupIn.archive ?? {};
	const messagesIn = raw.messages ?? {};

	const mode = PING_MODES.has(pingsIn.mode) ? pingsIn.mode : base.pings.mode;
	const deliveryMode = DELIVERY_MODES.has(pingsIn.deliveryMode)
		? pingsIn.deliveryMode
		: base.pings.deliveryMode;

	const channelsIn = Array.isArray(raw.channels) ? raw.channels : base.channels;
	const channels = channelsIn
		.filter(c => c && typeof c === 'object')
		.slice(0, 50)
		.map(c => ({
			id: cleanSnowflake(c.id),
			name: String(c.name ?? '').trim().slice(0, 100),
			enabled: c.enabled !== false,
			requireVoice: Boolean(c.requireVoice),
			useVoiceCooldown: Boolean(c.useVoiceCooldown),
		}));

	const rolesIn = Array.isArray(raw.roles) ? raw.roles : base.roles;
	const roles = rolesIn
		.filter(r => r && typeof r === 'object')
		.slice(0, 50)
		.map(r => ({
			name: String(r.name ?? '').trim().slice(0, 100),
			kind: r.kind === 'combo' ? 'combo' : 'game',
			realRoleId: cleanSnowflake(r.realRoleId),
			proxyRoleId: cleanSnowflake(r.proxyRoleId),
			cooldownMin: clampInt(r.cooldownMin, 1, 1440, clampInt(pingsIn.defaultCooldownMin, 1, 1440, 20)),
			enabled: r.enabled !== false,
		}));

	const bypassRoleIds = [...new Set(
		(Array.isArray(raw.bypassRoleIds) ? raw.bypassRoleIds : base.bypassRoleIds)
			.map(cleanSnowflake)
			.filter(Boolean),
	)].slice(0, 20);

	const bypassRoleNames = [...new Set(
		(Array.isArray(raw.bypassRoleNames) ? raw.bypassRoleNames : base.bypassRoleNames)
			.map(s => String(s ?? '').trim())
			.filter(Boolean),
	)].slice(0, 20);

	const blockedDomains = [...new Set(
		(Array.isArray(invitesIn.blockedDomains) ? invitesIn.blockedDomains : base.invites.blockedDomains)
			.map(s => String(s ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, ''))
			.filter(Boolean),
	)].slice(0, 50);

	const protectedUserIds = [...new Set(
		(Array.isArray(vipIn.protectedUserIds) ? vipIn.protectedUserIds : (base.vipGuard?.protectedUserIds ?? []))
			.map(cleanSnowflake)
			.filter(Boolean),
	)].slice(0, 20);

	const statusChannelIds = [...new Set(
		(Array.isArray(monIn.statusChannelIds) ? monIn.statusChannelIds : (base.sigameMonitor?.statusChannelIds ?? []))
			.map(cleanSnowflake)
			.filter(Boolean),
	)].slice(0, 10);

	const cleanIdList = (arr, fallback, limit = 50) => [...new Set(
		(Array.isArray(arr) ? arr : (fallback ?? []))
			.map(cleanSnowflake)
			.filter(Boolean),
	)].slice(0, limit);

	const backupBase = base.backup ?? {};
	const backupGuardBase = backupBase.guard ?? {};
	const backupArchiveBase = backupBase.archive ?? {};
	const backupInfoChannelIds = cleanIdList(backupIn.infoChannelIds, backupBase.infoChannelIds, 50);
	const backupExcludeCategoryIds = cleanIdList(backupIn.excludeCategoryIds, backupBase.excludeCategoryIds, 30);
	const backupExcludeChannelIds = cleanIdList(backupIn.excludeChannelIds, backupBase.excludeChannelIds, 100);
	const backupOwnerUserIds = cleanIdList(backupIn.ownerUserIds, backupBase.ownerUserIds, 20);
	const backupTrustedUserIds = cleanIdList(backupGuardIn.trustedUserIds, backupGuardBase.trustedUserIds, 30);
	const backupMemberRolesWhitelistIds = cleanIdList(backupIn.memberRolesWhitelistIds, backupBase.memberRolesWhitelistIds, 100);
	const backupArchiveChannelIds = cleanIdList(backupArchiveIn.channelIds, backupArchiveBase.channelIds, 30);
	const MEMBER_ROLES_MODES = new Set(['none', 'staff_only', 'full']);
	const memberRolesMode = MEMBER_ROLES_MODES.has(backupIn.memberRolesMode)
		? backupIn.memberRolesMode
		: (MEMBER_ROLES_MODES.has(backupBase.memberRolesMode) ? backupBase.memberRolesMode : 'none');
	let excludeChannelRegex = String(backupIn.excludeChannelRegex ?? backupBase.excludeChannelRegex ?? '').trim().slice(0, 200);
	if (excludeChannelRegex) {
		try {
			new RegExp(excludeChannelRegex, 'i');
		} catch {
			excludeChannelRegex = '';
		}
	}
	const syncTemplateCode = String(backupIn.syncTemplateCode ?? backupBase.syncTemplateCode ?? '')
		.trim()
		.replace(/^https?:\/\/discord\.new\//i, '')
		.replace(/[^a-zA-Z0-9_-]/g, '')
		.slice(0, 64);

	const messages = { ...base.messages };
	for (const key of Object.keys(base.messages)) {
		if (typeof messagesIn[key] === 'string' && messagesIn[key].trim()) {
			const val = messagesIn[key].trim().slice(0, 1500);
			// Автомиграция старого объединённого дефолта «Пароль / пак» на раздельный шаблон «Пак»
			if (key === 'gatherPackMeta' && val === '🔑 Пароль / пак: **{pack}**') {
				continue;
			}
			messages[key] = val;
		}
	}

	return {
		guildId: cleanSnowflake(raw.guildId ?? base.guildId),
		pings: {
			mode,
			deliveryMode,
			defaultCooldownMin: clampInt(pingsIn.defaultCooldownMin, 1, 1440, base.pings.defaultCooldownMin),
			forbidMultiGameRoles: pingsIn.forbidMultiGameRoles !== undefined
				? Boolean(pingsIn.forbidMultiGameRoles)
				: base.pings.forbidMultiGameRoles,
			interRoleCooldownSec: clampInt(pingsIn.interRoleCooldownSec, 0, 3600, base.pings.interRoleCooldownSec),
			interRoleAppliesToVoice: pingsIn.interRoleAppliesToVoice !== undefined
				? Boolean(pingsIn.interRoleAppliesToVoice)
				: base.pings.interRoleAppliesToVoice,
			noticeDeleteSec: clampInt(pingsIn.noticeDeleteSec, 3, 120, base.pings.noticeDeleteSec),
			deleteRejected: pingsIn.deleteRejected !== undefined
				? Boolean(pingsIn.deleteRejected)
				: base.pings.deleteRejected,
		},
		invites: {
			enabled: invitesIn.enabled !== undefined ? Boolean(invitesIn.enabled) : base.invites.enabled,
			dryRun: invitesIn.dryRun !== undefined ? Boolean(invitesIn.dryRun) : base.invites.dryRun,
			blockedDomains,
		},
		vipGuard: {
			enabled: vipIn.enabled !== undefined ? Boolean(vipIn.enabled) : (base.vipGuard?.enabled !== false),
			dryRun: vipIn.dryRun !== undefined ? Boolean(vipIn.dryRun) : Boolean(base.vipGuard?.dryRun),
			protectedUserIds,
			cooldownMin: clampInt(vipIn.cooldownMin, 1, 1440, base.vipGuard?.cooldownMin ?? 60),
			repeatTimeoutMin: clampInt(vipIn.repeatTimeoutMin, 1, 40320, base.vipGuard?.repeatTimeoutMin ?? 15),
			escalateWindowHours: clampInt(vipIn.escalateWindowHours, 1, 168, base.vipGuard?.escalateWindowHours ?? 24),
			escalateCount: clampInt(vipIn.escalateCount, 2, 20, base.vipGuard?.escalateCount ?? 3),
			escalateTimeoutMin: clampInt(vipIn.escalateTimeoutMin, 1, 40320, base.vipGuard?.escalateTimeoutMin ?? 1440),
			outageTimeoutMin: clampInt(vipIn.outageTimeoutMin, 1, 40320, base.vipGuard?.outageTimeoutMin ?? 60),
			moderationChannelId: cleanSnowflake(vipIn.moderationChannelId ?? base.vipGuard?.moderationChannelId),
			noticeDeleteSec: clampInt(vipIn.noticeDeleteSec, 3, 120, base.vipGuard?.noticeDeleteSec ?? 15),
			warnOnFirst: vipIn.warnOnFirst !== undefined ? Boolean(vipIn.warnOnFirst) : (base.vipGuard?.warnOnFirst !== false),
			deleteOnRepeat: vipIn.deleteOnRepeat !== undefined ? Boolean(vipIn.deleteOnRepeat) : (base.vipGuard?.deleteOnRepeat !== false),
		},
		sigameMonitor: {
			enabled: monIn.enabled !== undefined ? Boolean(monIn.enabled) : (base.sigameMonitor?.enabled !== false),
			checkIntervalSec: clampInt(monIn.checkIntervalSec, 30, 3600, base.sigameMonitor?.checkIntervalSec ?? 150),
			failThreshold: clampInt(monIn.failThreshold, 1, 20, base.sigameMonitor?.failThreshold ?? 3),
			recoverThreshold: clampInt(monIn.recoverThreshold, 1, 20, base.sigameMonitor?.recoverThreshold ?? 2),
			statusChannelIds,
			staffChannelId: cleanSnowflake(monIn.staffChannelId ?? base.sigameMonitor?.staffChannelId),
			autoPin: monIn.autoPin !== undefined ? Boolean(monIn.autoPin) : (base.sigameMonitor?.autoPin !== false),
			autoReplyCooldownMin: clampInt(monIn.autoReplyCooldownMin, 1, 120, base.sigameMonitor?.autoReplyCooldownMin ?? 10),
			spikeEnabled: monIn.spikeEnabled !== undefined ? Boolean(monIn.spikeEnabled) : (base.sigameMonitor?.spikeEnabled !== false),
			spikeMinUsers: clampInt(monIn.spikeMinUsers, 1, 50, base.sigameMonitor?.spikeMinUsers ?? 4),
			spikeWindowMin: clampInt(monIn.spikeWindowMin, 1, 60, base.sigameMonitor?.spikeWindowMin ?? 10),
			spikeIgnoreMin: clampInt(monIn.spikeIgnoreMin, 5, 360, base.sigameMonitor?.spikeIgnoreMin ?? 30),
			apiUrl: String(monIn.apiUrl ?? base.sigameMonitor?.apiUrl ?? '').trim().slice(0, 300) || 'https://server2.vladimirkhil.com/api/si/servers/',
			webUrl: String(monIn.webUrl ?? base.sigameMonitor?.webUrl ?? '').trim().slice(0, 300) || 'https://sigame.vladimirkhil.com/',
			contentUrl: String(monIn.contentUrl ?? base.sigameMonitor?.contentUrl ?? '').trim().slice(0, 300) || 'https://content2.vladimirkhil.com/',
		},
		gather: {
			enabled: gatherIn.enabled !== undefined ? Boolean(gatherIn.enabled) : (base.gather?.enabled !== false),
			updateDebounceSec: clampInt(gatherIn.updateDebounceSec, 0, 120, base.gather?.updateDebounceSec ?? 12),
			emptyCloseSec: clampInt(gatherIn.emptyCloseSec, 0, 600, base.gather?.emptyCloseSec ?? 30),
			ghostCheckSec: clampInt(gatherIn.ghostCheckSec, 0, 600, base.gather?.ghostCheckSec ?? 45),
			ghostAlertThreshold: clampInt(gatherIn.ghostAlertThreshold, 2, 20, base.gather?.ghostAlertThreshold ?? 3),
			ghostAlertWindowDays: clampInt(gatherIn.ghostAlertWindowDays, 1, 30, base.gather?.ghostAlertWindowDays ?? 7),
			hostTipEnabled: gatherIn.hostTipEnabled !== undefined ? Boolean(gatherIn.hostTipEnabled) : (base.gather?.hostTipEnabled !== false),
		},
		automod: {
			ruleId: cleanSnowflake(automodIn.ruleId ?? base.automod.ruleId),
			ruleName: String(automodIn.ruleName ?? base.automod.ruleName).trim().slice(0, 100) || base.automod.ruleName,
			customMessage: String(automodIn.customMessage ?? base.automod.customMessage).trim().slice(0, 150) || base.automod.customMessage,
		},
		backup: {
			enabled: backupIn.enabled !== undefined ? Boolean(backupIn.enabled) : (backupBase.enabled !== false),
			autoEnabled: backupIn.autoEnabled !== undefined ? Boolean(backupIn.autoEnabled) : (backupBase.autoEnabled !== false),
			autoHourUtc: clampInt(backupIn.autoHourUtc, 0, 23, backupBase.autoHourUtc ?? 4),
			skipIfUnchanged: backupIn.skipIfUnchanged !== undefined ? Boolean(backupIn.skipIfUnchanged) : (backupBase.skipIfUnchanged !== false),
			retentionDaily: clampInt(backupIn.retentionDaily, 1, 90, backupBase.retentionDaily ?? 7),
			retentionWeekly: clampInt(backupIn.retentionWeekly, 0, 52, backupBase.retentionWeekly ?? 4),
			retentionMonthly: clampInt(backupIn.retentionMonthly, 0, 36, backupBase.retentionMonthly ?? 3),
			maxStorageMB: clampInt(backupIn.maxStorageMB, 50, 5000, backupBase.maxStorageMB ?? 500),
			includeAssets: backupIn.includeAssets !== undefined ? Boolean(backupIn.includeAssets) : (backupBase.includeAssets !== false),
			includeBans: backupIn.includeBans !== undefined ? Boolean(backupIn.includeBans) : (backupBase.includeBans !== false),
			includePins: backupIn.includePins !== undefined ? Boolean(backupIn.includePins) : (backupBase.includePins !== false),
			includeInfoMessages: backupIn.includeInfoMessages !== undefined ? Boolean(backupIn.includeInfoMessages) : (backupBase.includeInfoMessages !== false),
			infoChannelIds: backupInfoChannelIds,
			excludeCategoryIds: backupExcludeCategoryIds,
			excludeChannelIds: backupExcludeChannelIds,
			excludeChannelRegex,
			ownerUserIds: backupOwnerUserIds,
			syncTemplateCode,
			maxAttachmentMB: clampInt(backupIn.maxAttachmentMB, 1, 50, backupBase.maxAttachmentMB ?? 10),
			maxInfoChannelMessages: clampInt(backupIn.maxInfoChannelMessages, 10, 1000, backupBase.maxInfoChannelMessages ?? 200),
			memberRolesMode,
			memberRolesWhitelistIds: backupMemberRolesWhitelistIds,
			archive: {
				enabled: backupArchiveIn.enabled !== undefined ? Boolean(backupArchiveIn.enabled) : Boolean(backupArchiveBase.enabled),
				autoSync: backupArchiveIn.autoSync !== undefined ? Boolean(backupArchiveIn.autoSync) : Boolean(backupArchiveBase.autoSync),
				channelIds: backupArchiveChannelIds,
				maxMessagesPerSync: clampInt(backupArchiveIn.maxMessagesPerSync, 50, 5000, backupArchiveBase.maxMessagesPerSync ?? 500),
			},
			guard: {
				enabled: backupGuardIn.enabled !== undefined ? Boolean(backupGuardIn.enabled) : Boolean(backupGuardBase.enabled),
				driftReportEnabled: backupGuardIn.driftReportEnabled !== undefined
					? Boolean(backupGuardIn.driftReportEnabled)
					: (backupGuardBase.driftReportEnabled !== false),
				driftReportChannelId: cleanSnowflake(backupGuardIn.driftReportChannelId ?? backupGuardBase.driftReportChannelId),
				antiNukeEnabled: backupGuardIn.antiNukeEnabled !== undefined ? Boolean(backupGuardIn.antiNukeEnabled) : Boolean(backupGuardBase.antiNukeEnabled),
				windowSec: clampInt(backupGuardIn.windowSec, 10, 300, backupGuardBase.windowSec ?? 30),
				maxChannelDeletes: clampInt(backupGuardIn.maxChannelDeletes, 2, 20, backupGuardBase.maxChannelDeletes ?? 3),
				maxRoleDeletes: clampInt(backupGuardIn.maxRoleDeletes, 2, 20, backupGuardBase.maxRoleDeletes ?? 3),
				maxBans: clampInt(backupGuardIn.maxBans, 2, 50, backupGuardBase.maxBans ?? 5),
				kickCompromisedBots: backupGuardIn.kickCompromisedBots !== undefined
					? Boolean(backupGuardIn.kickCompromisedBots)
					: (backupGuardBase.kickCompromisedBots !== false),
				trustedUserIds: backupTrustedUserIds,
			},
		},
		bypassRoleIds,
		bypassRoleNames,
		channels,
		roles,
		messages,
	};
}

export function createConfigStore(configPath) {
	let current = null;

	function load() {
		const defaults = loadDefaultConfig();
		if (fs.existsSync(configPath)) {
			try {
				const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
				current = normalizeConfig(raw, defaults);
				return current;
			} catch (err) {
				console.error(`Ошибка чтения ${configPath}, использую дефолт:`, err.message);
			}
		}
		current = normalizeConfig(defaults, defaults);
		save(current);
		return current;
	}

	function save(nextRaw) {
		const normalized = normalizeConfig(nextRaw, current ?? loadDefaultConfig());
		fs.mkdirSync(path.dirname(configPath), { recursive: true });
		const tmp = `${configPath}.tmp.${process.pid}`;
		fs.writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
		fs.renameSync(tmp, configPath);
		current = normalized;
		return current;
	}

	function get() {
		if (!current) load();
		return current;
	}

	return { get, load, save };
}
