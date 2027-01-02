// Какие записи сегодня смотреть.
//
// Источники (twitch-streams.md, 6.2; twitch-coverage-and-youtube.md):
//   - категория SIGame на Twitch — архивы, вечные хайлайты и загрузки ≥ 10 мин;
//   - каналы, пойманные живым поллером Worker'а (twitch_seen_channels и
//     twitch_seen_windows, cf/src/twitch-live.js) — категория SIGame и RU
//     Just Chatting по заголовку/тегам, видит даже мелкие каналы;
//   - поиск VOD по ключевым словам через GQL searchFor — находит стримы,
//     где категорию SIGame не ставили вообще (Just Chatting и др.);
//   - клипы категории SIGame за последнюю неделю (1 GQL-запрос) — страховка
//     от коротких переключений категории;
//   - со-стримеры из @упоминаний в заголовках подтверждённых SIGame-записей;
//   - каналы, где SIGame уже находилась раньше (из twitch_vods с signs >= 5);
//   - SullyGnome — только как аварийный фоллбэк (--all/--days, пустая
//     twitch_seen_channels или live-поллер молчит дольше 12 часов).
//
// Записи каналов приходят сразу с главами, поэтому где внутри записи SIGame,
// видно без отдельных запросов (plan.js). Сбой источника задачу не роняет:
// идём по тому, что есть, а сбой попадает в итог.

import { PLAN_VERSION, windowsOf } from './plan.js';
import { MAX_TRIES } from './store.js';
import { sigameChannels } from './sullygnome.js';
import { categoryClips, categoryVideos, channelVideos, searchVideos, videosById } from './twitch.js';

/** Потолок probe-записей за один запуск, чтобы всплеск по слову «свояк» не вытеснил записи с категорией. */
const MAX_PROBE_PER_RUN = 50;

/** Если live-поллер не обновлял twitch_seen_channels дольше 12 ч — включается фоллбэк SullyGnome. */
const LIVE_STALE_MS = 12 * 3600e3;

/** Запас вокруг живого окна Just Chatting (10 мин — шаг cron поллера). */
const LIVE_WINDOW_PAD_S = 600;

const MENTION_RE = /(?:^|[^a-zA-Z0-9_])@([a-zA-Z0-9_]{3,25})(?![a-zA-Z0-9_])/g;

function extractMentions(titles) {
	const out = new Set();
	for (const t of titles) {
		if (!t || !String(t).includes('@')) continue;
		for (const m of String(t).matchAll(MENTION_RE)) out.add(m[1].toLowerCase());
	}
	return [...out];
}

function liveWindowsFor(video, seenWindowsMap) {
	if (!seenWindowsMap?.size || !video.createdAt || !video.length) return null;
	const list = seenWindowsMap.get(String(video.channel || '').toLowerCase());
	if (!list?.length) return null;
	const start = video.createdAt;
	const end = video.createdAt + video.length * 1000;
	const out = [];
	for (const w of list) {
		if (w.lastSeen < start || w.firstSeen > end) continue;
		const from = Math.max(0, (w.firstSeen - start) / 1000 - LIVE_WINDOW_PAD_S);
		const to = Math.min(video.length, (w.lastSeen - start) / 1000 + LIVE_WINDOW_PAD_S);
		if (to > from) out.push([from, to]);
	}
	return out.length ? out : null;
}

/**
 * @param {{sullyDays: number, forceSully?: boolean, since: number, known: Map, knownChannels: string[], knownTitles?: string[], seenChannels?: string[], seenLatestAt?: number, seenWindows?: Map, rescan?: boolean}} o
 */
export async function discover(o) {
	const stats = { category: 0, sully: 0, sullyReason: null, live: 0, search: 0, searchError: null, clips: 0, mentions: 0, retries: 0, momentsMissing: 0, momentsRecovered: 0, channels: 0, videos: 0, errors: [] };
	const seen = new Map(); // номер → { video, sources: Set }
	const add = (list, source) => {
		for (const v of list) {
			if (!v) continue;
			const e = seen.get(v.id);
			if (e) {
				e.sources.add(source);
				if (e.video.momentsMissing && !v.momentsMissing) e.video = v;
			} else {
				seen.set(v.id, { video: v, sources: new Set([source]) });
			}
		}
	};

	let category = [];
	try {
		category = await categoryVideos();
		stats.category = category.length;
		add(category, 'category');
	} catch (e) {
		stats.errors.push(`категория SIGame: ${e.message}`);
	}

	const live = (o.seenChannels || []).map(c => String(c || '').toLowerCase()).filter(Boolean);
	stats.live = live.length;

	let sullyReason = null;
	if (o.forceSully) sullyReason = 'флаг --all/--days';
	else if (!live.length) sullyReason = 'нет данных live-поллера';
	else if (!o.seenLatestAt || Date.now() - o.seenLatestAt > LIVE_STALE_MS) sullyReason = 'live-поллер молчит >12 ч';
	stats.sullyReason = sullyReason;

	let sully = [];
	if (sullyReason) {
		try {
			sully = await sigameChannels(o.sullyDays);
			stats.sully = sully.length;
		} catch (e) {
			stats.errors.push(`SullyGnome: ${e.message}`);
		}
	}

	// GQL searchFor закрыт Twitch через IntegrityCheckFailed (18.12.2026) — не тратим 14 битых запросов по умолчанию
	let search = [];
	if (o.enableSearch || process.env.TWITCH_GQL_SEARCH === '1') {
		try {
			search = await searchVideos(undefined, { since: o.since });
			stats.search = search.length;
		} catch (e) {
			stats.searchError = e.code === 'IntegrityCheckFailed' ? 'IntegrityCheckFailed' : e.message;
			stats.errors.push(`поиск VOD: ${e.message}`);
		}
	}

	const isDeep = Boolean(o.deep || (o.wave || 1) >= 2);
	let clips = { channels: [], videoIds: [] };
	try {
		const recent = await categoryClips(isDeep ? 'LAST_MONTH' : 'LAST_WEEK', { maxPages: isDeep ? 2 : 1 });
		const chSet = new Set(recent.channels);
		const vidSet = new Set(recent.videoIds);
		if (isDeep) {
			const allTime = await categoryClips('ALL_TIME', { maxPages: 4 });
			for (const c of allTime.channels) chSet.add(c);
			for (const id of allTime.videoIds) vidSet.add(id);
		}
		clips = { channels: [...chSet], videoIds: [...vidSet] };
		stats.clips = clips.channels.length;
	} catch (e) {
		stats.errors.push(`клипы SIGame: ${e.message}`);
	}

	const mentions = extractMentions([
		...(o.knownTitles || []),
		...category.map(v => v.title),
		...search.map(v => v.title),
	]);
	stats.mentions = mentions.length;

	const fromSully = new Set(sully.map(c => c.toLowerCase()));
	const fromLive = new Set(live);
	const fromClips = new Set(clips.channels);
	const fromMentions = new Set(mentions);
	const fromSearch = new Set(search.map(v => v.channel.toLowerCase()).filter(Boolean));
	const channels = [...new Set([
		...sully,
		...live,
		...clips.channels,
		...o.knownChannels,
		...category.map(v => v.channel),
		...search.map(v => v.channel),
		...mentions,
	].map(c => String(c || '').toLowerCase()))].filter(Boolean);
	stats.channels = channels.length;

	try {
		const list = await channelVideos(channels, { deep: isDeep });
		stats.videos = list.length;
		for (const v of list) {
			const ch = v.channel.toLowerCase();
			let tagged = false;
			if (fromSully.has(ch)) { add([v], 'sully'); tagged = true; }
			if (fromLive.has(ch)) { add([v], 'live'); tagged = true; }
			if (fromClips.has(ch)) { add([v], 'clips'); tagged = true; }
			if (!tagged) {
				if (fromSearch.has(ch)) add([v], 'search');
				else if (fromMentions.has(ch)) add([v], 'mention');
				else add([v], 'channel');
			}
		}
	} catch (e) {
		stats.errors.push(`записи каналов: ${e.message}`);
	}

	// Записи из поиска, которые уже пришли с главами из category/channelVideos,
	// просто помечаем источником 'search'; для остальных добираем главы через videosById.
	const missingSearch = [];
	for (const v of search) {
		const e = seen.get(v.id);
		if (e) e.sources.add('search');
		else missingSearch.push(v);
	}
	if (missingSearch.length) {
		try {
			const full = await videosById(missingSearch.map(v => v.id));
			full.forEach((v, i) => add([v || missingSearch[i]], 'search'));
		} catch (e) {
			stats.errors.push(`главы из поиска: ${e.message}`);
			add(missingSearch, 'search');
		}
	}

	// Записи, привязанные к клипам категории SIGame, если не попали через каналы
	const missingClipIds = [];
	for (const id of clips.videoIds) {
		const e = seen.get(id);
		if (e) e.sources.add('clips');
		else missingClipIds.push(id);
	}
	if (missingClipIds.length) {
		try {
			const full = await videosById(missingClipIds);
			add(full.filter(Boolean), 'clips');
		} catch (e) {
			stats.errors.push(`записи из клипов: ${e.message}`);
		}
	}

	// Прямая очередь добора:
	//   1) error-записи (tries < MAX_TRIES);
	//   2) записи за окно since со статусом done без актуального plan_key (в т.ч. plan_key IS NULL, 0 паков);
	//   3) прямые ссылки на Twitch VOD из Telegram-моста (extraVodIds).
	const retryIds = [];
	const staleDoneRows = [];
	for (const [id, row] of o.known || []) {
		if (seen.has(id)) continue;
		if (row.status === 'error' && Number(row.tries || 0) < MAX_TRIES) {
			retryIds.push(id);
		} else if (
			!o.rescan
			&& row.status === 'done'
			&& Number(row.has_packs || 0) === 0
			&& !String(row.plan_key || '').startsWith(`${PLAN_VERSION}/`)
			&& (!row.created_at || Number(row.created_at) >= o.since)
		) {
			staleDoneRows.push(row);
		}
	}
	staleDoneRows.sort((a, b) => Number(b.signs || 0) - Number(a.signs || 0) || Number(b.created_at || 0) - Number(a.created_at || 0));
	const staleIds = staleDoneRows.slice(0, 50).map(r => String(r.vod_id));
	const tgVodIds = [...new Set((o.extraVodIds || []).map(x => String(x?.id ?? x).trim()).filter(id => /^\d+$/.test(id) && !seen.has(id)))];
	const directIds = [...new Set([...retryIds.slice(0, 50), ...staleIds, ...tgVodIds.slice(0, 40)])];
	const tgVodSet = new Set(tgVodIds);
	const staleIdSet = new Set(staleIds);
	const goneRetryIds = [];
	if (directIds.length) {
		stats.retries = directIds.length;
		try {
			const full = await videosById(directIds);
			full.forEach((v, i) => {
				const id = directIds[i];
				if (v) {
					const src = tgVodSet.has(id) ? 'telegram' : (staleIdSet.has(id) ? 'rescan-plan' : 'retry');
					add([v], src);
				} else if (!tgVodSet.has(id)) {
					goneRetryIds.push(id);
				}
			});
		} catch (e) {
			stats.errors.push(`добор ошибок/старых планов: ${e.message}`);
		}
	}

	// Добор глав для свежих VOD, у которых в channelVideos подзапрос moments вернул null (сбой GQL):
	// иначе многоигровая запись с нейтральным заголовком молча отсеется как notSigame.
	const missingMomentsIds = [];
	for (const { video } of seen.values()) {
		if (!video.momentsMissing) continue;
		if (video.type !== 'HIGHLIGHT' && video.createdAt < o.since) continue;
		if (video.status === 'RECORDING') continue;
		const row = o.rescan ? null : o.known?.get(video.id);
		if (row) {
			if (row.status === 'done' && String(row.plan_key || '').startsWith(`${PLAN_VERSION}/`)) continue;
			if (row.status === 'subonly' || row.status === 'gone') continue;
			if (row.status === 'error' && row.tries >= MAX_TRIES) continue;
		}
		missingMomentsIds.push(video.id);
	}
	if (missingMomentsIds.length) {
		const batch = missingMomentsIds.slice(0, 150);
		stats.momentsMissing = missingMomentsIds.length;
		try {
			const full = await videosById(batch, { chunkSize: 8 });
			for (const v of full) {
				if (!v || v.momentsMissing) continue;
				const e = seen.get(v.id);
				if (e) {
					e.video = v;
					stats.momentsRecovered++;
				}
			}
		} catch (e) {
			stats.errors.push(`добор глав moments: ${e.message}`);
		}
	}

	const allTodo = [];
	const skipped = { old: 0, notSigame: 0, recording: 0, seen: 0, subonly: 0, gone: 0, failed: 0, probeCap: 0 };
	for (const { video, sources } of seen.values()) {
		if (video.type !== 'HIGHLIGHT' && video.createdAt < o.since) { skipped.old++; continue; }
		const lw = liveWindowsFor(video, o.seenWindows);
		if (lw) video.liveWindows = lw;
		const plan = windowsOf(video);
		if (!plan.mode) { skipped.notSigame++; continue; }
		if (video.status === 'RECORDING') { skipped.recording++; continue; }
		const row = o.rescan ? null : o.known.get(video.id);
		if (row) {
			if (row.status === 'done' && String(row.plan_key || '').startsWith(`${PLAN_VERSION}/`)) { skipped.seen++; continue; }
			if (row.status === 'subonly') { skipped.subonly++; continue; }
			if (row.status === 'gone') { skipped.gone++; continue; }
			if (row.status === 'error' && row.tries >= MAX_TRIES) { skipped.failed++; continue; }
		}
		allTodo.push({ video, plan, source: [...sources].sort().join('+') });
	}
	// Сначала точные записи (главы/категория SIGame), потом probe; внутри группы — старые первыми
	const rank = item => (item.plan.mode === 'probe' ? 1 : 0);
	allTodo.sort((a, b) => rank(a) - rank(b) || a.video.createdAt - b.video.createdAt);

	const todo = [];
	let probes = 0;
	for (const item of allTodo) {
		if (item.plan.mode === 'probe' && !o.noProbeCap) {
			if (probes >= MAX_PROBE_PER_RUN) { skipped.probeCap++; continue; }
			probes++;
		}
		todo.push(item);
	}
	return { todo, stats, skipped, goneRetryIds };
}
