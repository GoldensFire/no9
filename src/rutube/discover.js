// Поиск кандидатов Rutube:
//   1. Поиск по проверенным запросам (/api/search/video/?duration=over_20);
//   2. Обход архивов известных паковых каналов (/api/video/person/<authorId>/);
//   3. Еженедельный мост Twitch socialMedias → ext_channels (platform = 'rutube');
//   4. Подхват прямых ссылок из Telegram-моста (extraRefs из twitch_kv);
//   5. Жёсткий отсев телепередачи НТВ и шума (src/rutube/filter.js).

import { MAX_TRIES } from '../twitch/store.js';
import { collectTwitchExternalRefs } from '../video/bridge.js';
import { pickChannelsFair } from '../video/channels.js';
import { MIN_CONFIRMED_LENGTH_S } from '../video/soft-filter.js';
import {
	channelVideos, getVideoDetails, parseRutubeChannelUrl,
	resolveRutubeChannel, RUTUBE_MIN_LENGTH_S, searchVideos,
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
	// API Rutube возвращает до 100 видео на страницу и игнорирует duration=, поэтому
	// берём 4 страницы в ежедневном режиме (и до 8 на глубоких волнах), чтобы длинные
	// стримы не вытеснялись короткими нарезками.
	const searchPages = fullHistory ? Math.min(8, 3 + waveDepth) : 4;

	const stats = {
		searchQueries: queries.length,
		searchRaw: 0,
		channelsChecked: 0,
		channelRaw: 0,
		bridgeRefs: 0,
		retries: 0,
		errors: [],
	};
	const skipped = { seen: 0, failed: 0, short: 0, live: 0, noise: 0 };

	const discoveredChannels = new Map();
	const candidates = new Map(); // vodId → { video, source }

	const addCandidate = (v, source, { requireTitleMatch = true, allowSoftTitle = false, minLength = RUTUBE_MIN_LENGTH_S } = {}) => {
		if (!v || !v.vodId) return 'invalid';
		const chk = shouldSkipRutubeVideo(v, { requireTitleMatch, allowSoftTitle, minLength });
		if (chk.skip) {
			if (chk.reason?.includes('короче')) skipped.short++;
			else if (chk.reason?.includes('эфир')) skipped.live++;
			else skipped.noise++;
			return chk.reason || 'skip';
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
		return null;
	};

	// 1. Поиск по запросам
	for (const q of queries) {
		try {
			const list = await searchVideos(q, {
				maxPages: searchPages,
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
	const prunedExtraIds = [];
	for (const ref of extraRefs) {
		const rawRefId = String(ref?.id || '').trim();
		const id = rawRefId.replace(/^rt:/, '').trim().toLowerCase();
		if (!/^[0-9a-f]{32}$/.test(id)) {
			if (rawRefId) prunedExtraIds.push(rawRefId);
			continue;
		}
		const vodId = `rt:${id}`;
		if (candidates.has(vodId)) continue;
		const prev = known.get(vodId);
		if (prev && !rescan && (prev.status !== 'error' || Number(prev.tries || 0) >= MAX_TRIES)) continue;
		try {
			const det = await getVideoDetails(id);
			if (det.gone || det.restricted || !det.video) {
				prunedExtraIds.push(rawRefId);
			} else {
				stats.bridgeRefs++;
				const reason = addCandidate(det.video, ref.source || 'telegram', {
					requireTitleMatch: !ref.sigameHint,
					minLength: MIN_CONFIRMED_LENGTH_S,
				});
				if (reason && !reason.includes('эфир')) prunedExtraIds.push(rawRefId);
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
			sigameVideos: Number(ch.sigame_videos || 0),
			fromTwitch: ch.source === 'twitch' || Boolean(ch.twitch_login),
		});
	}
	for (const [id] of discoveredChannels) {
		if (/^\d+$/.test(id) && !channelPool.has(id)) {
			channelPool.set(id, { channelId: id, lastCheckedAt: 0, sigameVideos: 0, fromTwitch: false });
		}
	}

	// Справедливый отбор каналов: новые + 50% приоритетных (Twitch-мост/отдача) + 50% старейших по last_checked_at
	const channelBatchLimit = fullHistory ? (waveDepth === 1 ? 100 : 150) : 80;
	const channelMaxPages = fullHistory ? (waveDepth === 1 ? 3 : 6) : 1;
	const allChannels = [...channelPool.values()];
	const orderedChannels = (fullHistory && waveDepth >= 2)
		? allChannels.sort((a, b) => a.lastCheckedAt - b.lastCheckedAt).slice(0, channelBatchLimit)
		: pickChannelsFair(allChannels, channelBatchLimit, {
			getId: c => c.channelId,
			getLastCheckedAt: c => c.lastCheckedAt,
			comparePriority: (a, b) => {
				if (a.fromTwitch !== b.fromTwitch) return a.fromTwitch ? -1 : 1;
				const ya = channelScore(a.channelId, channelYield);
				const yb = channelScore(b.channelId, channelYield);
				if (Math.abs(ya - yb) > 0.15) return yb - ya;
				return a.lastCheckedAt - b.lastCheckedAt;
			},
			oldestShare: 0.5,
		});

	const checkedChannelIds = [];
	for (const ch of orderedChannels) {
		try {
			const vids = await channelVideos(ch.channelId, { maxPages: channelMaxPages, since });
			stats.channelsChecked++;
			stats.channelRaw += vids.length;
			checkedChannelIds.push(ch.channelId);
			const y = channelYield.get(String(ch.channelId)) || { scanned: 0, withPacks: 0 };
			const confirmed = y.withPacks >= 2 || ch.fromTwitch || ch.sigameVideos >= 2;
			for (const v of vids) {
				addCandidate(v, 'channel', {
					requireTitleMatch: true,
					allowSoftTitle: confirmed,
					minLength: confirmed ? MIN_CONFIRMED_LENGTH_S : RUTUBE_MIN_LENGTH_S,
				});
			}
		} catch (e) {
			if (stats.errors.length < 15) stats.errors.push(`канал ${ch.channelId}: ${e.message}`);
		}
	}

	// 3.5 Прямая очередь добора error-записей (tries < MAX_TRIES), независимо от окна days и среза каналов
	const retryRows = [];
	for (const row of known.values()) {
		if (row.status !== 'error' || Number(row.tries || 0) >= MAX_TRIES) continue;
		if (candidates.has(row.vod_id)) continue;
		retryRows.push(row);
	}
	retryRows.sort((a, b) => Number(b.signs || 0) - Number(a.signs || 0) || Number(a.tries || 0) - Number(b.tries || 0) || Number(b.published_at || 0) - Number(a.published_at || 0));
	for (const row of retryRows) {
		const rawId = String(row.vod_id || '').replace(/^rt:/, '').toLowerCase();
		if (!/^[0-9a-f]{32}$/.test(rawId)) continue;
		candidates.set(row.vod_id, {
			video: {
				vodId: row.vod_id,
				id: rawId,
				channelId: String(row.channel_id || ''),
				channelTitle: row.channel_title || '',
				title: row.title || '',
				publishedAt: Number(row.published_at || 0),
				length: Number(row.length_s || 0),
				embedUrl: row.embed_url || null,
			},
			source: 'retry',
			isRetry: true,
			retrySigns: Number(row.signs || 0),
		});
		stats.retries++;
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
		const aHot = a.isRetry && a.retrySigns >= 5 ? 1 : 0;
		const bHot = b.isRetry && b.retrySigns >= 5 ? 1 : 0;
		if (aHot !== bHot) return bHot - aHot;
		const ya = channelScore(a.video.channelId, channelYield);
		const yb = channelScore(b.video.channelId, channelYield);
		if (Math.abs(ya - yb) > 0.25) return yb - ya;
		return (b.video.publishedAt || 0) - (a.video.publishedAt || 0);
	});

	const bridgeNote = stats.bridgeRefs > 0 ? `, из Telegram ${stats.bridgeRefs}` : '';
	const retryNote = stats.retries > 0 ? `, добор ошибок ${stats.retries}` : '';
	const summaryLine = `Поиск Rutube: ${stats.searchQueries} запросов (${stats.searchRaw} сырых),`
		+ ` ${stats.channelsChecked} каналов (${stats.channelRaw} видео)${bridgeNote}${retryNote}.`
		+ ` К просмотру ${todo.length}; пропущено: уже смотрели ${skipped.seen}, не дались ${skipped.failed},`
		+ ` <15 мин ${skipped.short}, live ${skipped.live}, шум/НТВ ${skipped.noise}.`;

	return {
		todo,
		discoveredChannels: [...discoveredChannels.values()],
		checkedChannelIds,
		prunedExtraIds,
		channelsTotal: allChannels.length,
		maxWave: 4,
		stats,
		skipped,
		summaryLine,
	};
}
