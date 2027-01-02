// 12-шаговый DAG-движок восстановления Discord-сервера из снапшота.
// Поддерживает 4 режима:
//   - dry_run   — полный план, preflight-проверки, оценка запросов/времени, 0 мутаций;
//   - selective — точечный откат выбранных ролей/каналов/секций (undelete);
//   - repair    — in-place починка живого сервера с сохранением ID существующих объектов;
//   - clone     — развёртывание копии на новый/тестовый сервер + авто-ремап config.json.

import { captureGuildSnapshot } from './capture.js';
import { normalizeRestoreOptions } from './schema.js';
import { syncAutoModRule } from '../automod.js';

const DEFAULT_PACING = {
	rolePosMs: 500,
	emojiMs: 2800,
	stickerMs: 2600,
	soundMs: 2600,
	webhookMsgMs: 2200,
	banMs: 400,
};

const BITRATE_BY_TIER = [96_000, 128_000, 256_000, 384_000];
const EMOJI_LIMIT_BY_TIER = [50, 100, 150, 250];
const STICKER_LIMIT_BY_TIER = [5, 15, 30, 60];
const SOUND_LIMIT_BY_TIER = [8, 24, 36, 48];
const COMMUNITY_CHANNEL_TYPES = new Set([5, 13, 15, 16]); // Announcement, Stage, Forum, Media

function toArray(col) {
	if (!col) return [];
	if (Array.isArray(col)) return col;
	if (typeof col.values === 'function') return [...col.values()];
	return [];
}

function checkAborted(signal) {
	if (signal?.aborted) {
		const err = new Error('Задача отменена пользователем');
		err.name = 'AbortError';
		throw err;
	}
}

async function sleep(ms, signal) {
	if (!ms || ms <= 0) return;
	checkAborted(signal);
	await new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			const err = new Error('Задача отменена пользователем');
			err.name = 'AbortError';
			reject(err);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener?.('abort', onAbort);
			resolve();
		}, ms);
		timer.unref?.();
		signal?.addEventListener?.('abort', onAbort, { once: true });
	});
}

/**
 * Переписывает Snowflake ID внутри regexPatterns AutoMod (например <@&(?:id1|id2)>).
 */
export function remapAutoModRegexPatterns(patterns = [], roleIdMap = new Map()) {
	return (patterns ?? []).map(pattern => (
		String(pattern).replace(/\b(\d{17,21})\b/g, (m, id) => roleIdMap.get(id) ?? m)
	));
}

/**
 * Переписывает упоминания каналов <#id> и ролей <@&id> в текстах сообщений.
 */
export function rewriteMentions(text, roleIdMap, channelIdMap) {
	if (typeof text !== 'string' || !text) return '';
	return text
		.replace(/<@&(\d{17,21})>/g, (m, id) => (roleIdMap.has(id) ? `<@&${roleIdMap.get(id)}>` : m))
		.replace(/<#(\d{17,21})>/g, (m, id) => (channelIdMap.has(id) ? `<#${channelIdMap.get(id)}>` : m));
}

/**
 * Автоматически перемаппивает config.json бота под новые ID ролей/каналов/гильдии.
 */
export function remapBotConfig(sourceConfig, { targetGuildId, roleIdMap, channelIdMap, autoModRuleIdMap }) {
	if (!sourceConfig || typeof sourceConfig !== 'object') return null;
	const mapRole = id => (id ? (roleIdMap.get(String(id)) ?? String(id)) : '');
	const mapCh = id => (id ? (channelIdMap.get(String(id)) ?? String(id)) : '');
	const mapChList = list => (Array.isArray(list) ? list.map(mapCh).filter(Boolean) : []);
	const mapRoleList = list => (Array.isArray(list) ? list.map(mapRole).filter(Boolean) : []);

	const next = JSON.parse(JSON.stringify(sourceConfig));
	next.guildId = String(targetGuildId || next.guildId || '');

	if (Array.isArray(next.roles)) {
		next.roles = next.roles.map(r => ({
			...r,
			realRoleId: mapRole(r.realRoleId),
			proxyRoleId: mapRole(r.proxyRoleId),
		}));
	}
	if (Array.isArray(next.channels)) {
		next.channels = next.channels.map(c => ({
			...c,
			id: mapCh(c.id),
		}));
	}
	next.bypassRoleIds = mapRoleList(next.bypassRoleIds);

	if (next.vipGuard) {
		next.vipGuard.moderationChannelId = mapCh(next.vipGuard.moderationChannelId);
	}
	if (next.sigameMonitor) {
		next.sigameMonitor.statusChannelIds = mapChList(next.sigameMonitor.statusChannelIds);
		next.sigameMonitor.staffChannelId = mapCh(next.sigameMonitor.staffChannelId);
	}
	if (next.automod?.ruleId) {
		next.automod.ruleId = autoModRuleIdMap?.get(String(next.automod.ruleId)) ?? '';
	}
	if (next.backup) {
		next.backup.infoChannelIds = mapChList(next.backup.infoChannelIds);
		next.backup.excludeCategoryIds = mapChList(next.backup.excludeCategoryIds);
		next.backup.excludeChannelIds = mapChList(next.backup.excludeChannelIds);
		if (next.backup.guard) {
			next.backup.guard.driftReportChannelId = mapCh(next.backup.guard.driftReportChannelId);
		}
	}
	return next;
}

function getBotHighestRolePos(guild, liveRoles) {
	const me = guild?.members?.me ?? null;
	if (me?.roles?.highest) {
		return Number(me.roles.highest.rawPosition ?? me.roles.highest.position ?? 0);
	}
	const botId = guild?.client?.user?.id;
	if (botId) {
		const managed = liveRoles.find(r => r.tags?.botId === botId);
		if (managed) return Number(managed.rawPosition ?? managed.position ?? 0);
	}
	// Если данных о позиции бота в моке нет — не блокируем роли
	return Number.MAX_SAFE_INTEGER;
}

function roleMatchKey(r) {
	return `${String(r.name || '').trim().toLowerCase()}|${Boolean(r.mentionable)}|${r.botRoleKind || ''}`;
}

function findMatchingLiveRole(snapRole, liveRoles, usedLiveRoleIds, sameGuild, targetBotRoleKindById) {
	if (snapRole.isEveryone) {
		return liveRoles.find(r => String(r.id) === String(r.guild?.id) || r.name === '@everyone') ?? null;
	}
	if (sameGuild) {
		const byId = liveRoles.find(r => String(r.id) === String(snapRole.id) && !usedLiveRoleIds.has(String(r.id)));
		if (byId) return byId;
	}
	// Точный составной ключ: (nameLower, mentionable, botRoleKind) — различает 14 пар real vs proxy!
	const snapKey = roleMatchKey(snapRole);
	const exactComposite = liveRoles.find(lr => {
		if (usedLiveRoleIds.has(String(lr.id)) || lr.managed) return false;
		const lrKind = targetBotRoleKindById.get(String(lr.id)) ?? null;
		const lrKey = `${String(lr.name || '').trim().toLowerCase()}|${Boolean(lr.mentionable)}|${lrKind || ''}`;
		return lrKey === snapKey;
	});
	if (exactComposite) return exactComposite;

	// Фолбэк для чистого сервера без config.json: различаем по (nameLower, mentionable)
	const nameLower = String(snapRole.name || '').trim().toLowerCase();
	const byNameAndMention = liveRoles.find(lr => (
		!usedLiveRoleIds.has(String(lr.id))
		&& !lr.managed
		&& String(lr.name || '').trim().toLowerCase() === nameLower
		&& Boolean(lr.mentionable) === Boolean(snapRole.mentionable)
	));
	return byNameAndMention ?? null;
}

function findMatchingLiveChannel(snapCh, liveChannels, usedLiveChannelIds, sameGuild, channelIdMap) {
	if (sameGuild) {
		const byId = liveChannels.find(c => String(c.id) === String(snapCh.id) && !usedLiveChannelIds.has(String(c.id)));
		if (byId) return byId;
	}
	const mappedParent = snapCh.parentId ? (channelIdMap.get(String(snapCh.parentId)) ?? null) : null;
	const nameLower = String(snapCh.name || '').trim().toLowerCase();
	return liveChannels.find(lc => (
		!usedLiveChannelIds.has(String(lc.id))
		&& Number(lc.type) === Number(snapCh.type)
		&& String(lc.name || '').trim().toLowerCase() === nameLower
		&& String(lc.parentId ?? '') === String(mappedParent ?? '')
	)) ?? null;
}

function remapOverwrites(overwrites = [], roleIdMap, liveGuildId, snapGuildId, validRoleIds) {
	const out = [];
	for (const ow of overwrites) {
		if (Number(ow.type) === 0) {
			// Роль
			let targetId = roleIdMap.get(String(ow.id));
			if (!targetId && String(ow.id) === String(snapGuildId)) {
				targetId = String(liveGuildId);
			}
			if (!targetId) continue;
			if (validRoleIds && !validRoleIds.has(targetId) && targetId !== String(liveGuildId)) continue;
			out.push({
				id: targetId,
				type: 0,
				allow: BigInt(String(ow.allow ?? '0')),
				deny: BigInt(String(ow.deny ?? '0')),
			});
		} else {
			// Пользовательский overwrite оставляем как есть
			out.push({
				id: String(ow.id),
				type: 1,
				allow: BigInt(String(ow.allow ?? '0')),
				deny: BigInt(String(ow.deny ?? '0')),
			});
		}
	}
	return out;
}

function sanitizeWebhookName(raw) {
	let name = String(raw ?? 'Архив').trim().replace(/```/g, '');
	name = name.replace(/(discord|clyde|everyone|here)/gi, m => `${m[0]}\u200B${m.slice(1)}`);
	if (name.length > 80) name = name.slice(0, 80).trim();
	return name.length >= 1 ? name : 'Архив';
}

function makeDataUri(buffer, mime = 'application/octet-stream') {
	return `data:${mime};base64,${buffer.toString('base64')}`;
}

/**
 * Основная функция восстановления / dry-run / клонирования.
 */
export async function executeRestore({
	manifest,
	targetGuild,
	store,
	configStore = null,
	currentConfig = {},
	restAgent = undefined,
	options = {},
	onProgress = null,
	signal = null,
	pacing = {},
}) {
	if (!manifest) throw new Error('Манифест бэкапа не передан');
	if (!targetGuild) throw new Error('Целевой сервер Discord не найден');

	const opts = normalizeRestoreOptions(options);
	const pace = { ...DEFAULT_PACING, ...pacing };
	const isDryRun = opts.mode === 'dry_run';
	const isSelective = opts.mode === 'selective';
	const isClone = opts.mode === 'clone';
	const sameGuild = String(targetGuild.id) === String(manifest.guild?.id);

	if (isClone && sameGuild) {
		throw new Error('Режим clone предназначен для ДРУГОГО сервера; для текущего сервера используйте repair или selective');
	}

	const totalSteps = 12;
	const progress = (stage, doneSteps) => {
		try { onProgress?.({ stage, doneSteps, totalSteps }); } catch { /* ignore */ }
	};

	const plan = {
		mode: opts.mode,
		dryRun: isDryRun,
		sourceGuildId: String(manifest.guild?.id ?? ''),
		targetGuildId: String(targetGuild.id),
		targetGuildName: String(targetGuild.name ?? ''),
		preRestoreBackupId: null,
		toCreate: [],
		toUpdate: [],
		toDelete: [],
		toSkip: [],
		warnings: [],
		errors: [],
		createdCounts: {
			roles: 0,
			categories: 0,
			channels: 0,
			emojis: 0,
			stickers: 0,
			sounds: 0,
			automod: 0,
			messages: 0,
			threads: 0,
			bans: 0,
			events: 0,
		},
		updatedCounts: {
			guild: 0,
			roles: 0,
			channels: 0,
			automod: 0,
			onboarding: 0,
			welcomeScreen: 0,
		},
		estimatedRequests: 0,
		estimatedSec: 0,
		remappedBotConfig: null,
		appliedBotConfig: false,
	};

	const selRoles = new Set(opts.selection.roleIds);
	const selChannels = new Set(opts.selection.channelIds);
	const selSections = new Set(opts.selection.sections);

	const wantSection = name => {
		if (!opts.sections[name]) return false;
		if (!isSelective) return true;
		if (selSections.has(name)) return true;
		if (name === 'roles' && selRoles.size > 0) return true;
		if (name === 'channels' && selChannels.size > 0) return true;
		if (name === 'messages' && selChannels.size > 0 && opts.sections.messages) return true;
		return false;
	};

	// --- ШАГ 0: Preflight Check + Pre-Restore Auto-Snapshot ---
	checkAborted(signal);
	progress('Шаг 0/12: Preflight-проверка и страховочный снапшот', 0);

	const liveRoles = toArray(
		typeof targetGuild.roles?.fetch === 'function' ? await targetGuild.roles.fetch() : targetGuild.roles?.cache,
	);
	const liveChannels = toArray(
		typeof targetGuild.channels?.fetch === 'function' ? await targetGuild.channels.fetch() : targetGuild.channels?.cache,
	).filter(c => c && !c.isThread?.() && ![10, 11, 12].includes(Number(c.type)));

	const targetTier = Math.max(0, Math.min(3, Number(targetGuild.premiumTier ?? 0)));
	const targetFeatures = new Set([...(targetGuild.features ?? [])].map(String));
	const hasCommunity = targetFeatures.has('COMMUNITY');
	const hasRoleIcons = targetFeatures.has('ROLE_ICONS') || targetTier >= 2;
	const maxBitrate = BITRATE_BY_TIER[targetTier];
	const botHighestPos = getBotHighestRolePos(targetGuild, liveRoles);

	if (!hasCommunity) {
		const commCount = (manifest.channels ?? []).filter(c => COMMUNITY_CHANNEL_TYPES.has(Number(c.type))).length;
		if (commCount > 0 || manifest.onboarding) {
			plan.warnings.push(
				`На целевом сервере не включён режим COMMUNITY: ${commCount} спецканалов (Forum/Announcement/Stage) будут ${opts.downgradeCommunityChannels ? 'преобразованы в Text/Voice' : 'пропущены'}, а Discord Onboarding пропущен.`,
			);
		}
	}
	if (targetTier < Number(manifest.guild?.premiumTier ?? 0)) {
		plan.warnings.push(
			`Уровень буста целевого сервера (Tier ${targetTier}) ниже исходного (Tier ${manifest.guild?.premiumTier ?? 0}): bitrate войсов ограничен ${Math.round(maxBitrate / 1000)} кбит/с, возможны лимиты эмодзи/стикеров/звуков.`,
		);
	}

	// Страховочный pre_restore снапшот перед любой живой мутацией
	if (!isDryRun && !opts.skipPreRestoreSnapshot && store) {
		try {
			const pre = await captureGuildSnapshot({
				guild: targetGuild,
				config: currentConfig,
				store,
				restAgent,
				options: {
					includeAssets: false,
					includeBans: false,
					includePins: false,
					includeInfoMessages: false,
				},
				kind: 'pre_restore',
				label: `Авто-страховка перед ${opts.mode} (${manifest.id})`,
				signal,
			});
			const savedPre = store.saveBackup(pre.manifest, {
				kind: 'pre_restore',
				label: pre.manifest.label,
				createdBy: 'pre-restore',
			});
			plan.preRestoreBackupId = savedPre.id;
		} catch (err) {
			plan.warnings.push(`Не удалось создать pre-restore снапшот: ${err.message}`);
		}
	}

	// В режиме clone + wipeTarget очищаем целевой сервер (только каналы и управляемые роли ниже бота)
	if (isClone && opts.wipeTarget) {
		for (const ch of liveChannels) {
			plan.toDelete.push({ kind: 'channel', id: String(ch.id), name: ch.name });
			plan.estimatedRequests += 1;
			if (!isDryRun && typeof ch.delete === 'function') {
				checkAborted(signal);
				try {
					await ch.delete('Очистка целевого сервера перед clone');
				} catch (err) {
					plan.warnings.push(`Не удалось удалить канал #${ch.name}: ${err.message}`);
				}
			}
		}
		for (const r of liveRoles) {
			if (String(r.id) === String(targetGuild.id) || r.managed) continue;
			if (Number(r.rawPosition ?? r.position ?? 0) >= botHighestPos) {
				plan.warnings.push(`Роль ${r.name} выше роли бота — не удалена при wipe`);
				continue;
			}
			plan.toDelete.push({ kind: 'role', id: String(r.id), name: r.name });
			plan.estimatedRequests += 1;
			if (!isDryRun && typeof r.delete === 'function') {
				checkAborted(signal);
				try {
					await r.delete('Очистка целевого сервера перед clone');
				} catch (err) {
					plan.warnings.push(`Не удалось удалить роль ${r.name}: ${err.message}`);
				}
			}
		}
	}

	// Строим idMap для перемаппинга между старыми и новыми ID
	const roleIdMap = new Map();
	const channelIdMap = new Map();
	const emojiIdMap = new Map();
	const autoModRuleIdMap = new Map();

	const effectiveLiveRoles = (isClone && opts.wipeTarget && !isDryRun)
		? toArray(typeof targetGuild.roles?.fetch === 'function' ? await targetGuild.roles.fetch() : targetGuild.roles?.cache)
		: (isClone && opts.wipeTarget ? liveRoles.filter(r => String(r.id) === String(targetGuild.id) || r.managed) : liveRoles);

	const effectiveLiveChannels = (isClone && opts.wipeTarget && !isDryRun)
		? toArray(typeof targetGuild.channels?.fetch === 'function' ? await targetGuild.channels.fetch() : targetGuild.channels?.cache)
		: (isClone && opts.wipeTarget ? [] : liveChannels);

	// Предзаполняем базовый маппинг живых ролей и каналов для selective-режима
	const targetBotRoleKindById = new Map();
	if (sameGuild) {
		for (const r of currentConfig?.roles ?? []) {
			if (r.realRoleId) targetBotRoleKindById.set(String(r.realRoleId), 'real');
			if (r.proxyRoleId) targetBotRoleKindById.set(String(r.proxyRoleId), 'proxy');
		}
		for (const bid of currentConfig?.bypassRoleIds ?? []) {
			if (bid && !targetBotRoleKindById.has(String(bid))) targetBotRoleKindById.set(String(bid), 'bypass');
		}
	}

	roleIdMap.set(String(manifest.guild.id), String(targetGuild.id));
	if (isSelective) {
		for (const lr of effectiveLiveRoles) roleIdMap.set(String(lr.id), String(lr.id));
		for (const lc of effectiveLiveChannels) channelIdMap.set(String(lc.id), String(lc.id));
	}

	// --- ШАГ 1: Базовые настройки гильдии + иконка/баннер ---
	checkAborted(signal);
	progress('Шаг 1/12: Базовые настройки гильдии и графика', 1);

	if (wantSection('guildSettings')) {
		const sg = manifest.guild;
		const editData = {
			name: sg.name,
			verificationLevel: sg.verificationLevel,
			defaultMessageNotifications: sg.defaultMessageNotifications,
			explicitContentFilter: sg.explicitContentFilter,
			afkTimeout: sg.afkTimeout,
			premiumProgressBarEnabled: Boolean(sg.premiumProgressBarEnabled),
		};
		if (hasCommunity) {
			if (sg.description !== undefined) editData.description = sg.description;
			if (sg.preferredLocale) editData.preferredLocale = sg.preferredLocale;
		}
		if (store && sg.assets?.icon?.sha256) {
			const buf = store.readBlob(sg.assets.icon.sha256);
			if (buf) editData.icon = buf;
		}
		if (store && targetTier >= 2 && sg.assets?.banner?.sha256) {
			const buf = store.readBlob(sg.assets.banner.sha256);
			if (buf) editData.banner = buf;
		} else if (sg.assets?.banner?.sha256 && targetTier < 2) {
			plan.warnings.push('Баннер гильдии пропущен (требуется Boost Tier 2)');
		}
		if (store && targetTier >= 1 && sg.assets?.splash?.sha256) {
			const buf = store.readBlob(sg.assets.splash.sha256);
			if (buf) editData.splash = buf;
		}

		plan.toUpdate.push({ kind: 'guild', name: sg.name });
		plan.estimatedRequests += 1;
		if (!isDryRun && typeof targetGuild.edit === 'function') {
			try {
				await targetGuild.edit(editData);
				plan.updatedCounts.guild += 1;
			} catch (err) {
				plan.warnings.push(`Настройки гильдии: ${err.message}`);
			}
		}
	}

	// --- ШАГ 2: Роли (с защитой 14 пар real/proxy) ---
	checkAborted(signal);
	progress('Шаг 2/12: Роли и иерархия', 2);

	const usedLiveRoleIds = new Set();
	const rolePositionsToSet = [];
	const validTargetRoleIds = new Set([String(targetGuild.id)]);

	const snapRoles = [...(manifest.roles ?? [])].sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0));

	for (const sr of snapRoles) {
		checkAborted(signal);
		if (isSelective && selRoles.size > 0 && !selSections.has('roles') && !selRoles.has(String(sr.id))) {
			continue;
		}
		if (!wantSection('roles')) break;

		if (sr.isEveryone) {
			roleIdMap.set(String(sr.id), String(targetGuild.id));
			const ev = effectiveLiveRoles.find(r => String(r.id) === String(targetGuild.id)) ?? targetGuild.roles?.everyone;
			if (ev && String(ev.permissions?.bitfield ?? ev.permissions ?? '0') !== String(sr.permissions ?? '0')) {
				plan.toUpdate.push({ kind: 'role', name: '@everyone' });
				plan.estimatedRequests += 1;
				if (!isDryRun && typeof ev.edit === 'function') {
					try {
						await ev.edit({ permissions: BigInt(String(sr.permissions ?? '0')) });
						plan.updatedCounts.roles += 1;
					} catch (err) {
						plan.warnings.push(`Права @everyone: ${err.message}`);
					}
				}
			}
			continue;
		}

		if (sr.managed) {
			const liveManaged = effectiveLiveRoles.find(r => String(r.id) === String(sr.id));
			if (liveManaged) {
				roleIdMap.set(String(sr.id), String(liveManaged.id));
				validTargetRoleIds.add(String(liveManaged.id));
			}
			plan.toSkip.push({ kind: 'role', name: sr.name, reason: 'managed (интеграция/бот/буст)' });
			continue;
		}

		const matched = findMatchingLiveRole(sr, effectiveLiveRoles, usedLiveRoleIds, sameGuild, targetBotRoleKindById);
		const rolePayload = {
			name: sr.name,
			color: Number(sr.color ?? 0),
			hoist: Boolean(sr.hoist),
			mentionable: Boolean(sr.mentionable),
			permissions: BigInt(String(sr.permissions ?? '0')),
		};
		if (hasRoleIcons && sr.unicodeEmoji) {
			rolePayload.unicodeEmoji = sr.unicodeEmoji;
		} else if (hasRoleIcons && store && sr.iconBlob?.sha256) {
			const buf = store.readBlob(sr.iconBlob.sha256);
			if (buf) rolePayload.icon = buf;
		} else if ((sr.iconBlob || sr.unicodeEmoji) && !hasRoleIcons) {
			plan.warnings.push(`Иконка роли "${sr.name}" пропущена (требуется Boost Tier 2 / ROLE_ICONS)`);
		}

		if (matched) {
			usedLiveRoleIds.add(String(matched.id));
			roleIdMap.set(String(sr.id), String(matched.id));
			validTargetRoleIds.add(String(matched.id));
			const livePos = Number(matched.rawPosition ?? matched.position ?? 0);
			if (livePos >= botHighestPos) {
				plan.toSkip.push({ kind: 'role', name: sr.name, reason: 'роль выше или равна роли бота' });
				plan.warnings.push(`Роль "${sr.name}" (pos=${livePos}) не ниже роли бота (pos=${botHighestPos}) — пропущена`);
				continue;
			}
			const needsEdit = (
				matched.name !== sr.name
				|| Number(matched.color ?? 0) !== Number(sr.color ?? 0)
				|| Boolean(matched.hoist) !== Boolean(sr.hoist)
				|| Boolean(matched.mentionable) !== Boolean(sr.mentionable)
				|| String(matched.permissions?.bitfield ?? matched.permissions ?? '0') !== String(sr.permissions ?? '0')
			);
			if (needsEdit) {
				plan.toUpdate.push({ kind: 'role', id: String(matched.id), name: sr.name, botRoleKind: sr.botRoleKind ?? null });
				plan.estimatedRequests += 1;
				if (!isDryRun && typeof matched.edit === 'function') {
					try {
						await matched.edit(rolePayload);
						plan.updatedCounts.roles += 1;
					} catch (err) {
						plan.warnings.push(`Обновление роли "${sr.name}": ${err.message}`);
					}
				}
			}
			rolePositionsToSet.push({ role: String(matched.id), position: Math.max(1, Number(sr.position ?? 1)) });
		} else {
			plan.toCreate.push({ kind: 'role', name: sr.name, botRoleKind: sr.botRoleKind ?? null, mentionable: Boolean(sr.mentionable) });
			plan.estimatedRequests += 1;
			if (isDryRun) {
				const fakeId = `new_role_${sr.id}`;
				roleIdMap.set(String(sr.id), fakeId);
				validTargetRoleIds.add(fakeId);
			} else if (typeof targetGuild.roles?.create === 'function') {
				try {
					const created = await targetGuild.roles.create(rolePayload);
					roleIdMap.set(String(sr.id), String(created.id));
					validTargetRoleIds.add(String(created.id));
					plan.createdCounts.roles += 1;
					rolePositionsToSet.push({ role: String(created.id), position: Math.max(1, Number(sr.position ?? 1)) });
				} catch (err) {
					plan.warnings.push(`Создание роли "${sr.name}": ${err.message}`);
				}
			}
		}
	}

	// Порядок ролей (только ниже роли бота)
	if (wantSection('roles') && rolePositionsToSet.length > 1) {
		const safePositions = rolePositionsToSet
			.filter(p => p.position < botHighestPos)
			.sort((a, b) => a.position - b.position)
			.map((p, idx) => ({ role: p.role, position: Math.min(idx + 1, Math.max(1, botHighestPos - 1)) }));
		if (safePositions.length > 1) {
			plan.estimatedRequests += 1;
			if (!isDryRun && typeof targetGuild.roles?.setPositions === 'function') {
				try {
					await targetGuild.roles.setPositions(safePositions);
					await sleep(pace.rolePosMs, signal);
				} catch (err) {
					plan.warnings.push(`Сортировка ролей: ${err.message}`);
				}
			}
		}
	}

	// --- ШАГ 3: Кастомные эмодзи (до форумов и Soundboard!) ---
	checkAborted(signal);
	progress('Шаг 3/12: Кастомные эмодзи', 3);

	const liveEmojis = toArray(
		typeof targetGuild.emojis?.fetch === 'function' ? await targetGuild.emojis.fetch().catch(() => []) : targetGuild.emojis?.cache,
	);
	const emojiLimit = EMOJI_LIMIT_BY_TIER[targetTier];
	let normalCount = liveEmojis.filter(e => !e.animated).length;
	let animCount = liveEmojis.filter(e => e.animated).length;

	for (const se of manifest.emojis ?? []) {
		checkAborted(signal);
		const existing = liveEmojis.find(e => e.name === se.name && Boolean(e.animated) === Boolean(se.animated));
		if (existing) {
			emojiIdMap.set(String(se.id), String(existing.id));
			continue;
		}
		if (!wantSection('emojis')) continue;
		if (!store || !se.blob?.sha256) {
			plan.toSkip.push({ kind: 'emoji', name: se.name, reason: 'нет бинарного файла blob' });
			continue;
		}
		if (se.animated ? animCount >= emojiLimit : normalCount >= emojiLimit) {
			plan.toSkip.push({ kind: 'emoji', name: se.name, reason: `лимит Tier ${targetTier} (${emojiLimit})` });
			plan.warnings.push(`Эмодзи :${se.name}: пропущено — достигнут лимит Tier ${targetTier} (${emojiLimit})`);
			continue;
		}

		plan.toCreate.push({ kind: 'emoji', name: se.name, animated: Boolean(se.animated) });
		plan.estimatedRequests += 1;
		plan.estimatedSec += pace.emojiMs / 1000;

		if (!isDryRun && typeof targetGuild.emojis?.create === 'function') {
			const buf = store.readBlob(se.blob.sha256);
			if (!buf) {
				plan.warnings.push(`Blob эмодзи :${se.name}: не найден на диске`);
				continue;
			}
			try {
				const mappedRoles = (se.roles ?? []).map(id => roleIdMap.get(String(id))).filter(Boolean);
				const created = await targetGuild.emojis.create({
					attachment: buf,
					name: se.name,
					...(mappedRoles.length > 0 ? { roles: mappedRoles } : {}),
				});
				emojiIdMap.set(String(se.id), String(created.id));
				plan.createdCounts.emojis += 1;
				if (se.animated) animCount += 1; else normalCount += 1;
				await sleep(pace.emojiMs, signal);
			} catch (err) {
				plan.warnings.push(`Эмодзи :${se.name}: ${err.message}`);
			}
		}
	}

	// --- ШАГ 4 и 5: Категории → Каналы и Форумы ---
	checkAborted(signal);
	progress('Шаг 4/12: Категории и права доступа', 4);

	const usedLiveChannelIds = new Set();
	const createdChannelObjs = new Map(); // snapId -> live/created channel object
	const channelPositionsToSet = [];

	const snapCategories = (manifest.channels ?? [])
		.filter(c => Number(c.type) === 4)
		.sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0));

	const snapNonCategories = (manifest.channels ?? [])
		.filter(c => Number(c.type) !== 4)
		.sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0));

	// Какие категории нужны при selective (если выбрали канал внутри удалённой категории)
	const neededParentIds = new Set();
	if (isSelective && selChannels.size > 0) {
		for (const sc of snapNonCategories) {
			if (selChannels.has(String(sc.id)) && sc.parentId) {
				neededParentIds.add(String(sc.parentId));
			}
		}
	}

	async function upsertChannel(sc, isCategory) {
		checkAborted(signal);
		if (isSelective && selChannels.size > 0 && !selSections.has('channels')) {
			const wanted = selChannels.has(String(sc.id)) || (isCategory && neededParentIds.has(String(sc.id)));
			if (!wanted) return;
		}
		if (!wantSection('channels')) return;

		const matched = findMatchingLiveChannel(sc, effectiveLiveChannels, usedLiveChannelIds, sameGuild, channelIdMap);
		let targetType = Number(sc.type);
		if (!isCategory && COMMUNITY_CHANNEL_TYPES.has(targetType) && !hasCommunity) {
			if (opts.downgradeCommunityChannels) {
				const origType = targetType;
				targetType = origType === 13 ? 2 : 0;
				plan.warnings.push(`Канал #${sc.name}: тип ${origType} преобразован в ${targetType === 2 ? 'Voice' : 'Text'} (нет COMMUNITY)`);
			} else {
				plan.toSkip.push({ kind: 'channel', name: sc.name, reason: 'требуется COMMUNITY' });
				return;
			}
		}

		const overwrites = remapOverwrites(
			sc.permissionOverwrites,
			roleIdMap,
			targetGuild.id,
			manifest.guild.id,
			isDryRun ? null : validTargetRoleIds,
		);

		const mappedParentId = sc.parentId ? (channelIdMap.get(String(sc.parentId)) ?? null) : null;
		const payload = {
			name: sc.name,
			permissionOverwrites: overwrites,
		};

		if (!isCategory) {
			payload.parent = mappedParentId;
			if ([0, 5, 15, 16].includes(targetType)) {
				if (sc.topic !== null && sc.topic !== undefined) payload.topic = sc.topic;
				payload.nsfw = Boolean(sc.nsfw);
				payload.rateLimitPerUser = Number(sc.rateLimitPerUser ?? 0);
				if (sc.defaultAutoArchiveDuration) payload.defaultAutoArchiveDuration = sc.defaultAutoArchiveDuration;
			}
			if ([2, 13].includes(targetType)) {
				const rawBitrate = Number(sc.bitrate || 64_000);
				const clamped = Math.max(8_000, Math.min(maxBitrate, rawBitrate));
				if (rawBitrate > maxBitrate) {
					plan.warnings.push(`Войс #${sc.name}: bitrate снижен с ${rawBitrate} до ${clamped} (Tier ${targetTier})`);
				}
				payload.bitrate = clamped;
				if (sc.userLimit !== null && sc.userLimit !== undefined) payload.userLimit = Number(sc.userLimit);
				if (sc.rtcRegion) payload.rtcRegion = sc.rtcRegion;
				if (sc.videoQualityMode) payload.videoQualityMode = sc.videoQualityMode;
			}
			if (targetType === 15 || targetType === 16) {
				if (Array.isArray(sc.availableTags) && sc.availableTags.length > 0) {
					payload.availableTags = sc.availableTags.map(t => ({
						name: t.name,
						moderated: Boolean(t.moderated),
						emoji: t.emojiId
							? { id: emojiIdMap.get(String(t.emojiId)) ?? null, name: t.emojiName ?? null }
							: (t.emojiName ? { id: null, name: t.emojiName } : null),
					})).map(t => (t.emoji && !t.emoji.id && !t.emoji.name ? { ...t, emoji: null } : t));
				}
				if (sc.defaultReactionEmoji) {
					const mappedEmojiId = sc.defaultReactionEmoji.id
						? (emojiIdMap.get(String(sc.defaultReactionEmoji.id)) ?? null)
						: null;
					if (mappedEmojiId || sc.defaultReactionEmoji.name) {
						payload.defaultReactionEmoji = {
							id: mappedEmojiId,
							name: mappedEmojiId ? null : sc.defaultReactionEmoji.name,
						};
					}
				}
				if (sc.defaultSortOrder !== null && sc.defaultSortOrder !== undefined) payload.defaultSortOrder = sc.defaultSortOrder;
				if (sc.defaultForumLayout !== null && sc.defaultForumLayout !== undefined) payload.defaultForumLayout = sc.defaultForumLayout;
			}
		}

		if (matched) {
			usedLiveChannelIds.add(String(matched.id));
			channelIdMap.set(String(sc.id), String(matched.id));
			createdChannelObjs.set(String(sc.id), matched);

			// В selective-режиме категорию-родителя трогаем только если её явно выбрали
			if (isSelective && isCategory && !selChannels.has(String(sc.id)) && !selSections.has('channels')) {
				return;
			}

			plan.toUpdate.push({ kind: isCategory ? 'category' : 'channel', id: String(matched.id), name: sc.name });
			plan.estimatedRequests += 1;
			if (!isDryRun && typeof matched.edit === 'function') {
				try {
					await matched.edit(payload);
					plan.updatedCounts.channels += 1;
				} catch (err) {
					plan.warnings.push(`Обновление канала #${sc.name}: ${err.message}`);
				}
			}
			channelPositionsToSet.push({ channel: String(matched.id), position: Number(sc.position ?? 0) });
		} else {
			plan.toCreate.push({ kind: isCategory ? 'category' : 'channel', name: sc.name, type: targetType });
			plan.estimatedRequests += 1;
			if (isDryRun) {
				channelIdMap.set(String(sc.id), `new_ch_${sc.id}`);
			} else if (typeof targetGuild.channels?.create === 'function') {
				try {
					const created = await targetGuild.channels.create({
						...payload,
						type: targetType,
					});
					channelIdMap.set(String(sc.id), String(created.id));
					createdChannelObjs.set(String(sc.id), created);
					if (isCategory) plan.createdCounts.categories += 1;
					else plan.createdCounts.channels += 1;
					channelPositionsToSet.push({ channel: String(created.id), position: Number(sc.position ?? 0) });
				} catch (err) {
					plan.warnings.push(`Создание канала #${sc.name}: ${err.message}`);
				}
			}
		}
	}

	for (const cat of snapCategories) {
		await upsertChannel(cat, true);
	}

	progress('Шаг 5/12: Текстовые, голосовые каналы и форумы', 5);
	for (const ch of snapNonCategories) {
		await upsertChannel(ch, false);
	}

	if (wantSection('channels') && channelPositionsToSet.length > 1) {
		plan.estimatedRequests += 1;
		if (!isDryRun && typeof targetGuild.channels?.setPositions === 'function') {
			try {
				await targetGuild.channels.setPositions(channelPositionsToSet);
			} catch (err) {
				plan.warnings.push(`Сортировка каналов: ${err.message}`);
			}
		}
	}

	// --- ШАГ 6: Системные ссылки гильдии (AFK, System, Rules, Updates) ---
	checkAborted(signal);
	progress('Шаг 6/12: Системные каналы гильдии', 6);

	if (wantSection('guildSettings')) {
		const sg = manifest.guild;
		const sysPatch = {};
		if (sg.afkChannelId && channelIdMap.has(String(sg.afkChannelId))) {
			sysPatch.afkChannel = channelIdMap.get(String(sg.afkChannelId));
		}
		if (sg.systemChannelId && channelIdMap.has(String(sg.systemChannelId))) {
			sysPatch.systemChannel = channelIdMap.get(String(sg.systemChannelId));
			sysPatch.systemChannelFlags = sg.systemChannelFlags;
		}
		if (hasCommunity) {
			if (sg.rulesChannelId && channelIdMap.has(String(sg.rulesChannelId))) {
				sysPatch.rulesChannel = channelIdMap.get(String(sg.rulesChannelId));
			}
			if (sg.publicUpdatesChannelId && channelIdMap.has(String(sg.publicUpdatesChannelId))) {
				sysPatch.publicUpdatesChannel = channelIdMap.get(String(sg.publicUpdatesChannelId));
			}
			if (sg.safetyAlertsChannelId && channelIdMap.has(String(sg.safetyAlertsChannelId))) {
				sysPatch.safetyAlertsChannel = channelIdMap.get(String(sg.safetyAlertsChannelId));
			}
		}
		if (Object.keys(sysPatch).length > 0) {
			plan.estimatedRequests += 1;
			if (!isDryRun && typeof targetGuild.edit === 'function') {
				try {
					await targetGuild.edit(sysPatch);
				} catch (err) {
					plan.warnings.push(`Системные каналы гильдии: ${err.message}`);
				}
			}
		}
	}

	// --- ШАГ 7: AutoMod (с перемаппингом regexPatterns и exempt IDs) ---
	checkAborted(signal);
	progress('Шаг 7/12: Правила Discord AutoMod', 7);

	if (wantSection('automod') && (manifest.autoModRules ?? []).length > 0) {
		const liveRules = toArray(
			typeof targetGuild.autoModerationRules?.fetch === 'function'
				? await targetGuild.autoModerationRules.fetch().catch(() => [])
				: [],
		);

		for (const sr of manifest.autoModRules) {
			checkAborted(signal);
			const remappedRegex = remapAutoModRegexPatterns(sr.triggerMetadata?.regexPatterns ?? [], roleIdMap);
			const exemptRoles = [...new Set((sr.exemptRoles ?? []).map(id => roleIdMap.get(String(id))).filter(Boolean))].slice(0, 20);
			const exemptChannels = [...new Set((sr.exemptChannels ?? []).map(id => channelIdMap.get(String(id))).filter(Boolean))].slice(0, 50);

			const actions = (sr.actions ?? []).map(a => {
				const meta = a.metadata ? { ...a.metadata } : undefined;
				if (meta?.channelId) {
					const mapped = channelIdMap.get(String(meta.channelId));
					if (mapped) meta.channelId = mapped;
					else delete meta.channelId;
				}
				return { type: a.type, ...(meta ? { metadata: meta } : {}) };
			});

			const triggerMetadata = { ...(sr.triggerMetadata ?? {}) };
			if (remappedRegex.length > 0) triggerMetadata.regexPatterns = remappedRegex;

			const payload = {
				name: sr.name,
				eventType: sr.eventType ?? 1,
				triggerType: sr.triggerType ?? 1,
				triggerMetadata,
				actions,
				enabled: Boolean(sr.enabled),
				exemptRoles,
				exemptChannels,
			};

			const existing = liveRules.find(lr => (sameGuild && String(lr.id) === String(sr.id)) || lr.name === sr.name);
			if (existing) {
				plan.toUpdate.push({ kind: 'automod', id: String(existing.id), name: sr.name });
				plan.estimatedRequests += 1;
				if (!isDryRun && typeof existing.edit === 'function') {
					try {
						const saved = await existing.edit(payload);
						autoModRuleIdMap.set(String(sr.id), String(saved?.id ?? existing.id));
						plan.updatedCounts.automod += 1;
					} catch (err) {
						plan.warnings.push(`AutoMod "${sr.name}": ${err.message}`);
					}
				}
			} else {
				plan.toCreate.push({ kind: 'automod', name: sr.name });
				plan.estimatedRequests += 1;
				if (!isDryRun && typeof targetGuild.autoModerationRules?.create === 'function') {
					try {
						const saved = await targetGuild.autoModerationRules.create(payload);
						autoModRuleIdMap.set(String(sr.id), String(saved?.id ?? ''));
						plan.createdCounts.automod += 1;
					} catch (err) {
						plan.warnings.push(`AutoMod "${sr.name}": ${err.message}`);
					}
				}
			}
		}
	}

	// --- ШАГ 8: Discord Onboarding и Welcome Screen ---
	checkAborted(signal);
	progress('Шаг 8/12: Discord Onboarding и Welcome Screen', 8);

	if (wantSection('onboarding') && manifest.onboarding) {
		if (!hasCommunity) {
			plan.toSkip.push({ kind: 'onboarding', name: 'Onboarding', reason: 'требуется COMMUNITY' });
		} else {
			const ob = manifest.onboarding;
			const defaultChannels = (ob.defaultChannelIds ?? []).map(id => channelIdMap.get(String(id))).filter(Boolean);
			const prompts = (ob.prompts ?? []).map(p => ({
				title: p.title,
				type: p.type ?? 0,
				singleSelect: Boolean(p.singleSelect),
				required: Boolean(p.required),
				inOnboarding: p.inOnboarding !== false,
				options: (p.options ?? []).map(opt => {
					const emoji = opt.emoji
						? (opt.emoji.id
							? (emojiIdMap.has(String(opt.emoji.id)) ? { id: emojiIdMap.get(String(opt.emoji.id)), name: opt.emoji.name } : undefined)
							: (opt.emoji.name ? { name: opt.emoji.name } : undefined))
						: undefined;
					return {
						title: opt.title,
						description: opt.description ?? null,
						...(emoji ? { emoji } : {}),
						channels: (opt.channelIds ?? []).map(id => channelIdMap.get(String(id))).filter(Boolean),
						roles: (opt.roleIds ?? []).map(id => roleIdMap.get(String(id))).filter(Boolean),
					};
				}),
			}));

			plan.toUpdate.push({ kind: 'onboarding', name: `Onboarding (${prompts.length} экранов)` });
			plan.estimatedRequests += 1;
			if (!isDryRun && typeof targetGuild.editOnboarding === 'function') {
				try {
					await targetGuild.editOnboarding({
						enabled: Boolean(ob.enabled),
						mode: ob.mode ?? 0,
						defaultChannels,
						prompts,
					});
					plan.updatedCounts.onboarding += 1;
				} catch (err) {
					plan.warnings.push(`Onboarding: ${err.message}`);
				}
			}
		}
	}

	if (wantSection('welcomeScreen') && manifest.welcomeScreen) {
		const ws = manifest.welcomeScreen;
		const welcomeChannels = (ws.welcomeChannels ?? [])
			.map(wc => {
				const chId = channelIdMap.get(String(wc.channelId));
				if (!chId) return null;
				const emId = wc.emojiId ? (emojiIdMap.get(String(wc.emojiId)) ?? null) : null;
				return {
					channel: chId,
					description: wc.description,
					emoji: emId || wc.emojiName || undefined,
				};
			})
			.filter(Boolean);

		if (welcomeChannels.length > 0) {
			plan.toUpdate.push({ kind: 'welcomeScreen', name: 'Welcome Screen' });
			plan.estimatedRequests += 1;
			if (!isDryRun && typeof targetGuild.editWelcomeScreen === 'function') {
				try {
					await targetGuild.editWelcomeScreen({
						enabled: Boolean(ws.enabled),
						description: ws.description ?? undefined,
						welcomeChannels,
					});
					plan.updatedCounts.welcomeScreen += 1;
				} catch (err) {
					plan.warnings.push(`Welcome Screen: ${err.message}`);
				}
			}
		}
	}

	// --- ШАГ 9: Стикеры и Soundboard ---
	checkAborted(signal);
	progress('Шаг 9/12: Стикеры и Soundboard', 9);

	if (wantSection('stickers') && (manifest.stickers ?? []).length > 0) {
		const liveStickers = toArray(
			typeof targetGuild.stickers?.fetch === 'function' ? await targetGuild.stickers.fetch().catch(() => []) : targetGuild.stickers?.cache,
		);
		let stickerCount = liveStickers.length;
		const stickerLimit = STICKER_LIMIT_BY_TIER[targetTier];

		for (const ss of manifest.stickers) {
			checkAborted(signal);
			if (liveStickers.some(s => s.name === ss.name)) continue;
			if (Number(ss.formatType) === 3) {
				plan.toSkip.push({ kind: 'sticker', name: ss.name, reason: 'Lottie (формат 3 не поддерживается обычным API)' });
				plan.warnings.push(`Стикер "${ss.name}" (Lottie) пропущен`);
				continue;
			}
			if (stickerCount >= stickerLimit) {
				plan.toSkip.push({ kind: 'sticker', name: ss.name, reason: `лимит Tier ${targetTier} (${stickerLimit})` });
				plan.warnings.push(`Стикер "${ss.name}" пропущен — лимит Tier ${targetTier} (${stickerLimit})`);
				continue;
			}
			if (!store || !ss.blob?.sha256) {
				plan.toSkip.push({ kind: 'sticker', name: ss.name, reason: 'нет blob' });
				continue;
			}

			plan.toCreate.push({ kind: 'sticker', name: ss.name });
			plan.estimatedRequests += 1;
			plan.estimatedSec += pace.stickerMs / 1000;

			if (!isDryRun && typeof targetGuild.stickers?.create === 'function') {
				const buf = store.readBlob(ss.blob.sha256);
				if (!buf) continue;
				try {
					await targetGuild.stickers.create({
						file: buf,
						name: ss.name,
						tags: ss.tags || 'smile',
						description: ss.description || '',
					});
					stickerCount += 1;
					plan.createdCounts.stickers += 1;
					await sleep(pace.stickerMs, signal);
				} catch (err) {
					plan.warnings.push(`Стикер "${ss.name}": ${err.message}`);
				}
			}
		}
	}

	if (wantSection('soundboard') && (manifest.soundboardSounds ?? []).length > 0) {
		const liveSounds = toArray(
			typeof targetGuild.soundboardSounds?.fetch === 'function' ? await targetGuild.soundboardSounds.fetch().catch(() => []) : [],
		);
		let soundCount = liveSounds.length;
		const soundLimit = SOUND_LIMIT_BY_TIER[targetTier];

		for (const snd of manifest.soundboardSounds) {
			checkAborted(signal);
			if (liveSounds.some(s => s.name === snd.name)) continue;
			if (soundCount >= soundLimit) {
				plan.toSkip.push({ kind: 'soundboard', name: snd.name, reason: `лимит Tier ${targetTier} (${soundLimit})` });
				plan.warnings.push(`Soundboard "${snd.name}" пропущен — лимит Tier ${targetTier} (${soundLimit})`);
				continue;
			}
			if (!store || !snd.blob?.sha256) {
				plan.toSkip.push({ kind: 'soundboard', name: snd.name, reason: 'нет blob' });
				continue;
			}

			plan.toCreate.push({ kind: 'soundboard', name: snd.name });
			plan.estimatedRequests += 1;
			plan.estimatedSec += pace.soundMs / 1000;

			if (!isDryRun && typeof targetGuild.soundboardSounds?.create === 'function') {
				const buf = store.readBlob(snd.blob.sha256);
				if (!buf) continue;
				try {
					const mappedEmojiId = snd.emojiId ? (emojiIdMap.get(String(snd.emojiId)) ?? null) : null;
					await targetGuild.soundboardSounds.create({
						name: snd.name,
						sound: makeDataUri(buf, snd.blob.mime || 'audio/ogg'),
						volume: Number(snd.volume ?? 1),
						...(mappedEmojiId ? { emojiId: mappedEmojiId } : (snd.emojiName ? { emojiName: snd.emojiName } : {})),
					});
					soundCount += 1;
					plan.createdCounts.sounds += 1;
					await sleep(pace.soundMs, signal);
				} catch (err) {
					plan.warnings.push(`Soundboard "${snd.name}": ${err.message}`);
				}
			}
		}
	}

	// --- ШАГ 10: Закрепы, инфо-каналы и ветки форума (1 временный вебхук/канал) ---
	checkAborted(signal);
	progress('Шаг 10/12: Инфо-сообщения, закрепы и ветки форума', 10);

	if (wantSection('messages') && manifest.messages && typeof manifest.messages === 'object') {
		for (const [oldChId, chMsgs] of Object.entries(manifest.messages)) {
			checkAborted(signal);
			if (isSelective && selChannels.size > 0 && !selSections.has('messages') && !selChannels.has(String(oldChId))) {
				continue;
			}
			const newChId = channelIdMap.get(String(oldChId));
			if (!newChId) continue;

			const items = chMsgs?.items ?? [];
			const threads = chMsgs?.threads ?? [];
			const totalMsgs = items.length + threads.reduce((acc, t) => acc + (t.items?.length ?? 0), 0);
			if (totalMsgs === 0) continue;

			plan.toCreate.push({ kind: 'messages', channelId: newChId, count: totalMsgs, threads: threads.length });
			plan.estimatedRequests += totalMsgs + 2;
			plan.estimatedSec += (totalMsgs * pace.webhookMsgMs) / 1000;

			if (isDryRun) continue;

			let targetCh = createdChannelObjs.get(String(oldChId))
				?? targetGuild.channels?.cache?.get?.(newChId)
				?? null;
			if (!targetCh && typeof targetGuild.channels?.fetch === 'function') {
				targetCh = await targetGuild.channels.fetch(newChId).catch(() => null);
			}
			if (!targetCh) continue;

			// Форум-ветки
			if (threads.length > 0 && typeof targetCh.threads?.create === 'function') {
				for (const th of threads) {
					checkAborted(signal);
					const [starter, ...rest] = th.items ?? [];
					if (!starter) continue;
					try {
						const starterContent = rewriteMentions(starter.content, roleIdMap, channelIdMap) || '_(без текста)_';
						const starterFiles = buildRestoreFiles(starter.attachments, store);
						const createdThread = await targetCh.threads.create({
							name: String(th.name || 'Тема').slice(0, 100),
							message: {
								content: starterContent.slice(0, 2000),
								...(starter.embeds?.length ? { embeds: starter.embeds } : {}),
								...(starterFiles.length ? { files: starterFiles } : {}),
								allowedMentions: { parse: [] },
							},
						});
						plan.createdCounts.threads += 1;
						plan.createdCounts.messages += 1;
						await sleep(pace.webhookMsgMs, signal);

						for (const msg of rest) {
							checkAborted(signal);
							const content = rewriteMentions(msg.content, roleIdMap, channelIdMap);
							const files = buildRestoreFiles(msg.attachments, store);
							if (!content && !msg.embeds?.length && !files.length) continue;
							await createdThread.send?.({
								content: content.slice(0, 2000) || undefined,
								...(msg.embeds?.length ? { embeds: msg.embeds } : {}),
								...(files.length ? { files } : {}),
								allowedMentions: { parse: [] },
							});
							plan.createdCounts.messages += 1;
							await sleep(pace.webhookMsgMs, signal);
						}
					} catch (err) {
						plan.warnings.push(`Ветка форума "${th.name}": ${err.message}`);
					}
				}
			}

			// Обычные сообщения и закрепы через 1 временный вебхук канала (с обязательным удалением в finally)
			if (items.length > 0 && typeof targetCh.createWebhook === 'function') {
				let tempHook = null;
				try {
					tempHook = await targetCh.createWebhook({ name: 'SIGame Restore Temp' });
					for (const msg of items) {
						checkAborted(signal);
						const rewritten = rewriteMentions(msg.content, roleIdMap, channelIdMap);
						const files = buildRestoreFiles(msg.attachments, store);
						const embeds = msg.embeds ?? [];
						if (!rewritten && embeds.length === 0 && files.length === 0) continue;

						const tsNote = msg.createdTimestamp
							? `\n-# Архив · <t:${Math.floor(msg.createdTimestamp / 1000)}:f>`
							: '';
						const content = rewritten
							? (rewritten.length + tsNote.length <= 2000 ? `${rewritten}${tsNote}` : rewritten.slice(0, 2000))
							: (embeds.length === 0 ? tsNote.trim() : undefined);

						const sent = await tempHook.send({
							username: sanitizeWebhookName(msg.author?.name || 'Архив'),
							...(msg.author?.avatarUrl ? { avatarURL: msg.author.avatarUrl } : {}),
							...(content ? { content } : {}),
							...(embeds.length ? { embeds } : {}),
							...(files.length ? { files } : {}),
							allowedMentions: { parse: [] },
						});
						plan.createdCounts.messages += 1;

						if (msg.pinned && sent?.id) {
							try {
								if (typeof sent.pin === 'function') {
									await sent.pin();
								} else if (typeof targetCh.messages?.pin === 'function') {
									await targetCh.messages.pin(sent.id);
								}
							} catch (err) {
								plan.warnings.push(`Закрепление сообщения в #${targetCh.name}: ${err.message}`);
							}
						}
						await sleep(pace.webhookMsgMs, signal);
					}
				} catch (err) {
					if (err?.name === 'AbortError' || signal?.aborted) throw err;
					plan.warnings.push(`Сообщения #${targetCh.name}: ${err.message}`);
				} finally {
					if (tempHook && typeof tempHook.delete === 'function') {
						await tempHook.delete('Завершение восстановления сообщений').catch(() => {});
					}
				}
			}
		}
	}

	// --- ШАГ 11: Опционально Бан-лист и будущие Scheduled Events ---
	checkAborted(signal);
	progress('Шаг 11/12: События сервера и опциональный бан-лист', 11);

	if (opts.applyBans && (manifest.bans ?? []).length > 0) {
		for (const b of manifest.bans) {
			checkAborted(signal);
			if (!b?.userId) continue;
			plan.toCreate.push({ kind: 'ban', userId: b.userId, username: b.username });
			plan.estimatedRequests += 1;
			plan.estimatedSec += pace.banMs / 1000;
			if (!isDryRun && typeof targetGuild.bans?.create === 'function') {
				try {
					await targetGuild.bans.create(b.userId, { reason: b.reason || 'Восстановление из бэкапа' });
					plan.createdCounts.bans += 1;
					await sleep(pace.banMs, signal);
				} catch (err) {
					plan.warnings.push(`Бан ${b.userId}: ${err.message}`);
				}
			}
		}
	} else if ((manifest.bans ?? []).length > 0) {
		plan.toSkip.push({ kind: 'bans', count: manifest.bans.length, reason: 'applyBans выключен по умолчанию' });
	}

	if (wantSection('events') && (manifest.scheduledEvents ?? []).length > 0) {
		const now = Date.now();
		for (const ev of manifest.scheduledEvents) {
			checkAborted(signal);
			if (!ev.scheduledStartTimestamp || ev.scheduledStartTimestamp <= now + 60_000) {
				plan.toSkip.push({ kind: 'event', name: ev.name, reason: 'событие уже в прошлом' });
				continue;
			}
			const chId = ev.channelId ? (channelIdMap.get(String(ev.channelId)) ?? null) : null;
			plan.toCreate.push({ kind: 'event', name: ev.name });
			plan.estimatedRequests += 1;
			if (!isDryRun && typeof targetGuild.scheduledEvents?.create === 'function') {
				try {
					await targetGuild.scheduledEvents.create({
						name: ev.name,
						description: ev.description ?? undefined,
						scheduledStartTime: ev.scheduledStartTimestamp,
						scheduledEndTime: ev.scheduledEndTimestamp ?? undefined,
						privacyLevel: ev.privacyLevel ?? 2,
						entityType: ev.entityType ?? 2,
						...(chId ? { channel: chId } : {}),
						...(ev.location ? { entityMetadata: { location: ev.location } } : {}),
					});
					plan.createdCounts.events += 1;
				} catch (err) {
					plan.warnings.push(`Событие "${ev.name}": ${err.message}`);
				}
			}
		}
	}

	// --- ШАГ 12: Авто-перемаппинг config.json бота и итоги ---
	checkAborted(signal);
	progress('Шаг 12/12: Перемаппинг config.json и финальный отчёт', 12);

	const baseCfgForRemap = manifest.botConfig || currentConfig;
	if (baseCfgForRemap) {
		plan.remappedBotConfig = remapBotConfig(baseCfgForRemap, {
			targetGuildId: targetGuild.id,
			roleIdMap,
			channelIdMap,
			autoModRuleIdMap,
		});
		if (!isDryRun && opts.applyBotConfig && configStore && plan.remappedBotConfig) {
			try {
				configStore.save(plan.remappedBotConfig);
				plan.appliedBotConfig = true;
				if (typeof targetGuild.autoModerationRules?.fetch === 'function') {
					await syncAutoModRule(targetGuild, configStore).catch(err => {
						plan.warnings.push(`Авто-синхронизация AutoMod после ремапа config: ${err.message}`);
					});
				}
			} catch (err) {
				plan.warnings.push(`Сохранение remappedBotConfig: ${err.message}`);
			}
		}
	}

	plan.estimatedSec = Math.ceil(plan.estimatedSec + plan.estimatedRequests * 0.25);

	return {
		...plan,
		idMap: {
			roles: Object.fromEntries(roleIdMap),
			channels: Object.fromEntries(channelIdMap),
			emojis: Object.fromEntries(emojiIdMap),
		},
	};
}

function buildRestoreFiles(attachments = [], store) {
	if (!store || !Array.isArray(attachments)) return [];
	const files = [];
	for (const att of attachments) {
		if (!att?.blob?.sha256) continue;
		const buf = store.readBlob(att.blob.sha256);
		if (buf) {
			files.push({ attachment: buf, name: att.name || `file.${att.blob.ext || 'bin'}` });
		}
	}
	return files;
}

/**
 * Этап 4 — Точечный возврат удалённой/пересозданной роли её прежним носителям
 * из секции manifest.memberRoles (режимы staff_only или full).
 */
export async function executeRestoreMemberRoles({
	manifest,
	targetGuild,
	roleId,
	targetRoleId = '',
	dryRun = true,
	onProgress = null,
	signal = null,
	pacing = {},
}) {
	if (!manifest || !targetGuild) {
		throw new Error('Требуются манифест и целевой сервер Discord');
	}
	const srcRoleId = String(roleId ?? '').trim();
	if (!srcRoleId) {
		throw new Error('Укажите roleId из снапшота');
	}

	const memberItems = manifest.memberRoles?.items ?? [];
	if (memberItems.length === 0) {
		throw new Error('В этом снапшоте нет данных memberRoles (включите режим staff_only или full перед снятием снапшота)');
	}

	const srcRole = (manifest.roles ?? []).find(r => String(r.id) === srcRoleId) ?? null;
	const liveRoles = toArray(
		typeof targetGuild.roles?.fetch === 'function' ? await targetGuild.roles.fetch() : targetGuild.roles?.cache,
	);

	let targetRole = null;
	const wantedTargetId = String(targetRoleId ?? '').trim();
	if (wantedTargetId) {
		targetRole = liveRoles.find(r => String(r.id) === wantedTargetId) ?? null;
	}
	if (!targetRole) {
		targetRole = liveRoles.find(r => String(r.id) === srcRoleId) ?? null;
	}
	if (!targetRole && srcRole) {
		targetRole = liveRoles.find(r => (
			!r.managed
			&& String(r.id) !== String(targetGuild.id)
			&& String(r.name ?? '').toLowerCase() === String(srcRole.name ?? '').toLowerCase()
			&& Boolean(r.mentionable) === Boolean(srcRole.mentionable)
		)) ?? null;
	}

	const warnings = [];
	if (!targetRole) {
		throw new Error(`Целевая роль не найдена на сервере ${targetGuild.name} (укажите targetRoleId или восстановите роль сначала)`);
	}
	if (targetRole.managed) {
		throw new Error(`Роль @${targetRole.name} управляемая (managed) — бот не может выдавать её вручную`);
	}

	let botMember = targetGuild.members?.me ?? null;
	if (!botMember && typeof targetGuild.members?.fetchMe === 'function') {
		botMember = await targetGuild.members.fetchMe().catch(() => null);
	}
	const botHighestPos = Number(botMember?.roles?.highest?.position ?? 999);
	if (botMember && Number(targetRole.position ?? 0) >= botHighestPos) {
		warnings.push(`Роль @${targetRole.name} (pos=${targetRole.position}) стоит выше или на уровне роли бота (${botHighestPos}) — выдача может быть отклонена Discord`);
	}

	const holders = memberItems.filter(item => Array.isArray(item.roles) && item.roles.map(String).includes(srcRoleId));
	const stepMs = Number(pacing.memberRoleMs ?? 1100);

	if (dryRun) {
		return {
			mode: 'dry_run',
			sourceRoleId: srcRoleId,
			sourceRoleName: srcRole?.name ?? srcRoleId,
			targetRoleId: String(targetRole.id),
			targetRoleName: String(targetRole.name ?? ''),
			eligibleCount: holders.length,
			sampleUsers: holders.slice(0, 15).map(h => ({ userId: h.userId, username: h.username })),
			estimatedRequests: holders.length * 2,
			estimatedSec: Math.ceil((holders.length * stepMs) / 1000),
			warnings,
		};
	}

	let restored = 0;
	let alreadyHad = 0;
	let notFound = 0;
	let failed = 0;

	for (let i = 0; i < holders.length; i++) {
		checkAborted(signal);
		const holder = holders[i];
		onProgress?.({
			stage: `Возврат роли @${targetRole.name}: ${i + 1}/${holders.length}`,
			doneSteps: i,
			totalSteps: Math.max(1, holders.length),
		});

		try {
			let member = targetGuild.members?.cache?.get?.(holder.userId) ?? null;
			if (!member && typeof targetGuild.members?.fetch === 'function') {
				member = await targetGuild.members.fetch(holder.userId).catch(() => null);
			}
			if (!member) {
				notFound += 1;
				continue;
			}
			const hasRole = typeof member.roles?.cache?.has === 'function'
				? member.roles.cache.has(String(targetRole.id))
				: toArray(member.roles?.cache ?? member.roles).some(r => String(typeof r === 'string' ? r : r.id) === String(targetRole.id));
			if (hasRole) {
				alreadyHad += 1;
				continue;
			}
			if (typeof member.roles?.add === 'function') {
				await member.roles.add(String(targetRole.id), `Возврат роли из бэкапа ${manifest.id}`);
				restored += 1;
			}
		} catch (err) {
			failed += 1;
			if (warnings.length < 25) {
				warnings.push(`Участник ${holder.username || holder.userId}: ${err.message}`);
			}
		}
		if (stepMs > 0 && i + 1 < holders.length) {
			await sleep(stepMs, signal);
		}
	}

	onProgress?.({
		stage: `Возврат роли @${targetRole.name} завершён`,
		doneSteps: Math.max(1, holders.length),
		totalSteps: Math.max(1, holders.length),
	});

	return {
		mode: 'live',
		sourceRoleId: srcRoleId,
		sourceRoleName: srcRole?.name ?? srcRoleId,
		targetRoleId: String(targetRole.id),
		targetRoleName: String(targetRole.name ?? ''),
		eligibleCount: holders.length,
		restored,
		alreadyHad,
		notFound,
		failed,
		warnings,
	};
}
