// Поиск кандидатов VK Видео:
//   1. Поиск по проверенным запросам (catalog.getVideoSearch + catalog.getSection) по дате и релевантности;
//   2. Обход архивов известных паковых каналов и групп ВК (video.get по owner_id);
//   3. Еженедельный мост Twitch socialMedias → группы/каналы ВК (ext_channels, platform = 'vkvideo');
//   4. Жёсткий отсев телепередачи НТВ и шума (src/vkvideo/filter.js).

import { MAX_TRIES } from '../twitch/store.js';
import { collectTwitchExternalRefs } from '../video/bridge.js';
import {
	channelVideos, parseVkChannelUrl, resolveVkChannel, searchVideos, videosByIds,
} from './api.js';
import { shouldSkipVkVideo } from './filter.js';

const sleep = ms => new Promise(res => setTimeout(res, ms));

export const VK_SEARCH_QUERIES = [
	'sigame',
	'сигейм',
	'си гейм',
	'сигаме',
	'своя игра пак',
	'своя игра sigame',
	'своя игра стрим',
	'своя игра запись стрима',
	'своя игра twitch',
	'своя игра твич',
	'своя игра солянка',
];

export const VK_DEEP_SEARCH_QUERIES = [
	'сишечка',
	'сисигейм',
	'свояк игра',
	'своячок',
	'сигейм пак',
	'sigame pack',
	'сионлайн',
	'своя игра аниме',
	'своя игра игры',
	'своя игра музыка',
	'своя игра кино',
	'своя игра мемы',
];

/** Мост Twitch → VK Видео: вытащить группы и страницы ВК из socialMedias/панелей Twitch-стримеров. */
export async function bridgeTwitchToVkvideo(twitchLogins, knownChannelIds, knownLogins, { checkedCache = null, force = false } = {}) {
	const res = await collectTwitchExternalRefs(twitchLogins, knownLogins, {
		checkedCache,
		force,
		hostPattern: '(?:(?:www\\.|m\\.)?vk\\.(?:com|ru)|(?:www\\.)?vkvideo\\.ru)\\/',
		parseUrl: parseVkChannelUrl,
	});

	const channels = [];
	const seenIds = new Set([...knownChannelIds].map(String));
	for (const ref of res.refs) {
		if (ref.kind === 'owner_id' && seenIds.has(String(ref.ownerId))) continue;
		try {
			const resolved = await resolveVkChannel(ref);
			if (!resolved || seenIds.has(resolved.channelId)) continue;
			seenIds.add(resolved.channelId);
			channels.push({
				channelId: resolved.channelId,
				title: resolved.title,
				twitchLogin: ref.twitchLogin,
				source: 'twitch',
			});
		} catch {
			// сбой на одной ссылке не ломает мост
		}
		await sleep(100);
	}

	return {
		channels,
		checked: res.checked,
		skippedCached: res.skippedCached,
		integrityBlocked: res.integrityBlocked,
		checkedCache: res.checkedCache,
	};
}

function channelScore(channelId, channelYield) {
	const st = channelYield.get(String(channelId));
	if (!st || st.scanned === 0) return 0.5;
	return (st.withPacks + 0.5) / (st.scanned + 1);
}

/**
 * Найти кандидатов VK Видео для сканирования.
 *
 * @param {{
 *   days?: number,
 *   backfill?: boolean,
 *   known?: Map<string, object>,
 *   channels?: Array<object>,
 *   channelYield?: Map<string, { scanned: number, withPacks: number }>,
 *   rescan?: boolean,
 *   wave?: number,
 *   deep?: boolean,
 * }} [opts]
 */
export async function discover({
	days = 14,
	backfill = false,
	known = new Map(),
	channels = [],
	channelYield = new Map(),
	extraRefs = [],
	rescan = false,
	wave = 1,
	deep = false,
} = {}) {
	const now = Date.now();
	const waveDepth = Math.max(1, Number(wave) || 1);
	const fullHistory = backfill || deep || days <= 0;
	const since = fullHistory ? 0 : now - days * 864e5;
	const channelCutoff = fullHistory ? 0 : now - Math.max(days, 21) * 864e5;

	const queries = (fullHistory && waveDepth >= 2)
		? [...VK_SEARCH_QUERIES, ...VK_DEEP_SEARCH_QUERIES]
		: VK_SEARCH_QUERIES;
	const datePages = fullHistory ? Math.min(8, 3 + waveDepth) : 2;
	const relPages = fullHistory ? Math.min(6, 2 + waveDepth) : 0;

	const stats = {
		searchQueries: queries.length,
		searchRaw: 0,
		channelsChecked: 0,
		channelRaw: 0,
		errors: [],
	};
	const skipped = { seen: 0, failed: 0, external: 0, short: 0, live: 0, noise: 0 };

	const discoveredChannels = new Map();
	const candidates = new Map(); // vodId → { video, source }

	const addCandidate = (v, source, { requireTitleMatch = true } = {}) => {
		if (!v || !v.vodId) return;
		const chk = shouldSkipVkVideo(v, { requireTitleMatch });
		if (chk.skip) {
			if (chk.reason?.startsWith('внешняя')) skipped.external++;
			else if (chk.reason?.includes('короче')) skipped.short++;
			else if (chk.reason?.includes('эфир')) skipped.live++;
			else skipped.noise++;
			return;
		}
		if (!candidates.has(v.vodId)) {
			candidates.set(v.vodId, { video: v, source });
		}
		if (v.channelId && !discoveredChannels.has(v.channelId)) {
			discoveredChannels.set(v.channelId, {
				channelId: v.channelId,
				title: v.channelTitle || v.channelId,
				source: source === 'channel' ? 'channel' : 'search',
			});
		}
	};

	// 1. Поиск по запросам (по дате, а при backfill — ещё и по релевантности)
	for (const q of queries) {
		try {
			const byDate = await searchVideos(q, { sort: 0, maxPages: datePages, since });
			stats.searchRaw += byDate.length;
			for (const v of byDate) addCandidate(v, `search:${q}`);
		} catch (e) {
			if (stats.errors.length < 15) stats.errors.push(`поиск «${q}» (дата): ${e.message}`);
		}
		if (relPages > 0) {
			try {
				const byRel = await searchVideos(q, { sort: 2, maxPages: relPages, since });
				stats.searchRaw += byRel.length;
				for (const v of byRel) addCandidate(v, `search-rel:${q}`);
			} catch (e) {
				if (stats.errors.length < 15) stats.errors.push(`поиск «${q}» (релев.): ${e.message}`);
			}
		}
	}

	// 1.5 Прямые ссылки из Telegram-моста (особенно актуально для архивов и закрытых заголовков)
	if (extraRefs.length) {
		const freshIds = [];
		const refById = new Map();
		for (const ref of extraRefs) {
			const id = String(ref?.id || '').replace(/^vk:/, '').trim();
			if (!/^-?\d+_\d+$/.test(id) || candidates.has(`vk:${id}`)) continue;
			const prev = known.get(`vk:${id}`);
			if (prev && !rescan && (prev.status !== 'error' || Number(prev.tries || 0) >= MAX_TRIES)) continue;
			freshIds.push(id);
			refById.set(id, ref);
		}
		if (freshIds.length) {
			try {
				const { videos } = await videosByIds(freshIds);
				for (const [id, v] of videos) {
					const ref = refById.get(id);
					addCandidate(v, ref?.source || 'telegram', { requireTitleMatch: !ref?.sigameHint });
				}
			} catch (e) {
				if (stats.errors.length < 15) stats.errors.push(`tg queue: ${e.message}`);
			}
		}
	}

	// 2. Обход известных каналов и групп ВК (из ext_channels + свежих из поиска)
	const channelPool = new Map();
	for (const ch of channels) {
		const id = String(ch.channel_id || '').trim();
		if (!id) continue;
		channelPool.set(id, {
			channelId: id,
			lastCheckedAt: Number(ch.last_checked_at || 0),
			sigameVideos: Number(ch.sigame_videos || 0),
			fromTwitch: ch.source === 'twitch' || Boolean(ch.twitch_login),
		});
	}
	for (const [id] of discoveredChannels) {
		if (!channelPool.has(id)) {
			channelPool.set(id, { channelId: id, lastCheckedAt: 0, sigameVideos: 0, fromTwitch: false });
		}
	}

	const channelBatchLimit = fullHistory ? (waveDepth === 1 ? 60 : 200) : 35;
	const channelMaxPages = fullHistory
		? (waveDepth === 1 ? 4 : waveDepth === 2 ? 10 : waveDepth === 3 ? 15 : 20)
		: 2;
	const orderedChannels = [...channelPool.values()].sort((a, b) => {
		const aNever = a.lastCheckedAt === 0 ? 1 : 0;
		const bNever = b.lastCheckedAt === 0 ? 1 : 0;
		if (aNever !== bNever) return bNever - aNever;
		// На глубоких волнах (wave >= 2) идём строго по давности проверки, чтобы обойти ВСЕ каналы базы без голодания хвоста
		if (fullHistory && waveDepth >= 2) {
			return a.lastCheckedAt - b.lastCheckedAt;
		}
		if (a.fromTwitch !== b.fromTwitch) return a.fromTwitch ? -1 : 1;
		const ya = channelScore(a.channelId, channelYield);
		const yb = channelScore(b.channelId, channelYield);
		if (Math.abs(ya - yb) > 0.15) return yb - ya;
		return a.lastCheckedAt - b.lastCheckedAt;
	}).slice(0, channelBatchLimit);

	const checkedChannelIds = [];
	for (const ch of orderedChannels) {
		try {
			const vids = await channelVideos(Number(ch.channelId), { maxPages: channelMaxPages, since: channelCutoff });
			stats.channelsChecked++;
			stats.channelRaw += vids.length;
			checkedChannelIds.push(ch.channelId);
			for (const v of vids) addCandidate(v, 'channel');
		} catch (e) {
			if (stats.errors.length < 15) stats.errors.push(`канал ${ch.channelId}: ${e.message}`);
		}
	}

	// 3. Отсекаем уже просмотренные (кроме --rescan и ошибок с tries < MAX_TRIES)
	const todo = [];
	for (const entry of candidates.values()) {
		const prev = known.get(entry.video.vodId);
		if (prev && !rescan) {
			if (prev.status === 'error') {
				if (Number(prev.tries || 0) >= MAX_TRIES) {
					skipped.failed++;
					continue;
				}
			} else {
				skipped.seen++;
				continue;
			}
		}
		todo.push(entry);
	}

	todo.sort((a, b) => {
		const ya = channelScore(a.video.channelId, channelYield);
		const yb = channelScore(b.video.channelId, channelYield);
		if (Math.abs(ya - yb) > 0.25) return yb - ya;
		return (b.video.publishedAt || 0) - (a.video.publishedAt || 0);
	});

	const summaryLine = `Поиск VK Видео: ${stats.searchQueries} запросов (${stats.searchRaw} сырых),`
		+ ` ${stats.channelsChecked} каналов (${stats.channelRaw} видео).`
		+ ` К просмотру ${todo.length}; пропущено: уже смотрели ${skipped.seen}, не дались ${skipped.failed},`
		+ ` внешние ${skipped.external}, <15 мин ${skipped.short}, live ${skipped.live}, шум/НТВ ${skipped.noise}.`;

	const maxWave = Math.max(4, Math.ceil(channelPool.size / 200) + 2);
	return {
		todo,
		discoveredChannels: [...discoveredChannels.values()],
		checkedChannelIds,
		channelsTotal: channelPool.size,
		maxWave,
		stats,
		skipped,
		summaryLine,
	};
}
