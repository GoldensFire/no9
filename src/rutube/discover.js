// Поиск кандидатов Rutube:
//   1. Поиск по проверенным запросам (/api/search/video/?duration=over_20);
//   2. Обход архивов известных паковых каналов (/api/video/person/<authorId>/);
//   3. Еженедельный мост Twitch socialMedias → ext_channels (platform = 'rutube');
//   4. Подхват прямых ссылок из Telegram-моста (extraRefs из twitch_kv);
//   5. Жёсткий отсев телепередачи НТВ и шума (src/rutube/filter.js).

import { MAX_TRIES } from '../twitch/store.js';
import { collectTwitchExternalRefs } from '../video/bridge.js';
import {
	channelVideos, getVideoDetails, parseRutubeChannelUrl,
	resolveRutubeChannel, searchVideos,
} from './api.js';
import { shouldSkipRutubeVideo } from './filter.js';

const sleep = ms => new Promise(res => setTimeout(res, ms));

export const RUTUBE_SEARCH_QUERIES = [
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
	'сишечка',
];

export const RUTUBE_DEEP_SEARCH_QUERIES = [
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
];

/** Мост Twitch → Rutube: ссылки rutube.ru/channel/<id> из профилей Twitch-стримеров. */
export async function bridgeTwitchToRutube(twitchLogins, knownChannelIds, knownLogins, { checkedCache = null, force = false } = {}) {
	const res = await collectTwitchExternalRefs(twitchLogins, knownLogins, {
		checkedCache,
		force,
		hostPattern: '(?:www\\.)?rutube\\.ru\\/channel\\/',
		parseUrl: parseRutubeChannelUrl,
	});

	const channels = [];
	const seenIds = new Set([...knownChannelIds].map(String));
	for (const ref of res.refs) {
		if (seenIds.has(ref.channelId)) continue;
		try {
			const resolved = await resolveRutubeChannel(ref);
			if (!resolved || seenIds.has(resolved.channelId)) continue;
			seenIds.add(resolved.channelId);
			channels.push({
				channelId: resolved.channelId,
				title: resolved.title,
				twitchLogin: ref.twitchLogin,
				source: 'twitch',
			});
		} catch {
			// сбой на одном канале не тормозит мост
		}
		await sleep(120);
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
 * Найти кандидатов Rutube для сканирования.
 *
 * @param {{
 *   days?: number,
 *   backfill?: boolean,
 *   known?: Map<string, object>,
 *   channels?: Array<object>,
 *   channelYield?: Map<string, { scanned: number, withPacks: number }>,
 *   extraRefs?: Array<{ id: string, sigameHint?: boolean, source?: string }>,
 *   rescan?: boolean,
 *   wave?: number,
 *   deep?: boolean,
 * }} [opts]
 */
export async function discover({
	days = 30,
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
	const createdFilter = fullHistory ? '' : (days <= 7 ? 'week' : (days <= 31 ? 'month' : ''));

	const queries = (fullHistory && waveDepth >= 2)
		? [...RUTUBE_SEARCH_QUERIES, ...RUTUBE_DEEP_SEARCH_QUERIES]
		: RUTUBE_SEARCH_QUERIES;
	const searchPages = fullHistory ? Math.min(6, 2 + waveDepth) : 2;

	const stats = {
		searchQueries: queries.length,
		searchRaw: 0,
		channelsChecked: 0,
		channelRaw: 0,
		bridgeRefs: 0,
		errors: [],
	};
	const skipped = { seen: 0, failed: 0, short: 0, live: 0, noise: 0 };

	const discoveredChannels = new Map();
	const candidates = new Map(); // vodId → { video, source }

	const addCandidate = (v, source, { requireTitleMatch = true } = {}) => {
		if (!v || !v.vodId) return;
		const chk = shouldSkipRutubeVideo(v, { requireTitleMatch });
		if (chk.skip) {
			if (chk.reason?.includes('короче')) skipped.short++;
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

	// 1. Поиск по запросам
	for (const q of queries) {
		try {
			const list = await searchVideos(q, {
				maxPages: searchPages,
				duration: 'over_20',
				created: createdFilter,
				since,
			});
			stats.searchRaw += list.length;
			for (const v of list) addCandidate(v, `search:${q}`);
		} catch (e) {
			if (stats.errors.length < 15) stats.errors.push(`поиск «${q}»: ${e.message}`);
		}
	}

	// 2. Прямые ссылки из Telegram-моста (если есть)
	for (const ref of extraRefs) {
		const id = String(ref?.id || '').replace(/^rt:/, '').trim().toLowerCase();
		if (!/^[0-9a-f]{32}$/.test(id)) continue;
		const vodId = `rt:${id}`;
		if (candidates.has(vodId)) continue;
		const prev = known.get(vodId);
		if (prev && !rescan && (prev.status !== 'error' || Number(prev.tries || 0) >= MAX_TRIES)) continue;
		try {
			const det = await getVideoDetails(id);
			if (det.video && !det.gone) {
				stats.bridgeRefs++;
				addCandidate(det.video, ref.source || 'telegram', { requireTitleMatch: !ref.sigameHint });
			}
		} catch (e) {
			if (stats.errors.length < 15) stats.errors.push(`tg ${id}: ${e.message}`);
		}
	}

	// 3. Обход известных каналов Rutube
	const channelPool = new Map();
	for (const ch of channels) {
		const id = String(ch.channel_id || '').trim();
		if (!/^\d+$/.test(id)) continue;
		channelPool.set(id, {
			channelId: id,
			lastCheckedAt: Number(ch.last_checked_at || 0),
			fromTwitch: ch.source === 'twitch' || Boolean(ch.twitch_login),
		});
	}
	for (const [id] of discoveredChannels) {
		if (/^\d+$/.test(id) && !channelPool.has(id)) {
			channelPool.set(id, { channelId: id, lastCheckedAt: 0, fromTwitch: false });
		}
	}

	const channelBatchLimit = fullHistory ? (waveDepth === 1 ? 40 : 80) : 25;
	const channelMaxPages = fullHistory ? (waveDepth === 1 ? 3 : 6) : 1;
	const orderedChannels = [...channelPool.values()].sort((a, b) => {
		const aNever = a.lastCheckedAt === 0 ? 1 : 0;
		const bNever = b.lastCheckedAt === 0 ? 1 : 0;
		if (aNever !== bNever) return bNever - aNever;
		if (a.fromTwitch !== b.fromTwitch) return a.fromTwitch ? -1 : 1;
		const ya = channelScore(a.channelId, channelYield);
		const yb = channelScore(b.channelId, channelYield);
		if (Math.abs(ya - yb) > 0.15) return yb - ya;
		return a.lastCheckedAt - b.lastCheckedAt;
	}).slice(0, channelBatchLimit);

	const checkedChannelIds = [];
	for (const ch of orderedChannels) {
		try {
			const vids = await channelVideos(ch.channelId, { maxPages: channelMaxPages, since });
			stats.channelsChecked++;
			stats.channelRaw += vids.length;
			checkedChannelIds.push(ch.channelId);
			for (const v of vids) addCandidate(v, 'channel');
		} catch (e) {
			if (stats.errors.length < 15) stats.errors.push(`канал ${ch.channelId}: ${e.message}`);
		}
	}

	// 4. Отсекаем уже просмотренные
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

	const bridgeNote = stats.bridgeRefs > 0 ? `, из Telegram ${stats.bridgeRefs}` : '';
	const summaryLine = `Поиск Rutube: ${stats.searchQueries} запросов (${stats.searchRaw} сырых),`
		+ ` ${stats.channelsChecked} каналов (${stats.channelRaw} видео)${bridgeNote}.`
		+ ` К просмотру ${todo.length}; пропущено: уже смотрели ${skipped.seen}, не дались ${skipped.failed},`
		+ ` <15 мин ${skipped.short}, live ${skipped.live}, шум/НТВ ${skipped.noise}.`;

	return {
		todo,
		discoveredChannels: [...discoveredChannels.values()],
		checkedChannelIds,
		stats,
		skipped,
		summaryLine,
	};
}
