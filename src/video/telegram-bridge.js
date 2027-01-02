// Мост ссылок Telegram (https://t.me/s/<slug>):
//   82,5% подтверждённых SIGame-стримеров Twitch ведут Telegram-каналы и публикуют
//   там ссылки на архивы стримов (включая unlisted-ролики YouTube, записи VK Видео,
//   VK Видео Live и Rutube).
//
// Как работает (без MTProto, без аккаунта, без сторонних зависимостей):
//   1. Собирает slug'и Telegram-каналов из профилей Twitch-стримеров через общий
//      collectTwitchExternalRefs и хранит их в ext_channels (platform = 'telegram');
//   2. Раз в неделю читает публичное веб-превью https://t.me/s/<slug> (~20 последних
//      постов), извлекает ссылки на видео и каналы YouTube / VK Видео / VK Видео Live / Rutube;
//   3. Каналы кладёт в youtube_channels / ext_channels, а прямые видео (особенно
//      unlisted YouTube!) — в очереди tg_queue_<platform> в twitch_kv, откуда их
//      подхватывают соответствующие сканеры.

import { parseRutubeChannelUrl, parseRutubeVideoRef, resolveRutubeChannel } from '../rutube/api.js';
import { SIGAME_TITLE_RE } from '../twitch/plan.js';
import { knownVods, parseTwitchChannelLogin, upsertSeenChannels } from '../twitch/store.js';
import { channelRecords, parseVkliveBlogUrl, parseVkliveRecordRef } from '../vklive/api.js';
import { parseVkChannelUrl, parseVkVideoRef, resolveVkChannel } from '../vkvideo/api.js';
import { cleanVideoId, parseYoutubeChannelRef, resolveChannels } from '../youtube/api.js';
import { ensureYoutubeSchema, knownYoutubeChannels, knownYoutubeVideos, upsertYoutubeChannels } from '../youtube/store.js';
import { collectTwitchExternalRefs, parseTelegramChannelUrl } from './bridge.js';
import {
	enqueueTelegramVideos, ensureExtSchema, getKvTime,
	knownExtChannels, knownExtVideos, markExtChannelsChecked,
	upsertExtChannels,
} from './store.js';
import { syncAllTwitchBridges } from './twitch-social-bridge.js';

export { parseTelegramChannelUrl };

const TG_PLATFORM = 'telegram';
const WEEK_MS = 7 * 864e5;
const FETCH_TIMEOUT_MS = 20_000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const sleep = ms => new Promise(res => setTimeout(res, ms));

const TG_SIGAME_HINT_RE = new RegExp(
	`${SIGAME_TITLE_RE.source}|свояк|своячок|сигейм|си\\s*гейм|sigame`,
	'i',
);

/** Мост Twitch → Telegram: собрать публичные Telegram-каналы SIGame-стримеров. */
export async function bridgeTwitchToTelegram(twitchLogins, knownSlugs, knownLogins, { checkedCache = null, force = false } = {}) {
	const res = await collectTwitchExternalRefs(twitchLogins, knownLogins, {
		checkedCache,
		force,
		hostPattern: '(?:www\\.)?(?:t|telegram)\\.(?:me|dog)\\/',
		parseUrl: parseTelegramChannelUrl,
	});

	const channels = [];
	const seenLower = new Set([...knownSlugs].map(s => String(s).toLowerCase()));
	for (const ref of res.refs) {
		const lower = ref.slug.toLowerCase();
		if (seenLower.has(lower)) continue;
		seenLower.add(lower);
		channels.push({
			channelId: ref.slug,
			title: ref.slug,
			twitchLogin: ref.twitchLogin,
			source: 'twitch',
		});
	}

	return {
		channels,
		checked: res.checked,
		skippedCached: res.skippedCached,
		integrityBlocked: res.integrityBlocked,
		checkedCache: res.checkedCache,
	};
}

function decodeHtmlEntities(s) {
	return String(s || '')
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
		.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

/** Разобрать HTML страницы https://t.me/s/<slug> в список последних постов и ссылок. */
export function parseTelegramPreviewHtml(html, slug = '') {
	if (!html || !html.includes('tgme_widget_message')) return [];
	const blocks = String(html).split('<div class="tgme_widget_message_wrap').slice(1);
	const posts = [];

	for (const block of blocks) {
		const postId = /data-post="([^"]+)"/i.exec(block)?.[1] || '';
		const dt = /<time[^>]+datetime="([^"]+)"/i.exec(block)?.[1] || '';
		const postedAt = dt ? (Date.parse(dt) || 0) : 0;

		const textMatch = /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block);
		const rawText = textMatch ? textMatch[1] : '';
		const text = decodeHtmlEntities(
			rawText.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' '),
		).replace(/\s+/g, ' ').trim();

		const urls = new Set();
		for (const m of block.matchAll(/\bhref="(https?:\/\/[^"]+)"/gi)) {
			const u = decodeHtmlEntities(m[1]).trim();
			if (!/^https?:\/\/(?:www\.)?(?:t|telegram)\.(?:me|dog)\//i.test(u)) {
				urls.add(u);
			}
		}
		for (const m of text.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)) {
			const u = m[0].replace(/[.,;:!?]+$/, '');
			if (!/^https?:\/\/(?:www\.)?(?:t|telegram)\.(?:me|dog)\//i.test(u)) {
				urls.add(u);
			}
		}

		if (urls.size > 0) {
			posts.push({
				slug,
				postId,
				postedAt,
				text,
				sigameHint: TG_SIGAME_HINT_RE.test(text),
				urls: [...urls],
			});
		}
	}
	return posts;
}

/** Извлечь минимальный числовой ID поста со страницы t.me/s/<slug> для пагинации ?before=. */
function minPostNumFromHtml(html) {
	let min = Infinity;
	for (const m of String(html || '').matchAll(/data-post="[^"/]+\/(\d+)"/gi)) {
		const n = Number(m[1]);
		if (Number.isFinite(n) && n > 0 && n < min) min = n;
	}
	return Number.isFinite(min) ? min : null;
}

/** Прочитать одну страницу публичной ленты https://t.me/s/<slug>[?before=N] с ретраями. */
export async function fetchTelegramPosts(slug, { before = null } = {}) {
	const base = `https://t.me/s/${encodeURIComponent(slug)}`;
	const target = before ? `${base}?before=${encodeURIComponent(before)}` : base;
	const relayUrl = (process.env.OUTBOUND_RELAY_URL || process.env.OUTBOUND_PROXY_URL || '').trim().replace(/\/+$/, '');
	const relaySecret = (process.env.OUTBOUND_RELAY_SECRET || process.env.OUTBOUND_PROXY_SECRET || '').trim();
	const useRelay = Boolean(relayUrl && relaySecret);
	const url = useRelay ? `${relayUrl}/?url=${encodeURIComponent(target)}` : target;
	const headers = { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' };
	if (useRelay) headers['X-Relay-Secret'] = relaySecret;

	let lastErr = null;
	for (let attempt = 1; attempt <= 3; attempt++) {
		try {
			const r = await fetch(url, {
				headers,
				redirect: useRelay ? 'manual' : 'follow',
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			});
			if (r.status === 404 || r.status === 410 || (r.status >= 300 && r.status < 400)) {
				return { ok: false, status: r.status, posts: [], minPostNum: null };
			}
			if (r.status === 429 || r.status >= 500) {
				lastErr = new Error(`Telegram HTTP ${r.status}`);
				if (attempt < 3) {
					await sleep(1500 * attempt);
					continue;
				}
				throw lastErr;
			}
			if (!r.ok) throw new Error(`Telegram HTTP ${r.status}`);
			const html = await r.text();
			return {
				ok: true,
				status: r.status,
				posts: parseTelegramPreviewHtml(html, slug),
				minPostNum: minPostNumFromHtml(html),
			};
		} catch (err) {
			lastErr = err;
			if (attempt < 3) {
				await sleep(1500 * attempt);
				continue;
			}
			throw lastErr;
		}
	}
	throw lastErr || new Error('Telegram fetch failed');
}

/** Прочитать до maxPages страниц ленты t.me/s/<slug> вглубь по ?before=. */
async function fetchTelegramChannelHistory(slug, { maxPages = 1 } = {}) {
	const pages = Math.max(1, Math.min(4, Number(maxPages) || 1));
	const all = [];
	let before = null;
	let anyOk = false;

	for (let p = 0; p < pages; p++) {
		const res = await fetchTelegramPosts(slug, { before });
		if (!res.ok) break;
		anyOk = true;
		if (res.posts.length) all.push(...res.posts);
		if (!res.minPostNum || res.minPostNum <= 1 || res.minPostNum === before) break;
		before = res.minPostNum;
		if (p + 1 < pages) await sleep(250);
	}
	return { ok: anyOk, posts: all };
}

function parseYoutubePlaylistId(rawUrl) {
	let u;
	try {
		u = new URL(rawUrl);
	} catch {
		return null;
	}
	const host = u.hostname.toLowerCase().replace(/^(?:www\.|m\.)/, '');
	if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') return null;
	const list = String(u.searchParams.get('list') || '').trim();
	if (!/^(?:PL|UU|FL)[A-Za-z0-9_-]{10,}$/.test(list)) return null;
	return list;
}

function parseTwitchVodId(rawUrl) {
	let u;
	try {
		u = new URL(rawUrl);
	} catch {
		return null;
	}
	const host = u.hostname.toLowerCase().replace(/^(?:www\.|m\.)/, '');
	if (host !== 'twitch.tv') return null;
	const m = /^\/videos\/(\d{6,})(?:[/?#]|$)/.exec(u.pathname);
	return m ? m[1] : null;
}

function parseYoutubeVideoUrl(rawUrl) {
	let u;
	try {
		u = new URL(rawUrl);
	} catch {
		return null;
	}
	const host = u.hostname.toLowerCase().replace(/^(?:www\.|m\.)/, '');
	if (host === 'youtu.be') {
		return cleanVideoId(u.pathname.split('/').filter(Boolean)[0] || '');
	}
	if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
		if (u.pathname === '/watch') return cleanVideoId(u.searchParams.get('v') || '');
		const m = /^\/(?:live|embed)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/.exec(u.pathname);
		if (m) return m[1];
	}
	return null;
}

/** Классифицировать ссылки из постов Telegram по площадкам (видео + плейлисты + каналы). */
export function extractPlatformLinksFromPosts(posts) {
	const videos = {
		youtube: new Map(),
		vkvideo: new Map(),
		vklive: new Map(),
		rutube: new Map(),
		twitch: new Map(),
	};
	const playlists = {
		youtube: new Map(),
	};
	const channels = {
		youtube: new Map(),
		vkvideo: new Map(),
		vklive: new Map(),
		rutube: new Map(),
		twitch: new Set(),
	};

	const putVideo = (platform, id, post) => {
		const prev = videos[platform].get(id);
		if (!prev) {
			videos[platform].set(id, {
				id,
				sigameHint: Boolean(post.sigameHint),
				slug: post.slug,
				postedAt: post.postedAt || 0,
				source: `telegram:${post.slug}`,
			});
		} else if (post.sigameHint && !prev.sigameHint) {
			prev.sigameHint = true;
		}
	};

	const putPlaylist = (id, post) => {
		const prev = playlists.youtube.get(id);
		if (!prev) {
			playlists.youtube.set(id, {
				id,
				sigameHint: Boolean(post.sigameHint),
				slug: post.slug,
				postedAt: post.postedAt || 0,
				source: `telegram:${post.slug}`,
			});
		} else if (post.sigameHint && !prev.sigameHint) {
			prev.sigameHint = true;
		}
	};

	for (const post of posts) {
		for (const url of post.urls || []) {
			let host = '';
			try {
				host = new URL(url).hostname.toLowerCase().replace(/^(?:www\.|m\.)/, '');
			} catch {
				continue;
			}

			// 1. YouTube (видео, плейлисты и каналы)
			if (host === 'youtube.com' || host === 'youtu.be' || host === 'youtube-nocookie.com') {
				const plId = parseYoutubePlaylistId(url);
				if (plId) putPlaylist(plId, post);
				const ytId = parseYoutubeVideoUrl(url);
				if (ytId) {
					putVideo('youtube', ytId, post);
					continue;
				}
				if (plId) continue;
				const ytCh = parseYoutubeChannelRef(url);
				if (ytCh) {
					const k = `${ytCh.kind}:${ytCh.value}`.toLowerCase();
					if (!channels.youtube.has(k)) channels.youtube.set(k, { ...ytCh, slug: post.slug });
				}
				continue;
			}

			// 2. VK Видео Live
			if (host === 'live.vkvideo.ru' || host === 'live.vkplay.ru' || host === 'vkplay.live') {
				const vklRec = parseVkliveRecordRef(url);
				if (vklRec) {
					putVideo('vklive', `${vklRec.blogUrl}/${vklRec.recordId}`, post);
					const bk = vklRec.blogUrl.toLowerCase();
					if (!channels.vklive.has(bk)) channels.vklive.set(bk, { blogUrl: vklRec.blogUrl, slug: post.slug });
					continue;
				}
				const vklBlog = parseVkliveBlogUrl(url);
				if (vklBlog && !channels.vklive.has(vklBlog.key)) {
					channels.vklive.set(vklBlog.key, { ...vklBlog, slug: post.slug });
				}
				continue;
			}

			// 3. VK Видео
			if (host === 'vkvideo.ru' || host === 'vk.com' || host === 'vk.ru') {
				const vkVid = parseVkVideoRef(url);
				if (vkVid) {
					putVideo('vkvideo', vkVid.id, post);
					continue;
				}
				const vkCh = parseVkChannelUrl(url);
				if (vkCh && !channels.vkvideo.has(vkCh.key)) {
					channels.vkvideo.set(vkCh.key, { ...vkCh, slug: post.slug });
				}
				continue;
			}

			// 4. Rutube
			if (host === 'rutube.ru') {
				const rtVid = parseRutubeVideoRef(url);
				if (rtVid) {
					putVideo('rutube', rtVid.id, post);
					continue;
				}
				const rtCh = parseRutubeChannelUrl(url);
				if (rtCh && !channels.rutube.has(rtCh.key)) {
					channels.rutube.set(rtCh.key, { ...rtCh, slug: post.slug });
				}
				continue;
			}

			// 5. Twitch (VOD и каналы)
			if (host === 'twitch.tv') {
				const vodId = parseTwitchVodId(url);
				if (vodId) {
					putVideo('twitch', vodId, post);
					continue;
				}
				const login = parseTwitchChannelLogin(url);
				if (login) channels.twitch.add(login);
			}
		}
	}

	return {
		videos: {
			youtube: [...videos.youtube.values()],
			vkvideo: [...videos.vkvideo.values()],
			vklive: [...videos.vklive.values()],
			rutube: [...videos.rutube.values()],
			twitch: [...videos.twitch.values()],
		},
		playlists: {
			youtube: [...playlists.youtube.values()],
		},
		channels: {
			youtube: [...channels.youtube.values()],
			vkvideo: [...channels.vkvideo.values()],
			vklive: [...channels.vklive.values()],
			rutube: [...channels.rutube.values()],
			twitch: [...channels.twitch],
		},
	};
}

/** Разобрать аргументы запуска scripts/telegram-bridge.js. */
export function options(argv = process.argv.slice(2)) {
	const a = Object.fromEntries(argv.map(s => {
		const m = /^--([^=]+)(?:=(.*))?$/.exec(s);
		return m ? [m[1], m[2] ?? true] : [s, true];
	}));
	const channels = a.channels
		? String(a.channels).split(/[\s,]+/).map(s => s.trim().replace(/^@/, '')).filter(Boolean)
		: null;
	return {
		channels: channels && channels.length ? channels : null,
		limit: a.limit !== undefined ? Number(a.limit) : 500,
		pages: a.pages !== undefined ? Math.max(1, Math.min(4, Number(a.pages) || 1)) : 1,
		syncChannels: !!a['sync-channels'],
		noBridge: !!a['no-bridge'],
		dry: !!a.dry,
	};
}

/** Запустить обход публичных Telegram-лент SIGame-стримеров. */
export async function run(o = options()) {
	const useD1 = !o.dry;
	const started = Date.now();
	let tgChannels = [];
	let bridgeStats = null;

	if (useD1) {
		await ensureExtSchema();
		await ensureYoutubeSchema();
		tgChannels = await knownExtChannels(TG_PLATFORM);

		const lastBridge = await getKvTime('unified_bridge_at');
		const bridgeDue = !o.channels && !o.noBridge && (
			o.syncChannels || tgChannels.length === 0 || started - lastBridge >= WEEK_MS
		);
		if (bridgeDue) {
			bridgeStats = await syncAllTwitchBridges({ force: o.syncChannels });
			if (bridgeStats.added?.telegram > 0) {
				tgChannels = await knownExtChannels(TG_PLATFORM);
			}
		}
	}

	const queue = o.channels
		? o.channels.map(slug => ({ channel_id: slug, last_checked_at: 0 }))
		: [...tgChannels]
			.sort((a, b) => Number(a.last_checked_at || 0) - Number(b.last_checked_at || 0))
			.slice(0, Math.max(1, o.limit));

	console.log(`Telegram-мост: к обходу ${queue.length} публичных каналов (${useD1 ? 'D1' : 'dry-run'})`);

	const allPosts = [];
	const checkedSlugs = [];
	let fetchErrors = 0;

	for (const ch of queue) {
		const slug = String(ch.channel_id || '').trim();
		if (!slug) continue;
		// Для новых (ещё не проверявшихся) каналов копаем 3 страницы (?before=), для регулярного ежедневного обхода — o.pages (по умолчанию 1)
		const maxPages = !ch.last_checked_at ? Math.max(3, o.pages) : o.pages;
		try {
			const { ok, posts } = await fetchTelegramChannelHistory(slug, { maxPages });
			checkedSlugs.push(slug);
			if (ok && posts.length) {
				allPosts.push(...posts);
			}
		} catch (e) {
			fetchErrors++;
			console.warn(`  t.me/s/${slug}: ${e.message}`);
		}
		await sleep(300);
	}

	const extracted = extractPlatformLinksFromPosts(allPosts);
	const counts = {
		ytVideos: extracted.videos.youtube.length,
		ytPlaylists: extracted.playlists.youtube.length,
		vkVideos: extracted.videos.vkvideo.length,
		vklVideos: extracted.videos.vklive.length,
		rtVideos: extracted.videos.rutube.length,
		twVideos: extracted.videos.twitch.length,
		ytChannels: extracted.channels.youtube.length,
		vkChannels: extracted.channels.vkvideo.length,
		vklChannels: extracted.channels.vklive.length,
		rtChannels: extracted.channels.rutube.length,
		twChannels: extracted.channels.twitch.length,
	};

	let enqueued = { youtube: 0, youtube_playlists: 0, vkvideo: 0, vklive: 0, rutube: 0, twitch: 0 };
	let addedChannels = { youtube: 0, vkvideo: 0, vklive: 0, rutube: 0, twitch: 0 };

	if (useD1) {
		if (checkedSlugs.length) {
			await markExtChannelsChecked(TG_PLATFORM, checkedSlugs);
		}

		// Помещаем неизвестные видео и плейлисты в очереди платформ
		const [ytKnown, vkKnown, vklKnown, rtKnown, twKnown] = await Promise.all([
			knownYoutubeVideos(),
			knownExtVideos('vkvideo'),
			knownExtVideos('vklive'),
			knownExtVideos('rutube'),
			knownVods(),
		]);

		enqueued.youtube = await enqueueTelegramVideos('youtube', extracted.videos.youtube, new Set(ytKnown.keys()));
		enqueued.youtube_playlists = await enqueueTelegramVideos('youtube_playlists', extracted.playlists.youtube);
		enqueued.vkvideo = await enqueueTelegramVideos('vkvideo', extracted.videos.vkvideo, new Set([...vkKnown.keys()].map(k => k.replace(/^vk:/, ''))));
		enqueued.vklive = await enqueueTelegramVideos('vklive', extracted.videos.vklive, new Set([...vklKnown.keys()].map(k => k.replace(/^vkl:/, ''))));
		enqueued.rutube = await enqueueTelegramVideos('rutube', extracted.videos.rutube, new Set([...rtKnown.keys()].map(k => k.replace(/^rt:/, ''))));
		enqueued.twitch = await enqueueTelegramVideos('twitch', extracted.videos.twitch, new Set(twKnown.keys()));

		// Новые каналы Twitch → twitch_seen_channels
		if (extracted.channels.twitch.length) {
			addedChannels.twitch = await upsertSeenChannels(extracted.channels.twitch);
		}

		// Новые каналы YouTube
		if (extracted.channels.youtube.length) {
			const knownYtCh = new Set((await knownYoutubeChannels()).map(c => c.channel_id));
			const freshRefs = extracted.channels.youtube.filter(r => r.kind !== 'id' || !knownYtCh.has(r.value));
			if (freshRefs.length) {
				const resolved = await resolveChannels(freshRefs.slice(0, 40));
				const toAdd = [];
				for (const ch of resolved) {
					if (!ch?.channelId || knownYtCh.has(ch.channelId)) continue;
					knownYtCh.add(ch.channelId);
					toAdd.push({
						channelId: ch.channelId,
						title: ch.title || '',
						handle: ch.handle || null,
						source: 'telegram',
					});
				}
				if (toAdd.length) {
					await upsertYoutubeChannels(toAdd);
					addedChannels.youtube = toAdd.length;
				}
			}
		}

		// Новые каналы VK Видео Live
		if (extracted.channels.vklive.length) {
			const knownVklCh = new Set((await knownExtChannels('vklive')).map(c => String(c.channel_id).toLowerCase()));
			const toAdd = [];
			for (const ref of extracted.channels.vklive.slice(0, 30)) {
				if (knownVklCh.has(ref.blogUrl.toLowerCase())) continue;
				try {
					const recs = await channelRecords(ref.blogUrl, { maxPages: 1 });
					knownVklCh.add(ref.blogUrl.toLowerCase());
					toAdd.push({ channelId: ref.blogUrl, title: recs[0]?.channelTitle || ref.blogUrl, source: 'telegram', sigameDelta: 0 });
				} catch {
					// игнорируем битые ссылки
				}
				await sleep(120);
			}
			if (toAdd.length) {
				await upsertExtChannels('vklive', toAdd);
				addedChannels.vklive = toAdd.length;
			}
		}

		// Новые каналы VK Видео
		if (extracted.channels.vkvideo.length) {
			const knownVkCh = new Set((await knownExtChannels('vkvideo')).map(c => String(c.channel_id)));
			const toAdd = [];
			for (const ref of extracted.channels.vkvideo.slice(0, 30)) {
				if (ref.kind === 'owner_id' && knownVkCh.has(String(ref.ownerId))) continue;
				try {
					const resolved = await resolveVkChannel(ref);
					if (resolved && !knownVkCh.has(resolved.channelId)) {
						knownVkCh.add(resolved.channelId);
						toAdd.push({ channelId: resolved.channelId, title: resolved.title, source: 'telegram', sigameDelta: 0 });
					}
				} catch {
					// игнорируем
				}
				await sleep(120);
			}
			if (toAdd.length) {
				await upsertExtChannels('vkvideo', toAdd);
				addedChannels.vkvideo = toAdd.length;
			}
		}

		// Новые каналы Rutube
		if (extracted.channels.rutube.length) {
			const knownRtCh = new Set((await knownExtChannels('rutube')).map(c => String(c.channel_id)));
			const toAdd = [];
			for (const ref of extracted.channels.rutube.slice(0, 20)) {
				if (knownRtCh.has(ref.channelId)) continue;
				try {
					const resolved = await resolveRutubeChannel(ref);
					if (resolved && !knownRtCh.has(resolved.channelId)) {
						knownRtCh.add(resolved.channelId);
						toAdd.push({ channelId: resolved.channelId, title: resolved.title, source: 'telegram', sigameDelta: 0 });
					}
				} catch {
					// игнорируем
				}
				await sleep(120);
			}
			if (toAdd.length) {
				await upsertExtChannels('rutube', toAdd);
				addedChannels.rutube = toAdd.length;
			}
		}
	}

	console.log(
		`Итог Telegram-моста: каналов проверено ${checkedSlugs.length} (ошибок ${fetchErrors}), постов со ссылками ${allPosts.length}.\n`
		+ `  Найдено ссылок: YT=${counts.ytVideos} (плейлистов ${counts.ytPlaylists}), VK=${counts.vkVideos}, VKLive=${counts.vklVideos}, Rutube=${counts.rtVideos}, Twitch=${counts.twVideos}.\n`
		+ `  В очередь D1: YT=+${enqueued.youtube} (плейлистов +${enqueued.youtube_playlists}), VK=+${enqueued.vkvideo}, VKLive=+${enqueued.vklive}, Rutube=+${enqueued.rutube}, Twitch=+${enqueued.twitch}.\n`
		+ `  Новых каналов: YT=+${addedChannels.youtube}, VK=+${addedChannels.vkvideo}, VKLive=+${addedChannels.vklive}, Rutube=+${addedChannels.rutube}, Twitch=+${addedChannels.twitch}.`,
	);

	return { checked: checkedSlugs.length, fetchErrors, counts, enqueued, addedChannels, bridgeStats };
}
