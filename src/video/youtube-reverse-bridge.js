// Обратный кросс-мост YouTube → Twitch / VK Видео Live / VK Видео / Rutube / Telegram / вторые YT-каналы.
//
// Зачем: на YouTube у нас >1 000 подтверждённых паковых каналов (в 2,5× больше, чем на Twitch).
// В их вкладке «О канале» (About) и описаниях роликов стримеры оставляют ссылки на:
//   - основной канал Twitch (включая тех, у кого отключены VOD или стримы идут в других категориях);
//   - вторые / архивные VOD-каналы YouTube и каналы со-игроков;
//   - каналы VK Видео Live, VK Видео, Rutube и Telegram.
//
// Работает через бесплатный InnerTube browse (channelAbout) + videosById (по 50 ID за 1 запрос).
// Запускается еженедельно в GitHub Actions (youtube.yml) или локально: node scripts/youtube-reverse-bridge.js.

import { askRows } from '../../scripts/deploy/d1.js';
import { parseRutubeChannelUrl, resolveRutubeChannel } from '../rutube/api.js';
import { parseTwitchChannelLogin, upsertSeenChannels } from '../twitch/store.js';
import { channelRecords as vkliveChannelRecords, parseVkliveBlogUrl } from '../vklive/api.js';
import { parseVkChannelUrl, resolveVkChannel } from '../vkvideo/api.js';
import {
	channelAbout, parseYoutubeChannelRef, resolveChannels as resolveYoutubeChannels,
	unwrapYoutubeRedirect, videosById,
} from '../youtube/api.js';
import {
	channelYieldStats, ensureYoutubeSchema, knownYoutubeChannels, upsertYoutubeChannels,
} from '../youtube/store.js';
import { parseTelegramChannelUrl } from './bridge.js';
import {
	ensureExtSchema, getKvJson, knownExtChannels, setKvJson, setKvTime, upsertExtChannels,
} from './store.js';

const REV_BRIDGE_TTL_MS = 30 * 864e5;
const sleep = ms => new Promise(res => setTimeout(res, ms));

const FREE_URL_RE = /(?:https?:\/\/|(?:(?:www\.|m\.)?(?:twitch\.tv|youtube\.com|vk\.(?:com|ru)|vkvideo\.ru|rutube\.ru\/channel|live\.(?:vkvideo|vkplay)\.ru|vkplay\.live|(?:t|telegram)\.(?:me|dog))\/))[^\s<>"')\]]+/gi;

const IGNORED_YT_HANDLES = new Set(['youtube', 'youtubecreators', 'sigame', 'firepacks']);
const str = v => `'${String(v).replace(/'/g, "''")}'`;

function extractUrlsFromText(text) {
	if (!text) return [];
	const matches = String(text).match(FREE_URL_RE) || [];
	return matches.map(u => unwrapYoutubeRedirect(u.replace(/[.,;:!?]+$/, '')));
}

/**
 * Выбрать до perChannel свежих видео с паками / signs >= 5 для пачки YouTube-каналов,
 * чтобы прочитать их описания через videosById (1 запрос на 50 видео).
 */
async function recentVideoIdsByChannel(channelIds, perChannel = 5) {
	const byCh = new Map();
	if (!channelIds.length) return byCh;
	for (let i = 0; i < channelIds.length; i += 40) {
		const list = channelIds.slice(i, i + 40).map(str).join(', ');
		const rows = await askRows(`SELECT y.channel_id, y.video_id,
			EXISTS(SELECT 1 FROM pack_streams ps WHERE ps.vod_id = 'yt:' || y.video_id) AS has_packs,
			y.published_at
			FROM youtube_videos y
			WHERE y.channel_id IN (${list})
				AND y.status = 'done'
				AND (COALESCE(y.signs, 0) >= 5 OR EXISTS(SELECT 1 FROM pack_streams ps WHERE ps.vod_id = 'yt:' || y.video_id))
			ORDER BY has_packs DESC, y.published_at DESC`);
		for (const r of rows) {
			const cid = String(r.channel_id || '');
			const vid = String(r.video_id || '');
			if (!cid || !vid) continue;
			let arr = byCh.get(cid);
			if (!arr) byCh.set(cid, arr = []);
			if (arr.length < perChannel) arr.push(vid);
		}
	}
	return byCh;
}

/**
 * Прогнать обратный кросс-мост YouTube → все площадки.
 *
 * @param {{ limit?: number, videosPerChannel?: number, force?: boolean, dry?: boolean, onlyIfDueDays?: number }} [opts]
 */
export async function syncYoutubeReverseBridge({
	limit = 250,
	videosPerChannel = 5,
	force = false,
	dry = false,
	onlyIfDueDays = 0,
} = {}) {
	const now = Date.now();
	if (!dry) {
		await ensureExtSchema();
		await ensureYoutubeSchema();
	}

	if (onlyIfDueDays > 0 && !force) {
		const lastRow = await getKvJson('yt_rev_bridge_meta', null);
		const lastAt = Number(lastRow?.lastRunAt || 0);
		if (lastAt && now - lastAt < onlyIfDueDays * 864e5) {
			console.log(`Обратный мост YouTube: недавно уже запускался (${new Date(lastAt).toISOString().slice(0, 10)}) — пропускаю`);
			return { skippedDue: true, checked: 0, added: { twitch: 0, youtube: 0, vklive: 0, vkvideo: 0, rutube: 0, telegram: 0 } };
		}
	}

	const [ytCh, yieldMap, vklCh, vkCh, rtCh, tgCh, checkedCacheRaw] = await Promise.all([
		knownYoutubeChannels(),
		channelYieldStats(),
		knownExtChannels('vklive'),
		knownExtChannels('vkvideo'),
		knownExtChannels('rutube'),
		knownExtChannels('telegram'),
		getKvJson('yt_rev_bridge_checked', {}),
	]);

	const checkedCache = checkedCacheRaw && typeof checkedCacheRaw === 'object' ? { ...checkedCacheRaw } : {};
	const knownYtIds = new Set(ytCh.map(c => String(c.channel_id || '')).filter(Boolean));
	const knownVklIds = new Set(vklCh.map(c => String(c.channel_id || '').toLowerCase()).filter(Boolean));
	const knownVkIds = new Set(vkCh.map(c => String(c.channel_id || '')).filter(Boolean));
	const knownRtIds = new Set(rtCh.map(c => String(c.channel_id || '')).filter(Boolean));
	const knownTgIds = new Set(tgCh.map(c => String(c.channel_id || '').toLowerCase()).filter(Boolean));

	// Отбираем подтверждённые паковые каналы (withPacks > 0 или sigame_videos >= 2),
	// которым пора обновиться (>30 дней с прошлого прохода или ещё ни разу не проверялись).
	const eligible = ytCh
		.map(c => {
			const y = yieldMap.get(String(c.channel_id || '')) || { scanned: 0, withPacks: 0 };
			const last = Number(checkedCache[c.channel_id] || 0);
			return { ...c, withPacks: y.withPacks, lastRevAt: last };
		})
		.filter(c => c.channel_id && (c.withPacks > 0 || Number(c.sigame_videos || 0) >= 2))
		.filter(c => force || !c.lastRevAt || now - c.lastRevAt >= REV_BRIDGE_TTL_MS)
		.sort((a, b) => (a.lastRevAt ? 1 : 0) - (b.lastRevAt ? 1 : 0) || b.withPacks - a.withPacks || a.lastRevAt - b.lastRevAt)
		.slice(0, Math.max(1, Number(limit) || 250));

	if (!eligible.length) {
		if (!dry) {
			await setKvJson('yt_rev_bridge_meta', { lastRunAt: now });
			await setKvTime('yt_rev_bridge_at', now);
		}
		console.log('Обратный мост YouTube: все паковые каналы проверены за последние 30 дней');
		return { checked: 0, added: { twitch: 0, youtube: 0, vklive: 0, vkvideo: 0, rutube: 0, telegram: 0 } };
	}

	console.log(`Обратный мост YouTube: обход вкладки About и описаний видео у ${eligible.length} паковых каналов (${dry ? 'dry-run' : 'D1'})…`);

	// 1. Забираем описания последних N паковых видео этих каналов одной пачкой (videos.list / InnerTube)
	const vidByCh = videosPerChannel > 0
		? await recentVideoIdsByChannel(eligible.map(c => c.channel_id), videosPerChannel)
		: new Map();
	const allVideoIds = [...new Set([...vidByCh.values()].flat())];
	const videoDescs = new Map();
	if (allVideoIds.length) {
		try {
			const { videos } = await videosById(allVideoIds);
			for (const [id, v] of videos) {
				if (v?.description) videoDescs.set(id, v.description);
			}
		} catch (e) {
			console.warn(`  описания видео не прочитались: ${e.message}`);
		}
	}

	// 2. Обходим вкладку About каждого канала (бесплатный InnerTube browse) и собираем все ссылки
	const refs = {
		twitch: new Set(),
		youtube: new Map(),
		vklive: new Map(),
		vkvideo: new Map(),
		rutube: new Map(),
		telegram: new Map(),
	};
	const ytChannelTwitchLinks = []; // { channelId, twitchLogin }
	let aboutErrors = 0;

	const consumeUrl = (rawUrl, sourceChannelId, ownTwitchSet = null) => {
		if (!rawUrl) return;
		const clean = unwrapYoutubeRedirect(rawUrl);

		const tw = parseTwitchChannelLogin(clean);
		if (tw) {
			refs.twitch.add(tw);
			ownTwitchSet?.add(tw);
			return;
		}

		const vkl = parseVkliveBlogUrl(clean);
		if (vkl) {
			if (!knownVklIds.has(vkl.key) && !refs.vklive.has(vkl.key)) {
				refs.vklive.set(vkl.key, vkl);
			}
			return;
		}

		const vk = parseVkChannelUrl(clean);
		if (vk) {
			if ((vk.kind !== 'owner_id' || !knownVkIds.has(String(vk.ownerId))) && !refs.vkvideo.has(vk.key)) {
				refs.vkvideo.set(vk.key, vk);
			}
			return;
		}

		const rt = parseRutubeChannelUrl(clean);
		if (rt) {
			if (!knownRtIds.has(rt.channelId) && !refs.rutube.has(rt.key)) {
				refs.rutube.set(rt.key, rt);
			}
			return;
		}

		const tg = parseTelegramChannelUrl(clean);
		if (tg) {
			if (!knownTgIds.has(tg.key) && !refs.telegram.has(tg.key)) {
				refs.telegram.set(tg.key, tg);
			}
			return;
		}

		const yt = parseYoutubeChannelRef(clean);
		if (yt) {
			if (yt.kind === 'id' && (yt.value === sourceChannelId || knownYtIds.has(yt.value))) return;
			if (yt.kind === 'handle' && IGNORED_YT_HANDLES.has(yt.value.replace(/^@/, '').toLowerCase())) return;
			const k = `${yt.kind}:${yt.value.toLowerCase()}`;
			if (!refs.youtube.has(k)) refs.youtube.set(k, yt);
		}
	};

	let cursor = 0;
	const CONCURRENCY = 4;
	const worker = async () => {
		while (cursor < eligible.length) {
			const ch = eligible[cursor++];
			const ownTwitch = new Set();
			try {
				const about = await channelAbout(ch.channel_id);
				for (const l of about.links) consumeUrl(l, ch.channel_id, ownTwitch);
				for (const u of extractUrlsFromText(about.description)) consumeUrl(u, ch.channel_id, ownTwitch);
				for (const fid of about.featuredChannelIds) {
					if (fid !== ch.channel_id && !knownYtIds.has(fid)) {
						const k = `id:${fid.toLowerCase()}`;
						if (!refs.youtube.has(k)) refs.youtube.set(k, { kind: 'id', value: fid });
					}
				}
				checkedCache[ch.channel_id] = now;
			} catch {
				aboutErrors++;
			}

			for (const vid of vidByCh.get(ch.channel_id) || []) {
				const desc = videoDescs.get(vid);
				if (!desc) continue;
				for (const u of extractUrlsFromText(desc)) consumeUrl(u, ch.channel_id, null);
			}

			if (!ch.twitch_login && ownTwitch.size === 1) {
				ytChannelTwitchLinks.push({
					channelId: ch.channel_id,
					title: ch.title || '',
					twitchLogin: [...ownTwitch][0],
					source: ch.source || 'search',
					sigameDelta: 0,
				});
			}
			await sleep(120);
		}
	};
	await Promise.all(Array.from({ length: Math.min(CONCURRENCY, eligible.length) }, worker));

	const added = { twitch: 0, youtube: 0, vklive: 0, vkvideo: 0, rutube: 0, telegram: 0 };

	// 3. Сохраняем находки по всем 6 направлениям
	if (refs.twitch.size) {
		const list = [...refs.twitch];
		if (!dry) added.twitch = await upsertSeenChannels(list);
		else added.twitch = list.length;
	}

	if (ytChannelTwitchLinks.length && !dry) {
		await upsertYoutubeChannels(ytChannelTwitchLinks);
	}

	if (refs.youtube.size) {
		const resolved = await resolveYoutubeChannels([...refs.youtube.values()].slice(0, 120));
		const fresh = resolved.filter(c => c?.channelId && !knownYtIds.has(c.channelId));
		if (fresh.length) {
			if (!dry) {
				await upsertYoutubeChannels(fresh.map(c => ({
					channelId: c.channelId,
					title: c.title || '',
					handle: c.handle || null,
					source: 'yt-bridge',
					sigameDelta: 0,
				})));
			}
			added.youtube = fresh.length;
		}
	}

	if (refs.vklive.size) {
		const toAdd = [];
		const seenLower = new Set(knownVklIds);
		for (const ref of [...refs.vklive.values()].slice(0, 50)) {
			if (seenLower.has(ref.key)) continue;
			seenLower.add(ref.key);
			try {
				const recs = await vkliveChannelRecords(ref.blogUrl, { maxPages: 1 });
				toAdd.push({
					channelId: ref.blogUrl,
					title: recs[0]?.channelTitle || ref.blogUrl,
					source: 'yt-bridge',
					sigameDelta: 0,
				});
			} catch {
				// игнорируем 404/битые ссылки
			}
			await sleep(100);
		}
		if (toAdd.length) {
			if (!dry) await upsertExtChannels('vklive', toAdd);
			added.vklive = toAdd.length;
		}
	}

	if (refs.vkvideo.size) {
		const toAdd = [];
		const seenIds = new Set(knownVkIds);
		for (const ref of [...refs.vkvideo.values()].slice(0, 50)) {
			if (ref.kind === 'owner_id' && seenIds.has(String(ref.ownerId))) continue;
			try {
				const resolved = await resolveVkChannel(ref);
				if (!resolved || seenIds.has(resolved.channelId)) continue;
				seenIds.add(resolved.channelId);
				toAdd.push({
					channelId: resolved.channelId,
					title: resolved.title,
					source: 'yt-bridge',
					sigameDelta: 0,
				});
			} catch {
				// игнорируем
			}
			await sleep(100);
		}
		if (toAdd.length) {
			if (!dry) await upsertExtChannels('vkvideo', toAdd);
			added.vkvideo = toAdd.length;
		}
	}

	if (refs.rutube.size) {
		const toAdd = [];
		const seenIds = new Set(knownRtIds);
		for (const ref of [...refs.rutube.values()].slice(0, 30)) {
			if (seenIds.has(ref.channelId)) continue;
			try {
				const resolved = await resolveRutubeChannel(ref);
				if (!resolved || seenIds.has(resolved.channelId)) continue;
				seenIds.add(resolved.channelId);
				toAdd.push({
					channelId: resolved.channelId,
					title: resolved.title,
					source: 'yt-bridge',
					sigameDelta: 0,
				});
			} catch {
				// игнорируем
			}
			await sleep(100);
		}
		if (toAdd.length) {
			if (!dry) await upsertExtChannels('rutube', toAdd);
			added.rutube = toAdd.length;
		}
	}

	if (refs.telegram.size) {
		const toAdd = [];
		const seenLower = new Set(knownTgIds);
		for (const ref of refs.telegram.values()) {
			if (seenLower.has(ref.key)) continue;
			seenLower.add(ref.key);
			toAdd.push({
				channelId: ref.slug,
				title: ref.slug,
				source: 'yt-bridge',
				sigameDelta: 0,
			});
		}
		if (toAdd.length) {
			if (!dry) await upsertExtChannels('telegram', toAdd);
			added.telegram = toAdd.length;
		}
	}

	if (!dry) {
		await setKvJson('yt_rev_bridge_checked', checkedCache);
		await setKvJson('yt_rev_bridge_meta', { lastRunAt: now, checked: eligible.length, added });
		await setKvTime('yt_rev_bridge_at', now);
	}

	console.log(
		`Итог обратного моста YouTube: проверено ${eligible.length} каналов (ошибок About ${aboutErrors}, описаний видео ${videoDescs.size});`
		+ ` новые каналы: Twitch=+${added.twitch}, YT=+${added.youtube}, VKLive=+${added.vklive}, VK=+${added.vkvideo}, Rutube=+${added.rutube}, TG=+${added.telegram}${dry ? ' [dry-run]' : ''}`,
	);
	return { checked: eligible.length, aboutErrors, videoDescs: videoDescs.size, added };
}
