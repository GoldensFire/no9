// Захват полного структурированного снапшота Discord-сервера (Guild, Roles, Channels,
// Overwrites, AutoMod, Onboarding, Welcome Screen, Emojis, Stickers, Soundboard, Bans,
// Webhooks, Scheduled Events, Pins + Info-каналы, Bot Config) с локальным скачиванием
// медиа через restAgent (ByeDPI / ciadpi) в Content-Addressed Storage (blobs/).

import { request as undiciRequest } from 'undici';
import {
	BACKUP_SCHEMA_VERSION,
	computeStructureHash,
	generateBackupId,
	maskWebhookUrls,
	normalizeCaptureOptions,
	sanitizeBotConfig,
	sanitizeEmbed,
} from './schema.js';

const DOWNLOAD_CONCURRENCY = 2;
const DOWNLOAD_TIMEOUT_MS = 15_000;
const DOWNLOAD_RETRIES = 2;
const MAX_CHANNEL_ATTACHMENTS_BYTES = 100 * 1024 * 1024;

function checkAborted(signal) {
	if (signal?.aborted) {
		const err = new Error('Задача отменена пользователем');
		err.name = 'AbortError';
		throw err;
	}
}

function toArray(collection) {
	if (!collection) return [];
	if (Array.isArray(collection)) return collection;
	if (typeof collection.values === 'function') return [...collection.values()];
	return [];
}

function guessExtFromUrlOrMime(url, mime = '') {
	const m = String(mime || '').toLowerCase();
	if (m.includes('image/gif')) return 'gif';
	if (m.includes('image/webp')) return 'webp';
	if (m.includes('image/jpeg')) return 'jpg';
	if (m.includes('image/png')) return 'png';
	if (m.includes('audio/ogg')) return 'ogg';
	if (m.includes('audio/mpeg')) return 'mp3';
	if (m.includes('application/json')) return 'json';
	try {
		const pathname = new URL(url).pathname;
		const match = pathname.match(/\.([a-zA-Z0-9]{2,5})$/);
		if (match) return match[1].toLowerCase();
	} catch { /* ignore */ }
	return 'bin';
}

export async function downloadCdnBuffer(url, { restAgent, maxBytes = 10 * 1024 * 1024, signal } = {}) {
	let lastErr = null;
	for (let attempt = 0; attempt <= DOWNLOAD_RETRIES; attempt++) {
		checkAborted(signal);
		try {
			const res = await undiciRequest(url, {
				method: 'GET',
				dispatcher: restAgent,
				headersTimeout: DOWNLOAD_TIMEOUT_MS,
				bodyTimeout: DOWNLOAD_TIMEOUT_MS,
				signal,
			});
			if (res.statusCode < 200 || res.statusCode >= 300) {
				await res.body.dump().catch(() => {});
				throw new Error(`HTTP ${res.statusCode}`);
			}
			const contentLength = Number(res.headers['content-length'] || 0);
			if (contentLength > maxBytes) {
				await res.body.dump().catch(() => {});
				throw new Error(`Файл превышает лимит (${Math.round(contentLength / 1024 / 1024)} МБ)`);
			}
			const chunks = [];
			let total = 0;
			for await (const chunk of res.body) {
				checkAborted(signal);
				total += chunk.length;
				if (total > maxBytes) {
					throw new Error(`Файл превышает лимит (${Math.round(maxBytes / 1024 / 1024)} МБ)`);
				}
				chunks.push(chunk);
			}
			const mime = String(res.headers['content-type'] || 'application/octet-stream').split(';')[0].trim();
			return {
				buffer: Buffer.concat(chunks),
				mime,
				ext: guessExtFromUrlOrMime(url, mime),
			};
		} catch (err) {
			if (err?.name === 'AbortError' || signal?.aborted) throw err;
			lastErr = err;
			if (attempt < DOWNLOAD_RETRIES) {
				await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
			}
		}
	}
	throw lastErr || new Error('Ошибка скачивания CDN');
}

async function runPool(items, concurrency, fn) {
	const results = new Array(items.length);
	let cursor = 0;
	const workers = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, async () => {
		while (cursor < items.length) {
			const idx = cursor++;
			results[idx] = await fn(items[idx], idx);
		}
	});
	await Promise.all(workers);
	return results;
}

function buildBotRoleIndex(config) {
	const map = new Map();
	for (const r of config?.roles ?? []) {
		if (r?.realRoleId) {
			map.set(String(r.realRoleId), { kind: 'real', pairName: r.name || '' });
		}
		if (r?.proxyRoleId) {
			map.set(String(r.proxyRoleId), { kind: 'proxy', pairName: r.name || '' });
		}
	}
	for (const bid of config?.bypassRoleIds ?? []) {
		if (bid && !map.has(String(bid))) {
			map.set(String(bid), { kind: 'bypass', pairName: null });
		}
	}
	return map;
}

function shouldExcludeChannel(ch, opts, compiledRegex) {
	const id = String(ch?.id ?? '');
	const parentId = ch?.parentId ? String(ch.parentId) : '';
	if (opts.excludeChannelIds.includes(id)) return true;
	if (opts.excludeCategoryIds.includes(id)) return true;
	if (parentId && opts.excludeCategoryIds.includes(parentId)) return true;
	if (compiledRegex && compiledRegex.test(String(ch?.name ?? ''))) return true;
	return false;
}

function serializeOverwrites(channel) {
	const cache = channel?.permissionOverwrites?.cache ?? channel?.permissionOverwrites;
	return toArray(cache)
		.map(o => ({
			id: String(o.id),
			type: Number(o.type ?? 0),
			allow: String(o.allow?.bitfield ?? o.allow ?? '0'),
			deny: String(o.deny?.bitfield ?? o.deny ?? '0'),
		}))
		.sort((a, b) => a.id.localeCompare(b.id) || a.type - b.type);
}

function serializeChannel(ch) {
	const tags = Array.isArray(ch.availableTags)
		? ch.availableTags.map(t => ({
			id: t.id ? String(t.id) : null,
			name: String(t.name ?? ''),
			moderated: Boolean(t.moderated),
			emojiId: t.emoji?.id ? String(t.emoji.id) : (t.emojiId ? String(t.emojiId) : null),
			emojiName: t.emoji?.name ?? t.emojiName ?? null,
		}))
		: [];

	const defaultReactionEmoji = ch.defaultReactionEmoji
		? {
			id: ch.defaultReactionEmoji.id ? String(ch.defaultReactionEmoji.id) : null,
			name: ch.defaultReactionEmoji.name ?? null,
		}
		: null;

	return {
		id: String(ch.id),
		type: Number(ch.type ?? 0),
		name: String(ch.name ?? ''),
		parentId: ch.parentId ? String(ch.parentId) : null,
		position: Number(ch.rawPosition ?? ch.position ?? 0),
		topic: ch.topic ?? null,
		nsfw: Boolean(ch.nsfw),
		rateLimitPerUser: Number(ch.rateLimitPerUser ?? 0),
		defaultAutoArchiveDuration: ch.defaultAutoArchiveDuration ?? null,
		bitrate: ch.bitrate ?? null,
		userLimit: ch.userLimit ?? null,
		rtcRegion: ch.rtcRegion ?? null,
		videoQualityMode: ch.videoQualityMode ?? null,
		defaultThreadRateLimitPerUser: ch.defaultThreadRateLimitPerUser ?? null,
		availableTags: tags,
		defaultReactionEmoji,
		defaultSortOrder: ch.defaultSortOrder ?? null,
		defaultForumLayout: ch.defaultForumLayout ?? null,
		permissionOverwrites: serializeOverwrites(ch),
	};
}

function serializeAutoModRule(rule) {
	const tm = rule.triggerMetadata ?? {};
	return {
		id: String(rule.id),
		name: String(rule.name ?? ''),
		eventType: Number(rule.eventType ?? 1),
		triggerType: Number(rule.triggerType ?? 1),
		triggerMetadata: {
			keywordFilter: [...(tm.keywordFilter ?? [])],
			regexPatterns: [...(tm.regexPatterns ?? [])],
			presets: [...(tm.presets ?? [])],
			allowList: [...(tm.allowList ?? [])],
			mentionTotalLimit: tm.mentionTotalLimit ?? null,
			mentionRaidProtectionEnabled: Boolean(tm.mentionRaidProtectionEnabled),
		},
		actions: (rule.actions ?? []).map(a => ({
			type: Number(a.type),
			metadata: a.metadata ? {
				channelId: a.metadata.channelId ? String(a.metadata.channelId) : undefined,
				durationSeconds: a.metadata.durationSeconds ?? undefined,
				customMessage: a.metadata.customMessage ?? undefined,
			} : undefined,
		})),
		enabled: Boolean(rule.enabled),
		exemptRoles: toArray(rule.exemptRoles).map(r => String(typeof r === 'string' ? r : r.id)),
		exemptChannels: toArray(rule.exemptChannels).map(c => String(typeof c === 'string' ? c : c.id)),
	};
}

function serializeOnboarding(ob) {
	if (!ob) return null;
	return {
		enabled: Boolean(ob.enabled),
		mode: Number(ob.mode ?? 0),
		defaultChannelIds: toArray(ob.defaultChannels).map(c => String(typeof c === 'string' ? c : c.id)),
		prompts: toArray(ob.prompts).map(p => ({
			id: p.id ? String(p.id) : null,
			type: Number(p.type ?? 0),
			title: String(p.title ?? ''),
			singleSelect: Boolean(p.singleSelect),
			required: Boolean(p.required),
			inOnboarding: p.inOnboarding !== false,
			options: toArray(p.options).map(opt => ({
				id: opt.id ? String(opt.id) : null,
				title: String(opt.title ?? ''),
				description: opt.description ?? null,
				emoji: opt.emoji
					? {
						id: opt.emoji.id ? String(opt.emoji.id) : null,
						name: opt.emoji.name ?? null,
						animated: Boolean(opt.emoji.animated),
					}
					: null,
				channelIds: toArray(opt.channels).map(c => String(typeof c === 'string' ? c : c.id)),
				roleIds: toArray(opt.roles).map(r => String(typeof r === 'string' ? r : r.id)),
			})),
		})),
	};
}

function serializeWelcomeScreen(ws) {
	if (!ws) return null;
	return {
		enabled: Boolean(ws.enabled),
		description: ws.description ?? null,
		welcomeChannels: toArray(ws.welcomeChannels).map(wc => ({
			channelId: String(wc.channelId ?? wc.channel?.id ?? ''),
			description: String(wc.description ?? ''),
			emojiId: wc.emoji?.id ? String(wc.emoji.id) : (wc.emojiId ? String(wc.emojiId) : null),
			emojiName: wc.emoji?.name ?? wc.emojiName ?? null,
		})).filter(wc => wc.channelId),
	};
}

async function fetchChannelMessagesPaged(channel, maxCount, signal) {
	if (typeof channel?.messages?.fetch !== 'function') return [];
	const all = [];
	let before = undefined;
	while (all.length < maxCount) {
		checkAborted(signal);
		const batchLimit = Math.min(100, maxCount - all.length);
		const batch = await channel.messages.fetch({ limit: batchLimit, ...(before ? { before } : {}) });
		const arr = toArray(batch);
		if (arr.length === 0) break;
		all.push(...arr);
		if (arr.length < batchLimit) break;
		before = arr[arr.length - 1].id;
	}
	return all.sort((a, b) => Number(a.createdTimestamp ?? 0) - Number(b.createdTimestamp ?? 0));
}

async function serializeMessage(msg, { downloadBlob, channelByteCounter, maxAttachmentBytes, warnings }) {
	const attachments = [];
	for (const att of toArray(msg.attachments)) {
		const size = Number(att.size ?? 0);
		let blob = null;
		if (att.url && size <= maxAttachmentBytes && (channelByteCounter.bytes + size) <= MAX_CHANNEL_ATTACHMENTS_BYTES) {
			try {
				blob = await downloadBlob(att.url, maxAttachmentBytes);
				if (blob) channelByteCounter.bytes += blob.bytes;
			} catch (err) {
				warnings.push(`Вложение ${att.name || att.id}: ${err.message}`);
			}
		} else if (size > maxAttachmentBytes) {
			warnings.push(`Пропущено крупное вложение ${att.name || att.id} (${Math.round(size / 1024 / 1024)} МБ)`);
		}
		attachments.push({
			name: String(att.name || 'file'),
			bytes: size,
			contentType: att.contentType || null,
			blob,
		});
	}

	const embeds = (msg.embeds ?? [])
		.map(e => sanitizeEmbed(typeof e?.toJSON === 'function' ? e.toJSON() : e))
		.filter(Boolean);

	const components = (msg.components ?? [])
		.map(c => (typeof c?.toJSON === 'function' ? c.toJSON() : c))
		.filter(Boolean);

	return {
		id: String(msg.id),
		createdTimestamp: Number(msg.createdTimestamp ?? Date.now()),
		pinned: Boolean(msg.pinned),
		author: {
			id: String(msg.author?.id ?? ''),
			name: String(msg.member?.displayName || msg.author?.globalName || msg.author?.username || 'Пользователь'),
			bot: Boolean(msg.author?.bot),
			avatarUrl: typeof msg.author?.displayAvatarURL === 'function'
				? msg.author.displayAvatarURL({ extension: 'png', size: 128 })
				: (msg.author?.avatarUrl || null),
			avatarBlob: null,
		},
		content: maskWebhookUrls(String(msg.content ?? '')),
		embeds,
		components,
		flags: Number(msg.flags?.bitfield ?? msg.flags ?? 0),
		attachments,
	};
}

/**
 * Снимает полный снапшот Discord-сервера и складывает бинарные ассеты в store (если передан).
 */
export async function captureGuildSnapshot({
	guild,
	config = {},
	store = null,
	restAgent = undefined,
	options = {},
	kind = 'manual',
	label = '',
	onProgress = null,
	signal = null,
	downloadFn = null,
}) {
	if (!guild) {
		throw new Error('Сервер Discord не найден или бот не подключён');
	}

	const opts = normalizeCaptureOptions(options, config.backup ?? {});
	const warnings = [];
	const totalSteps = 10;
	const progress = (stage, doneSteps) => {
		try { onProgress?.({ stage, doneSteps, totalSteps }); } catch { /* ignore */ }
	};

	let compiledExcludeRe = null;
	if (opts.excludeChannelRegex) {
		try {
			compiledExcludeRe = new RegExp(opts.excludeChannelRegex, 'i');
		} catch {
			warnings.push(`Некорректный regex excludeChannelRegex: ${opts.excludeChannelRegex}`);
		}
	}

	const doDownload = downloadFn ?? (async (url, maxBytes) => (
		downloadCdnBuffer(url, { restAgent, maxBytes, signal })
	));

	async function downloadAndStoreBlob(url, maxBytes = opts.maxAttachmentBytes) {
		if (!url || !opts.includeAssets || !store) return null;
		const { buffer, mime, ext } = await doDownload(url, maxBytes);
		const saved = store.writeBlob(buffer);
		return { sha256: saved.sha256, ext, mime, bytes: saved.bytes };
	}

	checkAborted(signal);
	progress('Сбор базовых настроек гильдии и графики', 1);

	const guildAssets = { icon: null, banner: null, splash: null, discoverySplash: null };
	if (opts.includeAssets && store) {
		const assetSpecs = [
			['icon', typeof guild.iconURL === 'function' ? guild.iconURL({ size: 1024 }) : null],
			['banner', typeof guild.bannerURL === 'function' ? guild.bannerURL({ size: 1024 }) : null],
			['splash', typeof guild.splashURL === 'function' ? guild.splashURL({ size: 1024 }) : null],
			['discoverySplash', typeof guild.discoverySplashURL === 'function' ? guild.discoverySplashURL({ size: 1024 }) : null],
		].filter(([, url]) => Boolean(url));

		await runPool(assetSpecs, DOWNLOAD_CONCURRENCY, async ([key, url]) => {
			try {
				guildAssets[key] = await downloadAndStoreBlob(url, 10 * 1024 * 1024);
			} catch (err) {
				warnings.push(`Графика гильдии (${key}): ${err.message}`);
			}
		});
	}

	const guildData = {
		id: String(guild.id),
		name: String(guild.name ?? ''),
		description: guild.description ?? null,
		preferredLocale: String(guild.preferredLocale ?? 'en-US'),
		features: [...(guild.features ?? [])].map(String),
		premiumTier: Number(guild.premiumTier ?? 0),
		verificationLevel: Number(guild.verificationLevel ?? 0),
		defaultMessageNotifications: Number(guild.defaultMessageNotifications ?? 0),
		explicitContentFilter: Number(guild.explicitContentFilter ?? 0),
		afkTimeout: Number(guild.afkTimeout ?? 300),
		afkChannelId: guild.afkChannelId ? String(guild.afkChannelId) : null,
		systemChannelId: guild.systemChannelId ? String(guild.systemChannelId) : null,
		systemChannelFlags: Number(guild.systemChannelFlags?.bitfield ?? guild.systemChannelFlags ?? 0),
		rulesChannelId: guild.rulesChannelId ? String(guild.rulesChannelId) : null,
		publicUpdatesChannelId: guild.publicUpdatesChannelId ? String(guild.publicUpdatesChannelId) : null,
		safetyAlertsChannelId: guild.safetyAlertsChannelId ? String(guild.safetyAlertsChannelId) : null,
		premiumProgressBarEnabled: Boolean(guild.premiumProgressBarEnabled),
		vanityURLCode: guild.vanityURLCode ?? null,
		assets: guildAssets,
	};

	// 2. Роли (с тегированием 14 пар real/proxy из config.json)
	checkAborted(signal);
	progress('Сбор ролей и иерархии', 2);

	const rawRoles = toArray(
		typeof guild.roles?.fetch === 'function' ? await guild.roles.fetch() : guild.roles?.cache,
	);
	const botRoleIdx = buildBotRoleIndex(config);
	const roles = [];
	const roleIconJobs = [];

	for (const r of rawRoles) {
		const isEveryone = String(r.id) === String(guild.id);
		const tag = botRoleIdx.get(String(r.id));
		const item = {
			id: String(r.id),
			name: String(r.name ?? ''),
			isEveryone,
			color: Number(r.color ?? 0),
			hoist: Boolean(r.hoist),
			mentionable: Boolean(r.mentionable),
			permissions: String(r.permissions?.bitfield ?? r.permissions ?? '0'),
			position: Number(r.rawPosition ?? r.position ?? 0),
			managed: Boolean(r.managed),
			unicodeEmoji: r.unicodeEmoji ?? null,
			iconBlob: null,
			botRoleKind: tag?.kind ?? null,
			botRolePairName: tag?.pairName ?? null,
		};
		roles.push(item);
		const iconUrl = typeof r.iconURL === 'function' ? r.iconURL({ size: 256 }) : null;
		if (iconUrl && opts.includeAssets && store) {
			roleIconJobs.push({ item, url: iconUrl });
		}
	}

	if (roleIconJobs.length > 0) {
		await runPool(roleIconJobs, DOWNLOAD_CONCURRENCY, async job => {
			try {
				job.item.iconBlob = await downloadAndStoreBlob(job.url, 2 * 1024 * 1024);
			} catch (err) {
				warnings.push(`Иконка роли ${job.item.name}: ${err.message}`);
			}
		});
	}
	roles.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));

	// 3. Каналы и права (с фильтрацией TempVoice)
	checkAborted(signal);
	progress('Сбор категорий, каналов и прав', 3);

	const rawChannels = toArray(
		typeof guild.channels?.fetch === 'function' ? await guild.channels.fetch() : guild.channels?.cache,
	).filter(Boolean);

	const liveChannelsById = new Map();
	const channels = [];
	let excludedChannelsCount = 0;

	for (const ch of rawChannels) {
		// Ветки не входят в список каналов гильдии (если вдруг попали)
		if (ch.isThread?.() || [10, 11, 12].includes(Number(ch.type))) continue;
		if (shouldExcludeChannel(ch, opts, compiledExcludeRe)) {
			excludedChannelsCount += 1;
			continue;
		}
		liveChannelsById.set(String(ch.id), ch);
		channels.push(serializeChannel(ch));
	}
	channels.sort((a, b) => (a.type === 4 ? 0 : 1) - (b.type === 4 ? 0 : 1) || a.position - b.position || a.id.localeCompare(b.id));

	// 4. AutoMod
	checkAborted(signal);
	progress('Сбор правил AutoMod', 4);
	let autoModRules = [];
	try {
		if (typeof guild.autoModerationRules?.fetch === 'function') {
			const rawRules = await guild.autoModerationRules.fetch();
			autoModRules = toArray(rawRules).map(serializeAutoModRule);
		}
	} catch (err) {
		warnings.push(`AutoMod недоступен: ${err.message}`);
	}

	// 5. Onboarding и Welcome Screen
	checkAborted(signal);
	progress('Сбор Onboarding и Welcome Screen', 5);
	let onboarding = null;
	try {
		if (typeof guild.fetchOnboarding === 'function') {
			const ob = await guild.fetchOnboarding();
			onboarding = serializeOnboarding(ob);
		}
	} catch (err) {
		// На non-Community серверах это штатно
		if (!String(err?.message || '').includes('50035')) {
			warnings.push(`Onboarding пропущен: ${err.message}`);
		}
	}

	let welcomeScreen = null;
	try {
		if (typeof guild.fetchWelcomeScreen === 'function') {
			const ws = await guild.fetchWelcomeScreen();
			welcomeScreen = serializeWelcomeScreen(ws);
		}
	} catch {
		// Welcome Screen часто не настроен — не шумим в warnings
	}

	// 6. Эмодзи, стикеры, Soundboard
	checkAborted(signal);
	progress('Сбор эмодзи, стикеров и Soundboard', 6);

	const emojis = [];
	try {
		const rawEmojis = toArray(
			typeof guild.emojis?.fetch === 'function' ? await guild.emojis.fetch() : guild.emojis?.cache,
		);
		await runPool(rawEmojis, DOWNLOAD_CONCURRENCY, async e => {
			let blob = null;
			const url = typeof e.imageURL === 'function'
				? e.imageURL({ extension: e.animated ? 'gif' : 'png', size: 256 })
				: (e.url || null);
			if (url && opts.includeAssets && store) {
				try {
					blob = await downloadAndStoreBlob(url, 2 * 1024 * 1024);
				} catch (err) {
					warnings.push(`Эмодзи :${e.name}: ${err.message}`);
				}
			}
			emojis.push({
				id: String(e.id),
				name: String(e.name ?? ''),
				animated: Boolean(e.animated),
				roles: toArray(e.roles?.cache ?? e.roles).map(r => String(typeof r === 'string' ? r : r.id)),
				blob,
			});
		});
	} catch (err) {
		warnings.push(`Эмодзи недоступны: ${err.message}`);
	}

	const stickers = [];
	try {
		const rawStickers = toArray(
			typeof guild.stickers?.fetch === 'function' ? await guild.stickers.fetch() : guild.stickers?.cache,
		);
		await runPool(rawStickers, DOWNLOAD_CONCURRENCY, async s => {
			let blob = null;
			const url = s.url || null;
			if (url && opts.includeAssets && store) {
				try {
					blob = await downloadAndStoreBlob(url, 2 * 1024 * 1024);
				} catch (err) {
					warnings.push(`Стикер ${s.name}: ${err.message}`);
				}
			}
			stickers.push({
				id: String(s.id),
				name: String(s.name ?? ''),
				tags: String(s.tags ?? ''),
				description: s.description ?? '',
				formatType: Number(s.format ?? s.formatType ?? 1),
				blob,
			});
		});
	} catch (err) {
		warnings.push(`Стикеры недоступны: ${err.message}`);
	}

	const soundboardSounds = [];
	try {
		if (typeof guild.soundboardSounds?.fetch === 'function') {
			const rawSounds = await guild.soundboardSounds.fetch();
			await runPool(toArray(rawSounds), DOWNLOAD_CONCURRENCY, async s => {
				let blob = null;
				const sid = String(s.soundId ?? s.id ?? '');
				const url = s.url || (sid ? `https://cdn.discordapp.com/soundboard-sounds/${sid}` : null);
				if (url && opts.includeAssets && store) {
					try {
						blob = await downloadAndStoreBlob(url, 2 * 1024 * 1024);
					} catch (err) {
						warnings.push(`Soundboard ${s.name}: ${err.message}`);
					}
				}
				soundboardSounds.push({
					id: sid,
					name: String(s.name ?? ''),
					volume: Number(s.volume ?? 1),
					emojiId: s.emojiId ? String(s.emojiId) : (s.emoji?.id ? String(s.emoji.id) : null),
					emojiName: s.emojiName ?? s.emoji?.name ?? null,
					blob,
				});
			});
		}
	} catch (err) {
		warnings.push(`Soundboard недоступен: ${err.message}`);
	}

	// 7. Бан-лист (пагинация по 1000)
	checkAborted(signal);
	progress('Сбор бан-листа', 7);
	const bans = [];
	if (opts.includeBans && typeof guild.bans?.fetch === 'function') {
		try {
			let after = undefined;
			for (let page = 0; page < 50; page++) {
				checkAborted(signal);
				const batch = await guild.bans.fetch({ limit: 1000, ...(after ? { after } : {}) });
				const arr = toArray(batch);
				if (arr.length === 0) break;
				for (const b of arr) {
					bans.push({
						userId: String(b.user?.id ?? b.userId ?? ''),
						username: String(b.user?.username ?? ''),
						reason: b.reason ?? null,
					});
				}
				if (arr.length < 1000) break;
				after = arr[arr.length - 1].user?.id;
				if (!after) break;
			}
		} catch (err) {
			warnings.push(`Бан-лист недоступен: ${err.message}`);
		}
	}

	// 8. Вебхуки (только метаданные, без токенов) и запланированные события
	checkAborted(signal);
	progress('Сбор метаданных вебхуков и событий', 8);
	const webhooks = [];
	try {
		if (typeof guild.fetchWebhooks === 'function') {
			const rawHooks = await guild.fetchWebhooks();
			for (const h of toArray(rawHooks)) {
				webhooks.push({
					id: String(h.id),
					channelId: h.channelId ? String(h.channelId) : null,
					name: String(h.name ?? ''),
					type: Number(h.type ?? 1),
					applicationId: h.applicationId ? String(h.applicationId) : null,
				});
			}
		}
	} catch (err) {
		warnings.push(`Вебхуки недоступны: ${err.message}`);
	}

	const scheduledEvents = [];
	try {
		if (typeof guild.scheduledEvents?.fetch === 'function') {
			const rawEvents = await guild.scheduledEvents.fetch();
			for (const ev of toArray(rawEvents)) {
				scheduledEvents.push({
					id: String(ev.id),
					name: String(ev.name ?? ''),
					description: ev.description ?? null,
					channelId: ev.channelId ? String(ev.channelId) : null,
					entityType: Number(ev.entityType ?? 2),
					privacyLevel: Number(ev.privacyLevel ?? 2),
					scheduledStartTimestamp: ev.scheduledStartTimestamp ? Number(ev.scheduledStartTimestamp) : null,
					scheduledEndTimestamp: ev.scheduledEndTimestamp ? Number(ev.scheduledEndTimestamp) : null,
					location: ev.entityMetadata?.location ?? null,
				});
			}
		}
	} catch (err) {
		warnings.push(`События сервера недоступны: ${err.message}`);
	}

	// 9. Закрепы и инфо-каналы (строго по белому списку infoChannelIds + pins)
	checkAborted(signal);
	progress('Сбор закрепов и инфо-каналов', 9);
	const messages = {};
	const infoSet = new Set(opts.includeInfoMessages ? opts.infoChannelIds : []);

	if (opts.includePins || infoSet.size > 0) {
		for (const chMeta of channels) {
			checkAborted(signal);
			const ch = liveChannelsById.get(chMeta.id);
			if (!ch) continue;
			const isInfo = infoSet.has(chMeta.id);
			const isTextLike = [0, 5].includes(chMeta.type);
			const isForum = chMeta.type === 15 || chMeta.type === 16;

			if (!isInfo && (!opts.includePins || !isTextLike)) continue;

			const channelByteCounter = { bytes: 0 };
			const serOpts = {
				downloadBlob: downloadAndStoreBlob,
				channelByteCounter,
				maxAttachmentBytes: opts.maxAttachmentBytes,
				warnings,
			};

			if (isForum && isInfo) {
				const threads = [];
				try {
					const rawThreads = [];
					if (typeof ch.threads?.fetchActive === 'function') {
						const act = await ch.threads.fetchActive();
						rawThreads.push(...toArray(act?.threads ?? act));
					}
					if (typeof ch.threads?.fetchArchived === 'function') {
						const arch = await ch.threads.fetchArchived({ limit: 50 }).catch(() => null);
						if (arch) rawThreads.push(...toArray(arch.threads ?? arch));
					}
					const seenTh = new Set();
					for (const th of rawThreads) {
						if (!th?.id || seenTh.has(String(th.id))) continue;
						seenTh.add(String(th.id));
						const thMsgs = await fetchChannelMessagesPaged(th, 50, signal).catch(() => []);
						const serialized = [];
						for (const m of thMsgs) {
							serialized.push(await serializeMessage(m, serOpts));
						}
						threads.push({
							id: String(th.id),
							name: String(th.name ?? ''),
							appliedTags: [...(th.appliedTags ?? [])].map(String),
							archived: Boolean(th.archived),
							locked: Boolean(th.locked),
							items: serialized,
						});
					}
				} catch (err) {
					warnings.push(`Ветки форума #${chMeta.name}: ${err.message}`);
				}
				if (threads.length > 0) {
					messages[chMeta.id] = { scope: 'forum_threads', items: [], threads };
				}
				continue;
			}

			if (!isTextLike) continue;

			try {
				let rawList = [];
				if (isInfo) {
					rawList = await fetchChannelMessagesPaged(ch, opts.maxInfoChannelMessages, signal);
				} else if (opts.includePins && typeof ch.messages?.fetchPinned === 'function') {
					const pinned = await ch.messages.fetchPinned();
					rawList = toArray(pinned).sort((a, b) => Number(a.createdTimestamp ?? 0) - Number(b.createdTimestamp ?? 0));
				}

				if (rawList.length > 0) {
					const items = [];
					for (const m of rawList) {
						items.push(await serializeMessage(m, serOpts));
					}
					messages[chMeta.id] = {
						scope: isInfo ? 'info_full' : 'pins_only',
						items,
						threads: [],
					};
				}
			} catch (err) {
				warnings.push(`Сообщения #${chMeta.name}: ${err.message}`);
			}
		}
	}

	// 9.5. Опциональный снимок ролей участников (Этап 4: staff_only без GUILD_MEMBERS или full)
	const memberRoles = { mode: opts.includeMemberRoles || 'none', items: [] };
	if (opts.includeMemberRoles === 'staff_only') {
		checkAborted(signal);
		const staffIds = [...new Set([
			guild.ownerId ? String(guild.ownerId) : '',
			...(config.backup?.ownerUserIds ?? []).map(String),
			...(config.vipGuard?.protectedUserIds ?? []).map(String),
			...(config.backup?.guard?.trustedUserIds ?? []).map(String),
			...(opts.memberRolesWhitelistIds ?? []).map(String),
		].filter(Boolean))];

		for (const uid of staffIds) {
			checkAborted(signal);
			try {
				let m = guild.members?.cache?.get?.(uid) ?? null;
				if (!m && typeof guild.members?.fetch === 'function') {
					m = await guild.members.fetch(uid).catch(() => null);
				}
				if (!m) continue;
				const roleIds = toArray(m.roles?.cache ?? m.roles)
					.map(r => String(typeof r === 'string' ? r : r.id))
					.filter(rid => rid && rid !== String(guild.id));
				memberRoles.items.push({
					userId: String(m.id ?? m.user?.id ?? uid),
					username: String(m.user?.username ?? ''),
					nick: m.nickname ?? null,
					roles: roleIds,
				});
			} catch (err) {
				warnings.push(`Роли участника ${uid}: ${err.message}`);
			}
		}
	} else if (opts.includeMemberRoles === 'full') {
		checkAborted(signal);
		try {
			const pushMember = m => {
				if (!m) return;
				const uid = String(m.id ?? m.user?.id ?? '');
				if (!uid) return;
				const roleIds = toArray(m.roles?.cache ?? m.roles)
					.map(r => String(typeof r === 'string' ? r : r.id))
					.filter(rid => rid && rid !== String(guild.id));
				if (roleIds.length === 0 && !m.nickname) return;
				memberRoles.items.push({
					userId: uid,
					username: String(m.user?.username ?? ''),
					nick: m.nickname ?? null,
					roles: roleIds,
				});
			};

			if (typeof guild.members?.list === 'function') {
				let after = undefined;
				for (let page = 0; page < 50; page++) {
					checkAborted(signal);
					const batch = await guild.members.list({ limit: 1000, ...(after ? { after } : {}) });
					const arr = toArray(batch);
					if (arr.length === 0) break;
					for (const m of arr) pushMember(m);
					if (arr.length < 1000) break;
					const lastId = String(arr[arr.length - 1]?.id ?? arr[arr.length - 1]?.user?.id ?? '');
					if (!lastId || lastId === after) break;
					after = lastId;
				}
			} else if (typeof guild.members?.fetch === 'function') {
				const all = await guild.members.fetch();
				for (const m of toArray(all)) pushMember(m);
			}
		} catch (err) {
			warnings.push(`Полный сбор member_roles недоступен (требуется GUILD_MEMBERS intent): ${err.message}`);
		}
	}

	// 10. Финализация манифеста и structureHash
	checkAborted(signal);
	progress('Подсчёт хэша структуры и сохранение', 10);

	const createdAt = Date.now();
	const manifest = {
		schemaVersion: BACKUP_SCHEMA_VERSION,
		id: generateBackupId(createdAt),
		createdAt,
		kind,
		label: String(label ?? '').trim().slice(0, 120),
		structureHash: '',
		captureOptions: {
			includeAssets: opts.includeAssets,
			includeBans: opts.includeBans,
			includePins: opts.includePins,
			includeInfoMessages: opts.includeInfoMessages,
			includeMemberRoles: opts.includeMemberRoles,
			infoChannelIds: opts.infoChannelIds,
			excludeCategoryIds: opts.excludeCategoryIds,
			excludeChannelIds: opts.excludeChannelIds,
			excludeChannelRegex: opts.excludeChannelRegex,
		},
		guild: guildData,
		roles,
		channels,
		autoModRules,
		onboarding,
		welcomeScreen,
		emojis,
		stickers,
		soundboardSounds,
		bans,
		webhooks,
		scheduledEvents,
		messages,
		memberRoles,
		botConfig: sanitizeBotConfig(config),
	};

	manifest.structureHash = computeStructureHash(manifest);

	return {
		manifest,
		warnings,
		excludedChannelsCount,
	};
}
