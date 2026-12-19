// Поиск кандидатов VK Видео Live:
//   1. Категория SIGame (0073f9d5-cc49-4a92-b93f-6d6ce6f233eb) — без требования ключевых слов в заголовке
//      (50,7% записей категории имеют нейтральные названия);
//   2. Клипы и живые стримы категории — подхват новых каналов;
//   3. История известных каналов (ext_channels) — ловит SIGame-записи под чужими категориями;
//   4. Еженедельный мост Twitch socialMedias → ext_channels (platform = 'vklive').

import { isSigame, isSvoyakShow, SIGAME_TITLE_RE } from '../twitch/plan.js';
import { MAX_TRIES } from '../twitch/store.js';
import { collectTwitchExternalRefs } from '../video/bridge.js';
import { pickChannelsFair } from '../video/channels.js';
import {
	categoryClips, categoryLiveStreams, categoryRecords, channelRecords,
	getRecordDetails, parseVkliveBlogUrl, parseVkliveRecordRef, VKLIVE_MIN_LENGTH_S,
} from './api.js';

const sleep = ms => new Promise(res => setTimeout(res, ms));

/** Мост Twitch → VK Видео Live: ссылки live.vkvideo.ru / live.vkplay.ru из профилей Twitch-стримеров. */
export async function bridgeTwitchToVklive(twitchLogins, knownChannelIds, knownLogins, { checkedCache = null, force = false } = {}) {
	const res = await collectTwitchExternalRefs(twitchLogins, knownLogins, {
		checkedCache,
		force,
		hostPattern: '(?:live\\.(?:vkvideo|vkplay)\\.ru|vkplay\\.live)\\/',
		parseUrl: parseVkliveBlogUrl,
	});

	const channels = [];
	const seenLower = new Set([...knownChannelIds].map(id => String(id).toLowerCase()));
	for (const ref of res.refs) {
		const lower = ref.blogUrl.toLowerCase();
		if (seenLower.has(lower)) continue;
		seenLower.add(lower);
		try {
			// Проверяем, что канал живой и публичный (не 404/опечатка), и сразу узнаём отображаемое имя
			const recs = await channelRecords(ref.blogUrl, { maxPages: 1 });
			const title = recs[0]?.channelTitle || ref.blogUrl;
			channels.push({
				channelId: ref.blogUrl,
				title,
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
	const st = channelYield.get(channelId);
	if (!st || st.scanned === 0) return 0.5;
	return (st.withPacks + 0.5) / (st.scanned + 1);
}

/**
 * Найти записи VK Видео Live для сканирования.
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

	const stats = {
		categoryRecords: 0,
		clipsChannels: 0,
		liveChannels: 0,
		channelsChecked: 0,
		channelRecordsRaw: 0,
		retries: 0,
		errors: [],
	};
	const skipped = { seen: 0, failed: 0, short: 0, restricted: 0, processing: 0, notSigame: 0 };

	const discoveredChannels = new Map(); // lower(blogUrl) → { channelId, title, source }
	const rememberChannel = (channelId, title, source) => {
		const id = String(channelId || '').trim();
		if (!id) return;
		const key = id.toLowerCase();
		if (!discoveredChannels.has(key)) {
			discoveredChannels.set(key, { channelId: id, title: title || id, source });
		}
	};

	const candidates = new Map(); // vodId → { video, source, priority }
	const addCandidate = (v, source, fromCategory = false) => {
		if (!v || !v.vodId) return 'invalid';
		if (v.isHidden || !v.hasAccess) {
			skipped.restricted++;
			return 'restricted';
		}
		if (v.processState && v.processState !== 'done' && v.processState !== 'ready') {
			skipped.processing++;
			return 'processing';
		}
		if (!v.length || v.length < VKLIVE_MIN_LENGTH_S) {
			skipped.short++;
			return 'short';
		}
		const inCategory = fromCategory || isSigame(v.category);
		if (!inCategory) {
			if (!SIGAME_TITLE_RE.test(v.title) || isSvoyakShow({ title: v.title, game: v.category })) {
				skipped.notSigame++;
				return 'notSigame';
			}
		}
		const prev = candidates.get(v.vodId);
		if (!prev) {
			candidates.set(v.vodId, { video: v, source, inCategory });
		} else {
			if (inCategory && !prev.inCategory) {
				prev.inCategory = true;
				prev.source = `${source}+${prev.source}`;
			}
		}
		return null;
	};

	// 1. Все VOD категории SIGame
	try {
		const maxPages = fullHistory ? (waveDepth === 1 ? 40 : waveDepth === 2 ? 60 : 100) : 4;
		const recs = await categoryRecords({ maxPages, since });
		stats.categoryRecords = recs.length;
		for (const v of recs) {
			rememberChannel(v.channelId, v.channelTitle, 'category');
			addCandidate(v, 'category', true);
		}
	} catch (e) {
		stats.errors.push(`категория SIGame: ${e.message}`);
	}

	// 2. Клипы и живые стримы категории — ловим новые каналы до появления их VOD в категории
	try {
		const clips = await categoryClips();
		stats.clipsChannels = clips.length;
		for (const c of clips) rememberChannel(c.channelId, c.title, 'clip');
	} catch (e) {
		stats.errors.push(`клипы SIGame: ${e.message}`);
	}
	try {
		const live = await categoryLiveStreams();
		stats.liveChannels = live.length;
		for (const c of live) rememberChannel(c.channelId, c.title, 'live');
	} catch (e) {
		stats.errors.push(`живые стримы SIGame: ${e.message}`);
	}

	// 2.5 Прямые ссылки из Telegram-моста
	const prunedExtraIds = [];
	for (const ref of extraRefs) {
		const rawRefId = String(ref?.id || '').trim();
		const parsed = parseVkliveRecordRef(rawRefId);
		if (!parsed) {
			if (rawRefId) prunedExtraIds.push(rawRefId);
			continue;
		}
		if (candidates.has(parsed.vodId)) continue;
		const prev = known.get(parsed.vodId);
		if (prev && !rescan && (prev.status !== 'error' || Number(prev.tries || 0) >= MAX_TRIES)) continue;
		try {
			const det = await getRecordDetails(parsed.blogUrl, parsed.recordId);
			if (det.gone || det.restricted || !det.record) {
				prunedExtraIds.push(rawRefId);
			} else {
				rememberChannel(det.record.channelId, det.record.channelTitle, 'telegram');
				const reason = addCandidate(det.record, ref.source || 'telegram', Boolean(ref.sigameHint));
				if (reason && reason !== 'processing') prunedExtraIds.push(rawRefId);
			}
		} catch (e) {
			if (stats.errors.length < 10) stats.errors.push(`tg ${parsed.vodId}: ${e.message}`);
		}
		await sleep(100);
	}

	// 3. Обход истории каналов (известные ext_channels + свежие из категории/клипов/эфира)
	const channelPool = new Map();
	for (const ch of channels) {
		const id = String(ch.channel_id || '').trim();
		if (!id) continue;
		channelPool.set(id.toLowerCase(), {
			channelId: id,
			lastCheckedAt: Number(ch.last_checked_at || 0),
			sigameVideos: Number(ch.sigame_videos || 0),
		});
	}
	for (const [k, ch] of discoveredChannels) {
		if (!channelPool.has(k)) {
			channelPool.set(k, { channelId: ch.channelId, lastCheckedAt: 0, sigameVideos: 0 });
		}
	}

	// Справедливый отбор каналов: новые + 50% высокоотдачных + 50% старейших по last_checked_at (без голодания)
	const channelBatchLimit = fullHistory ? (waveDepth === 1 ? 120 : 250) : 80;
	const channelMaxPages = fullHistory ? (waveDepth === 1 ? 3 : waveDepth === 2 ? 8 : 15) : 1;
	const allChannels = [...channelPool.values()];
	const orderedChannels = (fullHistory && waveDepth >= 2)
		? allChannels.sort((a, b) => a.lastCheckedAt - b.lastCheckedAt).slice(0, channelBatchLimit)
		: pickChannelsFair(allChannels, channelBatchLimit, {
			getId: c => c.channelId.toLowerCase(),
			getLastCheckedAt: c => c.lastCheckedAt,
			comparePriority: (a, b) => {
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
			const recs = await channelRecords(ch.channelId, { maxPages: channelMaxPages, since: channelCutoff });
			stats.channelsChecked++;
			stats.channelRecordsRaw += recs.length;
			checkedChannelIds.push(ch.channelId);
			for (const v of recs) addCandidate(v, 'channel', false);
		} catch (e) {
			if (stats.errors.length < 10) stats.errors.push(`канал ${ch.channelId}: ${e.message}`);
		}
		await sleep(100);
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
		const ref = parseVkliveRecordRef(row.vod_id);
		if (!ref) continue;
		const retrySigns = Number(row.signs || 0);
		candidates.set(row.vod_id, {
			video: {
				vodId: ref.vodId,
				id: `${ref.blogUrl}/${ref.recordId}`,
				recordId: ref.recordId,
				channelId: row.channel_id || ref.blogUrl,
				channelTitle: row.channel_title || row.channel_id || ref.blogUrl,
				title: row.title || '',
				publishedAt: Number(row.published_at || 0),
				length: Number(row.length_s || 0),
				category: '',
				embedUrl: row.embed_url || null,
			},
			source: 'retry',
			inCategory: retrySigns >= 5,
			isRetry: true,
			retrySigns,
		});
		stats.retries++;
	}

	// 4. Отсекаем уже просмотренные (кроме --rescan и ошибок с tries < MAX_TRIES)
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

	// Порядок очереди: категория SIGame и подтверждённые retry выше прочих, свежие и высокоотдачные каналы первыми
	todo.sort((a, b) => {
		if (a.inCategory !== b.inCategory) return a.inCategory ? -1 : 1;
		const ya = channelScore(a.video.channelId, channelYield);
		const yb = channelScore(b.video.channelId, channelYield);
		if (Math.abs(ya - yb) > 0.25) return yb - ya;
		return (b.video.publishedAt || 0) - (a.video.publishedAt || 0);
	});

	const retryNote = stats.retries > 0 ? `, добор ошибок ${stats.retries}` : '';
	const summaryLine = `Поиск VK Видео Live: категория ${stats.categoryRecords} VOD, клипы ${stats.clipsChannels}, эфир ${stats.liveChannels},`
		+ ` проверено ${stats.channelsChecked} каналов (${stats.channelRecordsRaw} записей)${retryNote}.`
		+ ` К просмотру ${todo.length}; пропущено: уже смотрели ${skipped.seen}, не дались ${skipped.failed},`
		+ ` <15 мин ${skipped.short}, закрытые ${skipped.restricted}, в обработке ${skipped.processing}, не SIGame ${skipped.notSigame}.`;

	const maxWave = Math.max(3, Math.ceil(channelPool.size / 250) + 2);
	return {
		todo,
		discoveredChannels: [...discoveredChannels.values()],
		checkedChannelIds,
		prunedExtraIds,
		channelsTotal: channelPool.size,
		maxWave,
		stats,
		skipped,
		summaryLine,
	};
}
