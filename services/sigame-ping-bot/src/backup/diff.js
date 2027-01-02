// Сравнение двух снапшотов («Снапшот A ↔ Снапшот B») или «Снапшот ↔ Живой сервер».
// Учитывает специфику SIGame: 14 пар одноимённых ролей (real vs proxy),
// детальный diff по правам permissionOverwrites, AutoMod и Onboarding.

import { captureGuildSnapshot } from './capture.js';

const GUILD_COMPARE_FIELDS = [
	'name',
	'description',
	'preferredLocale',
	'verificationLevel',
	'defaultMessageNotifications',
	'explicitContentFilter',
	'afkTimeout',
	'afkChannelId',
	'systemChannelId',
	'systemChannelFlags',
	'rulesChannelId',
	'publicUpdatesChannelId',
	'safetyAlertsChannelId',
	'premiumProgressBarEnabled',
];

const ROLE_COMPARE_FIELDS = [
	'name',
	'color',
	'hoist',
	'mentionable',
	'permissions',
	'position',
	'unicodeEmoji',
	'botRoleKind',
];

const CHANNEL_COMPARE_FIELDS = [
	'name',
	'type',
	'parentId',
	'position',
	'topic',
	'nsfw',
	'rateLimitPerUser',
	'defaultAutoArchiveDuration',
	'bitrate',
	'userLimit',
	'rtcRegion',
	'videoQualityMode',
	'defaultSortOrder',
	'defaultForumLayout',
];

function stableJson(val) {
	if (val === null || val === undefined || typeof val !== 'object') return JSON.stringify(val);
	if (Array.isArray(val)) return `[${val.map(v => (v === undefined ? 'null' : stableJson(v))).join(',')}]`;
	const keys = Object.keys(val).filter(k => val[k] !== undefined).sort();
	return `{${keys.map(k => `${JSON.stringify(k)}:${stableJson(val[k])}`).join(',')}}`;
}

function diffOverwrites(baseList = [], targetList = []) {
	const baseMap = new Map(baseList.map(o => [`${o.type}:${o.id}`, o]));
	const targetMap = new Map(targetList.map(o => [`${o.type}:${o.id}`, o]));
	const added = [];
	const removed = [];
	const modified = [];

	for (const [k, t] of targetMap) {
		const b = baseMap.get(k);
		if (!b) {
			added.push(t);
		} else if (String(b.allow) !== String(t.allow) || String(b.deny) !== String(t.deny)) {
			modified.push({
				id: t.id,
				type: t.type,
				before: { allow: String(b.allow), deny: String(b.deny) },
				after: { allow: String(t.allow), deny: String(t.deny) },
			});
		}
	}
	for (const [k, b] of baseMap) {
		if (!targetMap.has(k)) removed.push(b);
	}
	return {
		hasChanges: added.length > 0 || removed.length > 0 || modified.length > 0,
		added,
		removed,
		modified,
	};
}

/**
 * Матчит роли между base и target: сначала по ID (и @everyone), затем по составному ключу
 * (nameLower, mentionable, botRoleKind), чтобы не перепутать 14 пар real/proxy.
 */
function matchRoles(baseRoles = [], targetRoles = []) {
	const matched = [];
	const usedTarget = new Set();
	const targetById = new Map(targetRoles.map(r => [String(r.id), r]));

	const unmatchedBase = [];
	for (const b of baseRoles) {
		if (b.isEveryone) {
			const te = targetRoles.find(t => t.isEveryone);
			if (te) {
				usedTarget.add(String(te.id));
				matched.push([b, te]);
				continue;
			}
		}
		const exact = targetById.get(String(b.id));
		if (exact && !usedTarget.has(String(exact.id))) {
			usedTarget.add(String(exact.id));
			matched.push([b, exact]);
		} else {
			unmatchedBase.push(b);
		}
	}

	const keyOf = r => `${String(r.name || '').toLowerCase()}|${Boolean(r.mentionable)}|${r.botRoleKind || ''}`;
	const remainingBase = [];
	for (const b of unmatchedBase) {
		const bKey = keyOf(b);
		const candidate = targetRoles.find(t => !usedTarget.has(String(t.id)) && !t.isEveryone && keyOf(t) === bKey);
		if (candidate) {
			usedTarget.add(String(candidate.id));
			matched.push([b, candidate]);
		} else {
			remainingBase.push(b);
		}
	}

	const added = targetRoles.filter(t => !usedTarget.has(String(t.id)));
	return { matched, removed: remainingBase, added };
}

function diffSimpleList(baseList = [], targetList = [], keyFn, compareFn, labelFn) {
	const baseMap = new Map(baseList.map(x => [keyFn(x), x]));
	const targetMap = new Map(targetList.map(x => [keyFn(x), x]));
	const added = [];
	const removed = [];
	const modified = [];

	for (const [k, t] of targetMap) {
		const b = baseMap.get(k);
		if (!b) {
			added.push(labelFn(t));
		} else {
			const changes = compareFn(b, t);
			if (changes.length > 0) {
				modified.push({ ...labelFn(t), changes });
			}
		}
	}
	for (const [k, b] of baseMap) {
		if (!targetMap.has(k)) {
			removed.push(labelFn(b));
		}
	}
	return { added, removed, modified };
}

/**
 * Сравнивает base (обычно сохранённый снапшот) с target (живой сервер или второй снапшот).
 * added = есть в target, нет в base; removed = было в base, исчезло в target.
 */
export function diffSnapshots(baseManifest, targetManifest) {
	// 1. Guild settings
	const guildChanges = [];
	const bg = baseManifest?.guild ?? {};
	const tg = targetManifest?.guild ?? {};
	for (const field of GUILD_COMPARE_FIELDS) {
		if (stableJson(bg[field] ?? null) !== stableJson(tg[field] ?? null)) {
			guildChanges.push({ field, before: bg[field] ?? null, after: tg[field] ?? null });
		}
	}

	// 2. Roles
	const roleMatch = matchRoles(baseManifest?.roles ?? [], targetManifest?.roles ?? []);
	const rolesModified = [];
	for (const [b, t] of roleMatch.matched) {
		const changes = [];
		for (const field of ROLE_COMPARE_FIELDS) {
			if (stableJson(b[field] ?? null) !== stableJson(t[field] ?? null)) {
				changes.push({ field, before: b[field] ?? null, after: t[field] ?? null });
			}
		}
		if (changes.length > 0) {
			rolesModified.push({
				id: t.id,
				name: t.name,
				botRoleKind: t.botRoleKind ?? b.botRoleKind ?? null,
				changes,
			});
		}
	}
	const rolesDiff = {
		added: roleMatch.added.map(r => ({ id: r.id, name: r.name, botRoleKind: r.botRoleKind ?? null, mentionable: Boolean(r.mentionable) })),
		removed: roleMatch.removed.map(r => ({ id: r.id, name: r.name, botRoleKind: r.botRoleKind ?? null, mentionable: Boolean(r.mentionable) })),
		modified: rolesModified,
	};

	// 3. Channels
	const baseChMap = new Map((baseManifest?.channels ?? []).map(c => [String(c.id), c]));
	const targetChMap = new Map((targetManifest?.channels ?? []).map(c => [String(c.id), c]));
	const channelsAdded = [];
	const channelsRemoved = [];
	const channelsModified = [];

	for (const [id, tc] of targetChMap) {
		const bc = baseChMap.get(id);
		if (!bc) {
			channelsAdded.push({ id: tc.id, name: tc.name, type: tc.type, parentId: tc.parentId ?? null });
			continue;
		}
		const changes = [];
		for (const field of CHANNEL_COMPARE_FIELDS) {
			if (stableJson(bc[field] ?? null) !== stableJson(tc[field] ?? null)) {
				changes.push({ field, before: bc[field] ?? null, after: tc[field] ?? null });
			}
		}
		if (stableJson(bc.availableTags ?? []) !== stableJson(tc.availableTags ?? [])) {
			changes.push({
				field: 'availableTags',
				before: (bc.availableTags ?? []).map(x => x.name),
				after: (tc.availableTags ?? []).map(x => x.name),
			});
		}
		const owDiff = diffOverwrites(bc.permissionOverwrites, tc.permissionOverwrites);
		if (owDiff.hasChanges) {
			changes.push({
				field: 'permissionOverwrites',
				added: owDiff.added.length,
				removed: owDiff.removed.length,
				modified: owDiff.modified.length,
				details: owDiff,
			});
		}
		if (changes.length > 0) {
			channelsModified.push({ id: tc.id, name: tc.name, type: tc.type, changes });
		}
	}
	for (const [id, bc] of baseChMap) {
		if (!targetChMap.has(id)) {
			channelsRemoved.push({ id: bc.id, name: bc.name, type: bc.type, parentId: bc.parentId ?? null });
		}
	}
	const channelsDiff = { added: channelsAdded, removed: channelsRemoved, modified: channelsModified };

	// 4. AutoMod
	const autoModDiff = diffSimpleList(
		baseManifest?.autoModRules ?? [],
		targetManifest?.autoModRules ?? [],
		r => String(r.id || r.name),
		(b, t) => {
			const ch = [];
			for (const f of ['name', 'enabled', 'triggerMetadata', 'actions', 'exemptRoles', 'exemptChannels']) {
				if (stableJson(b[f] ?? null) !== stableJson(t[f] ?? null)) {
					ch.push({ field: f, before: b[f] ?? null, after: t[f] ?? null });
				}
			}
			return ch;
		},
		r => ({ id: r.id, name: r.name, enabled: Boolean(r.enabled) }),
	);

	// 5. Onboarding & Welcome Screen
	const onboardingChanged = stableJson(baseManifest?.onboarding ?? null) !== stableJson(targetManifest?.onboarding ?? null);
	const welcomeChanged = stableJson(baseManifest?.welcomeScreen ?? null) !== stableJson(targetManifest?.welcomeScreen ?? null);

	// 6. Emojis, Stickers, Soundboard
	const emojisDiff = diffSimpleList(
		baseManifest?.emojis ?? [],
		targetManifest?.emojis ?? [],
		e => String(e.id || e.name),
		(b, t) => {
			const ch = [];
			if (b.name !== t.name) ch.push({ field: 'name', before: b.name, after: t.name });
			if (stableJson(b.roles ?? []) !== stableJson(t.roles ?? [])) ch.push({ field: 'roles', before: b.roles ?? [], after: t.roles ?? [] });
			return ch;
		},
		e => ({ id: e.id, name: e.name, animated: Boolean(e.animated) }),
	);

	const stickersDiff = diffSimpleList(
		baseManifest?.stickers ?? [],
		targetManifest?.stickers ?? [],
		s => String(s.id || s.name),
		(b, t) => {
			const ch = [];
			for (const f of ['name', 'tags', 'description']) {
				if (String(b[f] ?? '') !== String(t[f] ?? '')) ch.push({ field: f, before: b[f] ?? '', after: t[f] ?? '' });
			}
			return ch;
		},
		s => ({ id: s.id, name: s.name }),
	);

	const soundsDiff = diffSimpleList(
		baseManifest?.soundboardSounds ?? [],
		targetManifest?.soundboardSounds ?? [],
		s => String(s.id || s.name),
		(b, t) => {
			const ch = [];
			for (const f of ['name', 'volume', 'emojiId', 'emojiName']) {
				if (stableJson(b[f] ?? null) !== stableJson(t[f] ?? null)) ch.push({ field: f, before: b[f] ?? null, after: t[f] ?? null });
			}
			return ch;
		},
		s => ({ id: s.id, name: s.name }),
	);

	const counts = {
		guild: guildChanges.length,
		roles: rolesDiff.added.length + rolesDiff.removed.length + rolesDiff.modified.length,
		channels: channelsDiff.added.length + channelsDiff.removed.length + channelsDiff.modified.length,
		autoMod: autoModDiff.added.length + autoModDiff.removed.length + autoModDiff.modified.length,
		onboarding: onboardingChanged ? 1 : 0,
		welcomeScreen: welcomeChanged ? 1 : 0,
		emojis: emojisDiff.added.length + emojisDiff.removed.length + emojisDiff.modified.length,
		stickers: stickersDiff.added.length + stickersDiff.removed.length + stickersDiff.modified.length,
		soundboard: soundsDiff.added.length + soundsDiff.removed.length + soundsDiff.modified.length,
	};

	const totalChanges = Object.values(counts).reduce((a, b) => a + b, 0);

	return {
		baseId: baseManifest?.id ?? null,
		targetId: targetManifest?.id ?? 'live',
		baseGuildId: baseManifest?.guild?.id ?? null,
		targetGuildId: targetManifest?.guild?.id ?? null,
		hasChanges: totalChanges > 0,
		totalChanges,
		counts,
		guild: guildChanges,
		roles: rolesDiff,
		channels: channelsDiff,
		autoModRules: autoModDiff,
		onboarding: {
			changed: onboardingChanged,
			beforePrompts: (baseManifest?.onboarding?.prompts ?? []).length,
			afterPrompts: (targetManifest?.onboarding?.prompts ?? []).length,
		},
		welcomeScreen: {
			changed: welcomeChanged,
		},
		emojis: emojisDiff,
		stickers: stickersDiff,
		soundboardSounds: soundsDiff,
	};
}

/**
 * Быстро снимает структурный срез живого сервера (без скачивания медиа/сообщений/банов)
 * и сравнивает с сохранённым манифестом.
 */
export async function diffWithLiveGuild({ baseManifest, guild, config = {}, signal = null }) {
	const { manifest: liveManifest, warnings } = await captureGuildSnapshot({
		guild,
		config,
		store: null,
		options: {
			includeAssets: false,
			includeBans: false,
			includePins: false,
			includeInfoMessages: false,
			excludeCategoryIds: baseManifest?.captureOptions?.excludeCategoryIds ?? config.backup?.excludeCategoryIds ?? [],
			excludeChannelIds: baseManifest?.captureOptions?.excludeChannelIds ?? config.backup?.excludeChannelIds ?? [],
			excludeChannelRegex: baseManifest?.captureOptions?.excludeChannelRegex ?? config.backup?.excludeChannelRegex ?? '',
		},
		kind: 'live_probe',
		signal,
	});
	liveManifest.id = 'live';
	const diff = diffSnapshots(baseManifest, liveManifest);
	return { ...diff, warnings };
}
