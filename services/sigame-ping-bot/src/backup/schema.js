// Схема манифеста бэкапа Discord-сервера (schemaVersion = 1):
// генерация ID, стабильный structureHash, санитайзер секретов вебхуков,
// сбор списка используемых blobs, подсчёт сводки и валидация опций.

import crypto from 'node:crypto';

export const BACKUP_SCHEMA_VERSION = 1;
export const SHA256_RE = /^[a-f0-9]{64}$/;
export const BACKUP_ID_RE = /^[a-zA-Z0-9_-]{6,80}$/;

const WEBHOOK_URL_RE = /(https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d{17,21}\/)([A-Za-z0-9._-]{16,})/gi;

export function generateBackupId(now = Date.now()) {
	const d = new Date(now);
	const pad = n => String(n).padStart(2, '0');
	const date = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
	const time = `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
	const rnd = crypto.randomBytes(3).toString('hex');
	return `bak_${date}_${time}_${rnd}`;
}

export function generateJobId(now = Date.now()) {
	const rnd = crypto.randomBytes(3).toString('hex');
	return `job_${Math.trunc(Number(now))}_${rnd}`;
}

/**
 * Маскирует секретные токены в URL вебхуков Discord перед сохранением текста в снапшот.
 */
export function maskWebhookUrls(text) {
	if (typeof text !== 'string' || !text) return '';
	return text.replace(WEBHOOK_URL_RE, '$1[REDACTED]');
}

export function sanitizeEmbed(embed) {
	if (!embed || typeof embed !== 'object') return null;
	const out = {};
	if (embed.title) out.title = maskWebhookUrls(String(embed.title));
	if (embed.description) out.description = maskWebhookUrls(String(embed.description));
	if (embed.url) out.url = maskWebhookUrls(String(embed.url));
	if (embed.color !== undefined && embed.color !== null) out.color = Number(embed.color);
	if (embed.timestamp) out.timestamp = String(embed.timestamp);
	if (embed.footer && typeof embed.footer === 'object') {
		out.footer = {
			text: maskWebhookUrls(String(embed.footer.text ?? '')),
			...(embed.footer.icon_url || embed.footer.iconURL ? { icon_url: String(embed.footer.icon_url || embed.footer.iconURL) } : {}),
		};
	}
	if (embed.author && typeof embed.author === 'object') {
		out.author = {
			name: maskWebhookUrls(String(embed.author.name ?? '')),
			...(embed.author.url ? { url: maskWebhookUrls(String(embed.author.url)) } : {}),
			...(embed.author.icon_url || embed.author.iconURL ? { icon_url: String(embed.author.icon_url || embed.author.iconURL) } : {}),
		};
	}
	if (embed.image?.url) out.image = { url: String(embed.image.url) };
	if (embed.thumbnail?.url) out.thumbnail = { url: String(embed.thumbnail.url) };
	if (Array.isArray(embed.fields) && embed.fields.length > 0) {
		out.fields = embed.fields.slice(0, 25).map(f => ({
			name: maskWebhookUrls(String(f?.name ?? '')),
			value: maskWebhookUrls(String(f?.value ?? '')),
			inline: Boolean(f?.inline),
		}));
	}
	return out;
}

export function sanitizeBotConfig(config) {
	if (!config || typeof config !== 'object') return null;
	try {
		return JSON.parse(JSON.stringify(config));
	} catch {
		return null;
	}
}

function stableSortKeys(value) {
	if (value === null || value === undefined || typeof value !== 'object') {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map(stableSortKeys);
	}
	const out = {};
	for (const key of Object.keys(value).sort()) {
		if (value[key] !== undefined) {
			out[key] = stableSortKeys(value[key]);
		}
	}
	return out;
}

/**
 * Детерминированный хэш структуры сервера (без временных меток, бан-листа и сообщений).
 * Позволяет пропускать дубликаты при суточном авто-бэкапе и быстро ловить дрифт.
 */
export function computeStructureHash(manifest) {
	const g = manifest?.guild ?? {};
	const roles = [...(manifest?.roles ?? [])]
		.map(r => ({
			id: r.id,
			name: r.name,
			isEveryone: Boolean(r.isEveryone),
			color: Number(r.color ?? 0),
			hoist: Boolean(r.hoist),
			mentionable: Boolean(r.mentionable),
			permissions: String(r.permissions ?? '0'),
			position: Number(r.position ?? 0),
			managed: Boolean(r.managed),
			unicodeEmoji: r.unicodeEmoji ?? null,
			iconSha: r.iconBlob?.sha256 ?? null,
			botRoleKind: r.botRoleKind ?? null,
			botRolePairName: r.botRolePairName ?? null,
		}))
		.sort((a, b) => String(a.id).localeCompare(String(b.id)));

	const channels = [...(manifest?.channels ?? [])]
		.map(c => ({
			id: c.id,
			type: Number(c.type ?? 0),
			name: c.name,
			parentId: c.parentId ?? null,
			position: Number(c.position ?? 0),
			topic: c.topic ?? null,
			nsfw: Boolean(c.nsfw),
			rateLimitPerUser: Number(c.rateLimitPerUser ?? 0),
			defaultAutoArchiveDuration: c.defaultAutoArchiveDuration ?? null,
			bitrate: c.bitrate ?? null,
			userLimit: c.userLimit ?? null,
			rtcRegion: c.rtcRegion ?? null,
			videoQualityMode: c.videoQualityMode ?? null,
			defaultThreadRateLimitPerUser: c.defaultThreadRateLimitPerUser ?? null,
			availableTags: [...(c.availableTags ?? [])]
				.map(t => ({
					name: t.name,
					moderated: Boolean(t.moderated),
					emojiId: t.emojiId ?? null,
					emojiName: t.emojiName ?? null,
				}))
				.sort((a, b) => String(a.name).localeCompare(String(b.name))),
			defaultReactionEmoji: c.defaultReactionEmoji ?? null,
			defaultSortOrder: c.defaultSortOrder ?? null,
			defaultForumLayout: c.defaultForumLayout ?? null,
			permissionOverwrites: [...(c.permissionOverwrites ?? [])]
				.map(o => ({
					id: String(o.id),
					type: Number(o.type ?? 0),
					allow: String(o.allow ?? '0'),
					deny: String(o.deny ?? '0'),
				}))
				.sort((a, b) => a.id.localeCompare(b.id) || a.type - b.type),
		}))
		.sort((a, b) => String(a.id).localeCompare(String(b.id)));

	const autoModRules = [...(manifest?.autoModRules ?? [])]
		.map(r => ({
			id: r.id,
			name: r.name,
			eventType: r.eventType,
			triggerType: r.triggerType,
			triggerMetadata: r.triggerMetadata ?? {},
			actions: r.actions ?? [],
			enabled: Boolean(r.enabled),
			exemptRoles: [...(r.exemptRoles ?? [])].sort(),
			exemptChannels: [...(r.exemptChannels ?? [])].sort(),
		}))
		.sort((a, b) => String(a.id || a.name).localeCompare(String(b.id || b.name)));

	const emojis = [...(manifest?.emojis ?? [])]
		.map(e => ({
			id: e.id,
			name: e.name,
			animated: Boolean(e.animated),
			roles: [...(e.roles ?? [])].sort(),
			sha: e.blob?.sha256 ?? null,
		}))
		.sort((a, b) => String(a.id).localeCompare(String(b.id)));

	const stickers = [...(manifest?.stickers ?? [])]
		.map(s => ({
			id: s.id,
			name: s.name,
			tags: s.tags ?? '',
			description: s.description ?? '',
			formatType: Number(s.formatType ?? 1),
			sha: s.blob?.sha256 ?? null,
		}))
		.sort((a, b) => String(a.id).localeCompare(String(b.id)));

	const soundboardSounds = [...(manifest?.soundboardSounds ?? [])]
		.map(s => ({
			id: s.id,
			name: s.name,
			volume: Number(s.volume ?? 1),
			emojiId: s.emojiId ?? null,
			emojiName: s.emojiName ?? null,
			sha: s.blob?.sha256 ?? null,
		}))
		.sort((a, b) => String(a.id).localeCompare(String(b.id)));

	const canonical = stableSortKeys({
		guild: {
			name: g.name ?? '',
			description: g.description ?? null,
			preferredLocale: g.preferredLocale ?? 'en-US',
			verificationLevel: Number(g.verificationLevel ?? 0),
			defaultMessageNotifications: Number(g.defaultMessageNotifications ?? 0),
			explicitContentFilter: Number(g.explicitContentFilter ?? 0),
			afkTimeout: Number(g.afkTimeout ?? 300),
			afkChannelId: g.afkChannelId ?? null,
			systemChannelId: g.systemChannelId ?? null,
			systemChannelFlags: Number(g.systemChannelFlags ?? 0),
			rulesChannelId: g.rulesChannelId ?? null,
			publicUpdatesChannelId: g.publicUpdatesChannelId ?? null,
			safetyAlertsChannelId: g.safetyAlertsChannelId ?? null,
			premiumProgressBarEnabled: Boolean(g.premiumProgressBarEnabled),
			assets: {
				icon: g.assets?.icon?.sha256 ?? null,
				banner: g.assets?.banner?.sha256 ?? null,
				splash: g.assets?.splash?.sha256 ?? null,
				discoverySplash: g.assets?.discoverySplash?.sha256 ?? null,
			},
		},
		roles,
		channels,
		autoModRules,
		onboarding: manifest?.onboarding ?? null,
		welcomeScreen: manifest?.welcomeScreen ?? null,
		emojis,
		stickers,
		soundboardSounds,
	});

	return `sha256:${crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex')}`;
}

export function collectManifestBlobHashes(manifest) {
	const hashes = new Set();
	const add = blob => {
		const h = blob?.sha256;
		if (typeof h === 'string' && SHA256_RE.test(h)) {
			hashes.add(h);
		}
	};

	const assets = manifest?.guild?.assets ?? {};
	add(assets.icon);
	add(assets.banner);
	add(assets.splash);
	add(assets.discoverySplash);

	for (const r of manifest?.roles ?? []) add(r?.iconBlob);
	for (const e of manifest?.emojis ?? []) add(e?.blob);
	for (const s of manifest?.stickers ?? []) add(s?.blob);
	for (const s of manifest?.soundboardSounds ?? []) add(s?.blob);

	const walkMsg = m => {
		add(m?.author?.avatarBlob);
		for (const a of m?.attachments ?? []) add(a?.blob);
	};

	for (const chData of Object.values(manifest?.messages ?? {})) {
		for (const m of chData?.items ?? []) walkMsg(m);
		for (const th of chData?.threads ?? []) {
			for (const m of th?.items ?? []) walkMsg(m);
		}
	}

	return [...hashes].sort();
}

export function summarizeManifest(manifest) {
	const channels = manifest?.channels ?? [];
	let overwrites = 0;
	for (const c of channels) {
		overwrites += (c?.permissionOverwrites ?? []).length;
	}
	let messages = 0;
	let threads = 0;
	for (const chData of Object.values(manifest?.messages ?? {})) {
		messages += (chData?.items ?? []).length;
		const ths = chData?.threads ?? [];
		threads += ths.length;
		for (const th of ths) {
			messages += (th?.items ?? []).length;
		}
	}
	const blobs = collectManifestBlobHashes(manifest).length;
	return {
		roles: (manifest?.roles ?? []).length,
		channels: channels.length,
		overwrites,
		emojis: (manifest?.emojis ?? []).length,
		stickers: (manifest?.stickers ?? []).length,
		sounds: (manifest?.soundboardSounds ?? []).length,
		automod: (manifest?.autoModRules ?? []).length,
		bans: (manifest?.bans ?? []).length,
		webhooks: (manifest?.webhooks ?? []).length,
		events: (manifest?.scheduledEvents ?? []).length,
		messages,
		threads,
		blobs,
		memberRoles: (manifest?.memberRoles?.items ?? []).length,
		memberRolesMode: manifest?.memberRoles?.mode ?? 'none',
		hasOnboarding: Boolean(manifest?.onboarding),
		hasWelcomeScreen: Boolean(manifest?.welcomeScreen),
	};
}

const MEMBER_ROLES_MODES = new Set(['none', 'staff_only', 'full']);

export function normalizeCaptureOptions(opts = {}, backupCfg = {}) {
	const rawMemberMode = opts.includeMemberRoles ?? backupCfg.memberRolesMode ?? 'none';
	const includeMemberRoles = MEMBER_ROLES_MODES.has(rawMemberMode) ? rawMemberMode : 'none';
	return {
		includeAssets: opts.includeAssets !== undefined ? Boolean(opts.includeAssets) : (backupCfg.includeAssets !== false),
		includeBans: opts.includeBans !== undefined ? Boolean(opts.includeBans) : (backupCfg.includeBans !== false),
		includePins: opts.includePins !== undefined ? Boolean(opts.includePins) : (backupCfg.includePins !== false),
		includeInfoMessages: opts.includeInfoMessages !== undefined
			? Boolean(opts.includeInfoMessages)
			: (backupCfg.includeInfoMessages !== false),
		includeMemberRoles,
		memberRolesWhitelistIds: Array.isArray(opts.memberRolesWhitelistIds)
			? opts.memberRolesWhitelistIds.map(String).filter(Boolean)
			: [...(backupCfg.memberRolesWhitelistIds ?? [])],
		infoChannelIds: Array.isArray(opts.infoChannelIds)
			? opts.infoChannelIds.map(String).filter(Boolean)
			: [...(backupCfg.infoChannelIds ?? [])],
		excludeCategoryIds: Array.isArray(opts.excludeCategoryIds)
			? opts.excludeCategoryIds.map(String).filter(Boolean)
			: [...(backupCfg.excludeCategoryIds ?? [])],
		excludeChannelIds: Array.isArray(opts.excludeChannelIds)
			? opts.excludeChannelIds.map(String).filter(Boolean)
			: [...(backupCfg.excludeChannelIds ?? [])],
		excludeChannelRegex: opts.excludeChannelRegex !== undefined
			? String(opts.excludeChannelRegex ?? '').trim()
			: String(backupCfg.excludeChannelRegex ?? '').trim(),
		maxAttachmentBytes: Math.max(1, Math.min(50, Number(backupCfg.maxAttachmentMB ?? 10))) * 1024 * 1024,
		maxInfoChannelMessages: Math.max(10, Math.min(1000, Number(backupCfg.maxInfoChannelMessages ?? 200))),
	};
}

const RESTORE_MODES = new Set(['dry_run', 'selective', 'repair', 'clone']);

export function normalizeRestoreOptions(opts = {}) {
	const mode = RESTORE_MODES.has(opts.mode) ? opts.mode : 'dry_run';
	const sel = opts.selection && typeof opts.selection === 'object' ? opts.selection : {};
	const sections = opts.sections && typeof opts.sections === 'object' ? opts.sections : {};

	return {
		mode,
		targetGuildId: String(opts.targetGuildId ?? '').trim(),
		confirmGuildName: String(opts.confirmGuildName ?? '').trim(),
		wipeTarget: mode === 'clone' ? Boolean(opts.wipeTarget) : false,
		deleteExtra: mode === 'repair' ? Boolean(opts.deleteExtra) : false,
		applyBans: Boolean(opts.applyBans), // всегда false по умолчанию!
		applyBotConfig: Boolean(opts.applyBotConfig),
		downgradeCommunityChannels: opts.downgradeCommunityChannels !== false,
		skipPreRestoreSnapshot: Boolean(opts.skipPreRestoreSnapshot),
		selection: {
			roleIds: Array.isArray(sel.roleIds) ? sel.roleIds.map(String).filter(Boolean) : [],
			channelIds: Array.isArray(sel.channelIds) ? sel.channelIds.map(String).filter(Boolean) : [],
			sections: Array.isArray(sel.sections) ? sel.sections.map(String).filter(Boolean) : [],
		},
		sections: {
			guildSettings: sections.guildSettings !== false,
			roles: sections.roles !== false,
			channels: sections.channels !== false,
			automod: sections.automod !== false,
			onboarding: sections.onboarding !== false,
			welcomeScreen: sections.welcomeScreen !== false,
			emojis: sections.emojis !== false,
			stickers: sections.stickers !== false,
			soundboard: sections.soundboard !== false,
			messages: sections.messages !== false,
			events: sections.events !== false,
		},
	};
}

export function validateManifest(manifest) {
	if (!manifest || typeof manifest !== 'object') {
		throw new Error('Манифест бэкапа пустой или повреждён');
	}
	if (!Number.isInteger(manifest.schemaVersion) || manifest.schemaVersion < 1 || manifest.schemaVersion > BACKUP_SCHEMA_VERSION) {
		throw new Error(`Неподдерживаемая версия схемы бэкапа: ${manifest.schemaVersion}`);
	}
	if (!manifest.guild || typeof manifest.guild !== 'object' || !manifest.guild.id) {
		throw new Error('В манифесте отсутствуют данные гильдии');
	}
	if (!Array.isArray(manifest.roles) || !Array.isArray(manifest.channels)) {
		throw new Error('В манифесте отсутствуют списки roles/channels');
	}
	return true;
}
