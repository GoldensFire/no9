// Поиск кандидатов YouTube для сканера Gemini:
//   1. Поиск свежих роликов по 9 проверенным запросам (searchVideos);
//   2. Обход известных SIGame YouTube-каналов из youtube_channels (channelUploads);
//   3. Еженедельный мост Twitch → YouTube по socialMedias подтверждённых
//      SIGame-стримеров из twitch_vods (одной пачкой Twitch GQL + resolveChannels).

import { gqlBatch } from '../twitch/twitch.js';
import { SIGAME_TITLE_RE } from '../twitch/plan.js';
import { MAX_TRIES } from '../twitch/store.js';
import { pickChannelsFair } from '../video/channels.js';
import { CHANNEL_PLAYLIST_SOFT_RE, isSoftSigameTitle, isStrongPackTitle, MIN_CONFIRMED_LENGTH_S } from '../video/soft-filter.js';
import { apiMode, channelPlaylists, channelUploads, isDataQuotaHit, parseYoutubeChannelRef, playlistVideos, resolveChannels, searchPlaylists, searchVideos, videosById } from './api.js';
import { MIN_LENGTH_S, PLAN_VERSION, shouldSkipPreview, shouldSkipVideo } from './plan.js';

/** 15 проверенных запросов (RU + UK + EN). */
export const SEARCH_QUERIES = [
	'sigame',
	'сигейм',
	'си гейм',
	'сигаме',
	'своя игра пак',
	'своя игра sigame',
	'своя игра запись стрима',
	'своя игра стрим',
	'своя игра twitch',
	'своя игра твич',
	'своя игра солянка',
	'своя гра',
	'своя гра пак',
	'sigame stream',
	'sigame pack',
];

export const PLAYLIST_SEARCH_QUERIES = [
	'своя игра sigame',
	'sigame',
	'сигейм',
	'си гейм',
	'своя игра',
	'сишечка',
	'свояк',
	'своя игра стрим',
	'своя игра пак',
	'своя игра солянка',
	'своя игра аниме',
	'своя игра музыка',
	'своя игра кино',
	'своя игра твич',
	'своя игра twitch',
	'своя гра',
];

/** Дополнительные запросы для глубоких волн бесконечного обхода (wave >= 2, через бесплатный InnerTube). */
export const DEEP_SEARCH_QUERIES = [
	'своя игра',
	'сишечка',
	'сисигейм',
	'си гаме',
	'свояк игра',
	'своячок',
	'сигейм пак',
	'своя гра стрім',
	'sigame vod',
	'сионлайн',
	'si online',
	'своя игра аниме',
	'своя игра игры',
	'своя игра музыка',
	'своя игра кино',
	'своя игра мемы',
	'своя игра с друзьями',
	'своя игра 2026',
	'своя игра 2025',
	'своя игра 2024',
	'своя игра 2023',
	'своя игра 2022',
	'своя игра 2021',
];

/** Старые подтверждённые SIGame-видео (yt-v1/yt-v2 до planDrillDown) без найденного пака нужно допроверить на yt-v3. */
function isStaleYoutubePlan(row) {
	if (!row || row.status !== 'done') return false;
	if (Number(row.has_packs || 0) > 0) return false;
	if (Number(row.signs || 0) < 5) return false;
	const pk = String(row.plan_key || '');
	return pk.startsWith('yt-') && !pk.startsWith(`${PLAN_VERSION}/`);
}

/** Вытащить все http(s)-ссылки и голые youtube.com/... из свободного текста (описание канала или панели Twitch). */
function extractUrls(text) {
	if (!text) return [];
	const matches = String(text).match(/(?:https?:\/\/|(?:www\.|m\.)?youtube\.com\/)[^\s<>"')\]]+/gi) || [];
	return matches.map(u => u.replace(/[.,;:!?]+$/, ''));
}

/** Срок кэша для логинов Twitch, у которых не нашлось YouTube-канала: 60 дн при полном чтении, 30 дн при обходе без socialMedias. */
const BRIDGE_FULL_TTL_MS = 60 * 864e5;
const BRIDGE_PARTIAL_TTL_MS = 30 * 864e5;

/**
 * Мост Twitch → YouTube: вытащить ссылки на YouTube-каналы из socialMedias,
 * панелей и описания подтверждённых SIGame-стримеров Twitch и отрезолвить новые в UC... ID.
 * На облачных IP Twitch закрывает socialMedias ошибкой IntegrityCheckFailed,
 * но панели и описание в том же GQL-ответе продолжают приходить.
 *
 * Кэш `checkedCache` ({ full: { login: ts }, partial: { login: ts } }) не даёт
 * каждый раз спамить одни и те же логины с облачного IP; при запуске с домашнего ПК
 * (где socialMedias открыты) `partial`-логины автоматически допроверяются полностью.
 *
 * @param {string[]} twitchLogins
 * @param {Set<string>} knownChannelIds уже известные channel_id
 * @param {Set<string>} knownLogins уже привязанные twitch_login
 * @param {{ checkedCache?: { full?: object, partial?: object }, force?: boolean }} [opts]
 */
export async function bridgeTwitchChannels(twitchLogins, knownChannelIds, knownLogins, { checkedCache = null, force = false } = {}) {
	const now = Date.now();
	const fullMap = { ...(checkedCache?.full || {}) };
	const partialMap = { ...(checkedCache?.partial || {}) };

	// Предварительно отсекаем уже привязанные и недавно полностью проверенные (60 дн).
	// Логины из partial проверяем только если их срок истёк, передан force, или
	// если пробный первый логин показал, что с этого IP socialMedias открыты.
	const unlinked = twitchLogins
		.map(l => String(l || '').toLowerCase())
		.filter(l => l && !knownLogins.has(l));

	const dueAlways = [];
	const partialOnly = [];
	for (const l of unlinked) {
		if (!force && fullMap[l] && now - fullMap[l] < BRIDGE_FULL_TTL_MS) continue;
		if (!force && partialMap[l] && now - partialMap[l] < BRIDGE_PARTIAL_TTL_MS) {
			partialOnly.push(l);
		} else {
			dueAlways.push(l);
		}
	}

	let freshLogins = dueAlways;
	let probedIntegrityBlocked = false;
	if (!force && partialOnly.length > 0 && dueAlways.length === 0) {
		// Пробный запрос на 1 логин: с домашнего ПК socialMedias открыты → допроверим все partialOnly;
		// с облачного IP (IntegrityCheckFailed) сразу выходим без 70+ пустых отказов в логе.
		const probe = await gqlBatch([{
			query: `query($l:String!){ user(login:$l){ login channel{ socialMedias{ name url } } } }`,
			variables: { l: partialOnly[0] },
		}]);
		if (probe[0]?.user?.channel && probe[0].user.channel.socialMedias !== null) {
			freshLogins = partialOnly;
		} else {
			probedIntegrityBlocked = true;
		}
	} else if (!force && partialOnly.length > 0 && dueAlways.length > 0) {
		// Сначала проверим dueAlways; если socialMedias окажутся открыты (домашний ПК), доберём partialOnly ниже
	}

	if (!freshLogins.length) {
		return {
			channels: [],
			checked: 0,
			skippedCached: partialOnly.length,
			integrityBlocked: probedIntegrityBlocked,
			checkedCache: { full: fullMap, partial: partialMap },
		};
	}

	const queryOf = l => ({
		query: `query($l:String!){
			user(login:$l){
				login
				description
				panels{ __typename ... on DefaultPanel { linkURL description } }
				channel{ socialMedias{ name url } }
			}
		}`,
		variables: { l },
	});

	let res = await gqlBatch(freshLogins.map(queryOf));

	const refs = [];
	const seenRef = new Set();
	let usersWithChannel = 0;
	let nullSocialMedias = 0;

	const pushUrl = (rawUrl, login) => {
		const parsed = parseYoutubeChannelRef(rawUrl);
		if (!parsed) return;
		if (parsed.kind === 'id' && knownChannelIds.has(parsed.value)) return;
		const key = `${parsed.kind}:${parsed.value.toLowerCase()}`;
		if (seenRef.has(key)) return;
		seenRef.add(key);
		refs.push({ ...parsed, twitchLogin: login });
	};

	const consume = (rows, loginsList) => {
		for (let i = 0; i < rows.length; i++) {
			const u = rows[i]?.user;
			const login = (u?.login || loginsList[i] || '').toLowerCase();
			if (!login) continue;
			if (u?.channel) {
				usersWithChannel++;
				if (u.channel.socialMedias === null) nullSocialMedias++;
			}
			for (const s of u?.channel?.socialMedias || []) pushUrl(s?.url, login);
			for (const p of u?.panels || []) {
				if (p?.linkURL) pushUrl(p.linkURL, login);
				for (const url of extractUrls(p?.description)) pushUrl(url, login);
			}
			for (const url of extractUrls(u?.description)) pushUrl(url, login);
		}
	};

	consume(res, freshLogins);
	let integrityBlocked = usersWithChannel > 0 && nullSocialMedias >= Math.ceil(usersWithChannel * 0.8);

	// Если запускаемся с домашнего ПК (socialMedias открыты) и были partial-логины с облака — допроверим их сразу!
	let allChecked = [...freshLogins];
	if (!integrityBlocked && !force && partialOnly.length > 0 && freshLogins !== partialOnly) {
		const extraRes = await gqlBatch(partialOnly.map(queryOf));
		consume(extraRes, partialOnly);
		allChecked.push(...partialOnly);
		integrityBlocked = usersWithChannel > 0 && nullSocialMedias >= Math.ceil(usersWithChannel * 0.8);
	}

	const resolved = refs.length ? await resolveChannels(refs) : [];
	const newChannels = resolved.filter(c => !knownChannelIds.has(c.channelId));

	for (const l of allChecked) {
		if (integrityBlocked) {
			partialMap[l] = now;
		} else {
			fullMap[l] = now;
			delete partialMap[l];
		}
	}

	return {
		channels: newChannels,
		checked: allChecked.length,
		skippedCached: integrityBlocked ? partialOnly.length : 0,
		integrityBlocked,
		checkedCache: { full: fullMap, partial: partialMap },
	};
}

/**
 * Найти новые ролики YouTube для сканирования.
 *
 * @param {object} opts
 * @param {number} [opts.days] горизонт поиска в днях (по умолчанию 7; при backfill — без порога)
 * @param {boolean} [opts.backfill] глубокий обход (больше страниц поиска и до 500 видео на паковый канал)
 * @param {Map<string, object>} [opts.known] уже известные видео из youtube_videos
 * @param {Array<object>} [opts.channels] известные каналы из youtube_channels
 * @param {Map<string, { scanned: number, withPacks: number }>} [opts.channelYield] отдача каналов из D1
 * @param {boolean} [opts.rescan] пересматривать уже просмотренные
 * @param {boolean} [opts.preferInnertubeSearch] искать через InnerTube (на домашнем ПК бережёт 100/сут квоту search.list для облака)
 */
export const YOUTUBE_MAX_WAVE = 4;

export async function discover({
	days = 7,
	backfill = false,
	known = new Map(),
	channels = [],
	channelYield = new Map(),
	extraRefs = [],
	extraPlaylists = [],
	rescan = false,
	preferInnertubeSearch = false,
	wave = 1,
	deep = false,
	sessionSkipped = null,
} = {}) {
	const now = Date.now();
	const waveDepth = Math.max(1, Number(wave) || 1);
	const publishedAfter = backfill || deep || days <= 0 ? 0 : now - days * 864e5;
	const channelCutoff = (!backfill && !deep && publishedAfter > 0) ? now - Math.max(days, 14) * 864e5 : 0;
	const baseMode = apiMode();
	// Обход каналов всегда идёт через бесплатный InnerTube browse (не ловит bot-wall даже с облачных IP
	// и позволяет ежедневно обходить 380+ каналов без расхода квоты Data API v3).
	// Поиск при backfill/deep/local тоже идёт через InnerTube, сберегая квоту Data API v3 для videos.list.
	const useInnertubeSearch = preferInnertubeSearch || backfill || deep || baseMode !== 'data-v3' || isDataQuotaHit();
	const useInnertubeChannels = true;
	// В Data API v3 страница поиска = 50 видео (и жёсткий лимит 100 вызовов/сут),
	// а в InnerTube страница = ~20 видео и квоты нет: в локальном и backfill-режимах сразу
	// ищем через InnerTube (8 + 6 стр. на волне 1 и глубже на следующих волнах),
	// а в ежедневном облачном режиме при 403/429 автоматически переключаемся на InnerTube.
	const itDatePages = (backfill || deep)
		? (waveDepth === 1 ? 8 : Math.min(25, 8 + waveDepth * 5))
		: 1;
	const itRelPages = (backfill || deep)
		? (waveDepth === 1 ? 6 : Math.min(20, 6 + waveDepth * 4))
		: 0;
	const datePages = useInnertubeSearch ? itDatePages : (backfill ? 3 : 1);
	const relevancePages = useInnertubeSearch ? itRelPages : (backfill ? 2 : 0);
	const queries = (deep && waveDepth >= 2 && useInnertubeSearch)
		? [...SEARCH_QUERIES, ...DEEP_SEARCH_QUERIES]
		: SEARCH_QUERIES;

	const stats = {
		mode: baseMode === 'data-v3'
			? (useInnertubeSearch ? 'data-v3 (videos) + innertube (search/channels)' : 'data-v3 (search/videos) + innertube (channels)')
			: baseMode,
		searchQueries: 0,
		searchCalls: 0,
		searchRaw: 0,
		channelsChecked: 0,
		channelRaw: 0,
		channelPlaylistsTabsChecked: 0,
		playlistsChecked: 0,
		playlistRaw: 0,
		retries: 0,
		videosFetched: 0,
		errors: [],
	};

	const yieldOf = chId => channelYield.get(String(chId || '')) || { scanned: 0, withPacks: 0 };
	const isColdChannel = chId => {
		const y = yieldOf(chId);
		return y.scanned >= 5 && y.withPacks === 0;
	};
	const channelMeta = new Map(channels.map(c => [String(c.channel_id || ''), c]));
	const isConfirmedChannel = chId => {
		const id = String(chId || '');
		if (!id) return false;
		const y = yieldOf(id);
		if (y.withPacks >= 2) return true;
		const meta = channelMeta.get(id);
		return Boolean(meta && (meta.source === 'twitch' || meta.twitch_login));
	};
	const isPackChannel = chId => {
		const id = String(chId || '');
		if (!id) return false;
		const y = yieldOf(id);
		if (y.withPacks >= 1) return true;
		const meta = channelMeta.get(id);
		return Boolean(meta && (meta.source === 'twitch' || meta.twitch_login));
	};

	// videoId → { sources: Set<'search'|'channel'>, preview: object|null, channelIdx?: number }
	const candidates = new Map();
	const addCandidate = (item, src, extra = null) => {
		const id = typeof item === 'string' ? item : item?.id;
		if (!id) return;
		let entry = candidates.get(id);
		if (!entry) candidates.set(id, entry = { sources: new Set(), preview: null, channelIdx: Infinity });
		entry.sources.add(src);
		if (extra?.channelIdx != null && extra.channelIdx < entry.channelIdx) {
			entry.channelIdx = extra.channelIdx;
		}
		if (item && typeof item === 'object') {
			if (!entry.preview) entry.preview = { ...item };
			else {
				// Сохраняем более полные поля превью (например, length из InnerTube + publishedAt из Data API)
				if (!entry.preview.title && item.title) entry.preview.title = item.title;
				if (!entry.preview.channelTitle && item.channelTitle) entry.preview.channelTitle = item.channelTitle;
				if (!entry.preview.channelId && item.channelId) entry.preview.channelId = item.channelId;
				if (!entry.preview.publishedAt && item.publishedAt) entry.preview.publishedAt = item.publishedAt;
				if (!entry.preview.length && item.length) entry.preview.length = item.length;
				if (item.isLive) entry.preview.isLive = true;
			}
		}
	};

	// 1. Поиск по запросам: в обычном прогоне 1 стр. по дате (11 вызовов),
	// в backfill — 3+2 стр. (data-v3) или 8+6 стр. (InnerTube), чтобы доставать
	// не только последние 2–3 недели, но и многолетний бэклог 2020–2026.
	let quotaFallbackLogged = false;
	const noteQuotaFallback = res => {
		if (!res?.quotaFallback || quotaFallbackLogged) return;
		quotaFallbackLogged = true;
		stats.mode = 'data-v3 (поиск → innertube по 429)';
		console.warn('⚠️ YouTube Data API v3 search.list упёрся в суточную квоту (429) — поиск переключён на InnerTube');
	};
	for (const q of queries) {
		try {
			const res = await searchVideos(q, {
				publishedAfter,
				maxPages: datePages,
				innertubeMaxPages: itDatePages,
				days: (backfill || deep) ? 0 : days,
				order: 'date',
				useInnertube: useInnertubeSearch,
			});
			noteQuotaFallback(res);
			stats.searchQueries++;
			stats.searchCalls += res.calls;
			stats.searchRaw += res.ids.length;
			for (const item of res.items || res.ids) addCandidate(item, 'search');
			if (relevancePages > 0) {
				const rel = await searchVideos(q, {
					publishedAfter: 0,
					maxPages: relevancePages,
					innertubeMaxPages: itRelPages,
					days: 0,
					order: 'relevance',
					useInnertube: useInnertubeSearch,
				});
				noteQuotaFallback(rel);
				stats.searchCalls += rel.calls;
				stats.searchRaw += rel.ids.length;
				for (const item of rel.items || rel.ids) addCandidate(item, 'search');
			}
		} catch (e) {
			stats.errors.push(`поиск «${q}»: ${e.message}`);
		}
	}

	// 2. Известные YouTube-каналы: справедливый отбор без голодания хвоста (50% приоритетные + 50% старейшие).
	// Через бесплатный InnerTube browse ежедневный срез 380 каналов проходит всю базу ~2 145 каналов за ≤6 дней.
	const channelRank = c => {
		const y = yieldOf(c.channel_id);
		if (y.withPacks > 0) return 3;
		if (!c.last_checked_at) return 2;
		if (y.scanned >= 5 && y.withPacks === 0) return 0;
		return 1;
	};
	const eligibleChannels = [...channels]
		.filter(c => c.channel_id && ((c.sigame_videos || 0) > 0 || c.source === 'twitch' || c.source === 'telegram' || c.source === 'manual'));
	const compareYtPriority = (a, b) => channelRank(b) - channelRank(a) || (a.last_checked_at || 0) - (b.last_checked_at || 0);
	const sortedChannels = [...eligibleChannels].sort(compareYtPriority);
	// В глубоком/бесконечном режиме обходим все известные каналы, в ежедневном — 380 с 50/50 квотой для хвоста
	const channelLimit = deep ? sortedChannels.length : (backfill ? 450 : 380);
	const channelPool = deep
		? sortedChannels
		: pickChannelsFair(eligibleChannels, channelLimit, {
			getId: c => c.channel_id,
			getLastCheckedAt: c => Number(c.last_checked_at || 0),
			comparePriority: compareYtPriority,
			oldestShare: 0.5,
		});

	const checkedChannelIds = [];
	const CHANNEL_CONCURRENCY = 8;
	let chCursor = 0;
	const channelWorker = async () => {
		while (chCursor < channelPool.length) {
			const ch = channelPool[chCursor++];
			try {
				// Глубина обхода зависит от отдачи канала и номера волны:
				//   - давал паки из нашей базы (withPacks > 0) → 500 на волне 1 и до 5000 на глубоких волнах;
				//   - «сухой» канал (0 паков на ≥5 просмотренных видео) → 30..120;
				//   - неразведанный канал (включая Twitch-мост) → 150..1000.
				const y = yieldOf(ch.channel_id);
				const depth = (!backfill && !deep) ? 30
					: y.withPacks > 0 ? (waveDepth === 1 ? 500 : waveDepth === 2 ? 1200 : waveDepth === 3 ? 2500 : 5000)
					: (y.scanned >= 5
						? (waveDepth === 1 ? 30 : waveDepth === 2 ? 60 : waveDepth === 3 ? 90 : 120)
						: (waveDepth === 1 ? 150 : waveDepth === 2 ? 350 : waveDepth === 3 ? 650 : 1000));
				const res = await channelUploads(ch.channel_id, {
					maxResults: depth,
					channelTitle: ch.title || '',
					publishedAfter: channelCutoff,
					useInnertube: useInnertubeChannels,
				});
				stats.channelsChecked++;
				stats.channelRaw += res.ids.length;
				checkedChannelIds.push(ch.channel_id);
				const list = res.items || res.ids;
				for (let idx = 0; idx < list.length; idx++) {
					addCandidate(list[idx], 'channel', { channelIdx: idx });
				}
			} catch (e) {
				stats.errors.push(`канал ${ch.title || ch.channel_id}: ${e.message}`);
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(CHANNEL_CONCURRENCY, channelPool.length) }, channelWorker));

	// 2.4 Поиск и обход YouTube-плейлистов (поиск + вкладка «Плейлисты» паковых каналов через бесплатный InnerTube):
	// если само название плейлиста матчит SIGAME_TITLE_RE (и не отсекается стоп-фильтрами НТВ/шоу),
	// то ролики внутри него идут с requireTitleMatch = false (ловит «Кооп-стрим», «ЧУЖАЯ ИГРА» и т. п.).
	const playlistHintIds = new Set();
	const playlistSoftIds = new Set();
	const foundPlaylists = new Map();
	const plSearchPages = (backfill || deep) ? 2 : 1;
	for (const pq of PLAYLIST_SEARCH_QUERIES) {
		try {
			const res = await searchPlaylists(pq, { maxPages: plSearchPages, useInnertube: true });
			for (const pl of res.playlists || []) {
				if (!pl?.id || foundPlaylists.has(pl.id)) continue;
				const titleMatches = SIGAME_TITLE_RE.test(pl.title || '');
				const chk = shouldSkipPreview({ title: pl.title, channelTitle: pl.channelTitle }, { requireTitleMatch: false });
				if (chk.skip) continue;
				// Плейлисты без явного SIGame в названии берём только с высокоточных запросов (и для их роликов оставляем requireTitleMatch: true)
				const strictQuery = /sigame|сигейм/i.test(pq);
				if (!titleMatches && !strictQuery) continue;
				foundPlaylists.set(pl.id, { ...pl, sigameTitle: titleMatches, softArchive: false });
			}
		} catch (e) {
			stats.errors.push(`плейлисты «${pq}»: ${e.message}`);
		}
	}

	// 2.4b Вкладка «Плейлисты» у подтверждённых паковых и Twitch-каналов (бесплатный InnerTube browse)
	const packChannelsForPl = channelPool.filter(c => isPackChannel(c.channel_id));
	const plTabLimit = (backfill || deep) ? packChannelsForPl.length : Math.min(120, packChannelsForPl.length);
	const plTabPool = packChannelsForPl.slice(0, plTabLimit);
	let plTabCursor = 0;
	const plTabWorker = async () => {
		while (plTabCursor < plTabPool.length) {
			const ch = plTabPool[plTabCursor++];
			try {
				const res = await channelPlaylists(ch.channel_id, { maxResults: 30, channelTitle: ch.title || '' });
				stats.channelPlaylistsTabsChecked++;
				for (const pl of res.playlists || []) {
					if (!pl?.id || foundPlaylists.has(pl.id)) continue;
					const titleMatches = SIGAME_TITLE_RE.test(pl.title || '');
					const softMatches = !titleMatches && CHANNEL_PLAYLIST_SOFT_RE.test(pl.title || '');
					if (!titleMatches && !softMatches) continue;
					const chk = shouldSkipPreview({ title: pl.title, channelTitle: ch.title || '' }, { requireTitleMatch: false });
					if (chk.skip) continue;
					foundPlaylists.set(pl.id, {
						...pl,
						sigameTitle: titleMatches,
						softArchive: softMatches,
						fromPackChannel: true,
					});
				}
			} catch (e) {
				stats.errors.push(`вкладка плейлистов ${ch.title || ch.channel_id}: ${e.message}`);
			}
		}
	};
	if (plTabPool.length) {
		await Promise.all(Array.from({ length: Math.min(6, plTabPool.length) }, plTabWorker));
	}

	const plLimit = (backfill || deep) ? 150 : 45;
	const plMaxVideos = (backfill || deep) ? 200 : 60;
	// Сначала плейлисты из Telegram-моста и паковых каналов (с явным SIGame в названии), затем найденные поиском
	for (const plRef of extraPlaylists) {
		const plId = String(plRef?.id || '').trim();
		if (!plId || foundPlaylists.has(plId)) continue;
		foundPlaylists.set(plId, { id: plId, title: '', sigameTitle: Boolean(plRef.sigameHint), fromTelegram: true });
	}
	const plRank = p => (p.fromTelegram ? 4 : 0) + (p.sigameTitle ? 2 : 0) + (p.fromPackChannel ? 1 : 0);
	const plPool = [...foundPlaylists.values()]
		.sort((a, b) => plRank(b) - plRank(a))
		.slice(0, plLimit);
	let plCursor = 0;
	const plWorker = async () => {
		while (plCursor < plPool.length) {
			const pl = plPool[plCursor++];
			try {
				const res = await playlistVideos(pl.id, { maxResults: plMaxVideos, useInnertube: true });
				stats.playlistsChecked++;
				stats.playlistRaw += res.ids.length;
				for (const item of res.items || res.ids) {
					const vid = typeof item === 'string' ? item : item?.id;
					if (vid && pl.sigameTitle) playlistHintIds.add(vid);
					else if (vid && pl.softArchive) playlistSoftIds.add(vid);
					addCandidate(item, 'playlist');
				}
			} catch (e) {
				stats.errors.push(`плейлист ${pl.id}: ${e.message}`);
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(5, plPool.length) }, plWorker));

	// 2.5 Прямые ссылки из Telegram-моста (ловит unlisted-ролики и архивы из постов стримеров)
	const tgRefIds = new Set();
	const tgHintIds = new Set();
	for (const ref of extraRefs) {
		const id = String(ref?.id || '').trim();
		if (!/^[A-Za-z0-9_-]{11}$/.test(id)) continue;
		tgRefIds.add(id);
		addCandidate(id, ref.source || 'telegram');
		if (ref.sigameHint) tgHintIds.add(id);
	}

	// 2.6 Прямая очередь добора error-записей (tries < MAX_TRIES), старых SIGame-видео на планах
	// yt-v1/yt-v2 (до planDrillDown) и — в локальном режиме — restricted (18+/unlisted) после Gemini.
	const retryIds = new Set();
	const retryRows = [];
	const staleRows = [];
	const localRestrictedRows = [];
	for (const row of known.values()) {
		const id = String(row.video_id || '').trim();
		if (!/^[A-Za-z0-9_-]{11}$/.test(id) || sessionSkipped?.has(id) || candidates.has(id)) continue;
		if (row.status === 'error' && Number(row.tries || 0) < MAX_TRIES) {
			retryRows.push(row);
		} else if (!rescan && isStaleYoutubePlan(row)) {
			staleRows.push(row);
		} else if (preferInnertubeSearch && row.status === 'restricted' && String(row.plan_key || '').startsWith('yt-')) {
			localRestrictedRows.push(row);
		}
	}
	retryRows.sort((a, b) => Number(b.signs || 0) - Number(a.signs || 0) || Number(a.tries || 0) - Number(b.tries || 0));
	staleRows.sort((a, b) => Number(b.signs || 0) - Number(a.signs || 0));
	for (const row of retryRows.slice(0, 60)) {
		retryIds.add(String(row.video_id));
		addCandidate(String(row.video_id), 'retry');
	}
	for (const row of staleRows.slice(0, 40)) {
		retryIds.add(String(row.video_id));
		addCandidate(String(row.video_id), 'rescan-plan');
	}
	for (const row of localRestrictedRows.slice(0, 60)) {
		retryIds.add(String(row.video_id));
		addCandidate(String(row.video_id), 'local-restricted');
	}
	stats.retries = retryIds.size;

	const prunedExtraIds = [];
	const skipped = {
		seen: 0,
		failed: 0,
		old: 0,
		short: 0,
		live: 0,
		noise: 0,
		missing: 0,
	};

	const noteSkipReason = reason => {
		if (reason === 'прямой эфир / анонс') skipped.live++;
		else if (reason === 'короче 15 мин' || reason === 'короче 10 мин') skipped.short++;
		else skipped.noise++;
	};

	// Отсеиваем уже известные, старые (в ежедневном режиме) и явный шум по заголовку ДО videosById,
	// чтобы не гонять по 15 000 лишних запросов videos.list / InnerTube player.
	// Для подтверждённых каналов (withPacks >= 2 или Twitch-мост) пропускаем свежие ролики (до 15 последних
	// на канал) и ролики с мягкими маркерами в заголовке до videosById, чтобы проверить их description и tags.
	const toFetch = [];
	for (const [id, entry] of candidates) {
		if (sessionSkipped?.has(id)) {
			skipped.seen++;
			continue;
		}
		const prev = known.get(id);
		if (prev && !rescan) {
			const geminiRestrictedForLocal = preferInnertubeSearch
				&& prev.status === 'restricted'
				&& String(prev.plan_key || '').startsWith('yt-');
			const stalePlan = isStaleYoutubePlan(prev);
			if (!geminiRestrictedForLocal && !stalePlan && (prev.status === 'done' || prev.status === 'gone' || prev.status === 'restricted')) {
				skipped.seen++;
				continue;
			}
			if (prev.status === 'error' && (prev.tries || 0) >= MAX_TRIES) {
				skipped.failed++;
				continue;
			}
		}
		const p = entry.preview;
		if (p) {
			const fromTelegram = tgRefIds.has(id);
			const fromRetry = retryIds.has(id);
			const fromPlaylist = playlistHintIds.has(id);
			const fromSoftPlaylist = playlistSoftIds.has(id);
			const confirmedCh = entry.sources.has('channel') && isConfirmedChannel(p.channelId);
			const minLength = (confirmedCh || fromPlaylist || fromSoftPlaylist || fromTelegram)
				? MIN_CONFIRMED_LENGTH_S
				: MIN_LENGTH_S;
			if (!fromTelegram && !fromRetry && !fromPlaylist && channelCutoff > 0 && p.publishedAt > 0 && p.publishedAt < channelCutoff) {
				skipped.old++;
				continue;
			}
			// Для подтверждённого канала даём последним 15 видео шанс пройти до videosById,
			// чтобы проверить description и tags (при нейтральном заголовке вроде «Стрим 25.12»)
			const deferMetaCheck = (confirmedCh && entry.channelIdx < 15) || fromSoftPlaylist;
			const pre = shouldSkipPreview(p, {
				requireTitleMatch: !(tgHintIds.has(id) || fromRetry || fromPlaylist || deferMetaCheck),
				allowSoftTitle: confirmedCh && (preferInnertubeSearch || fromSoftPlaylist),
				allowStrongPackTitle: confirmedCh,
				minLength,
			});
			if (pre.skip) {
				noteSkipReason(pre.reason);
				if (fromTelegram && pre.reason !== 'прямой эфир / анонс') prunedExtraIds.push(id);
				continue;
			}
		}
		toFetch.push(id);
	}

	// 3. Метаданные пачкой (videos.list / player) — только для прошедших предфильтр кандидатов
	const { videos, missing, botChecked = 0 } = await videosById(toFetch);
	if (isDataQuotaHit() && !stats.mode.includes('квота')) {
		stats.mode = 'innertube (квота data-v3 исчерпана)';
	}
	// Если InnerTube player вернул botCheck/сбой, но превью из search/browse уже содержит
	// название и длину >= minLength, всё равно пускаем видео в просмотр (в ежедневном режиме —
	// только ролики из свежего поиска или с датой не старше channelCutoff), чтобы проверка на
	// бота не срезала готовых кандидатов.
	if (preferInnertubeSearch || channelCutoff === 0 || botChecked > 0) {
		const missingSet = new Set(missing);
		for (const id of toFetch) {
			if (videos.has(id) || missingSet.has(id)) continue;
			const entry = candidates.get(id);
			const p = entry?.preview;
			const minLen = (playlistHintIds.has(id) || playlistSoftIds.has(id) || isConfirmedChannel(p?.channelId))
				? MIN_CONFIRMED_LENGTH_S
				: MIN_LENGTH_S;
			if (!p || !p.title || p.isLive || (p.length || 0) < minLen) continue;
			if (channelCutoff > 0 && !preferInnertubeSearch) {
				const freshEnough = p.publishedAt > 0
					? p.publishedAt >= channelCutoff
					: entry.sources.has('search');
				if (!freshEnough) continue;
			}
			videos.set(id, {
				id,
				vodId: `yt:${id}`,
				channelId: p.channelId || '',
				channelTitle: p.channelTitle || '',
				title: p.title,
				description: '',
				tags: [],
				publishedAt: p.publishedAt || 0,
				length: p.length,
				views: null,
				embeddable: true,
				ageRestricted: false,
				isLive: false,
			});
		}
	}
	stats.videosFetched = videos.size;
	skipped.missing = missing.length;
	const goneRetryIds = [];
	for (const id of missing) {
		if (tgRefIds.has(id)) prunedExtraIds.push(id);
		if (retryIds.has(id)) goneRetryIds.push(id);
	}
	if (botChecked > 0) {
		const hint = isDataQuotaHit()
			? 'суточная квота YouTube Data API v3 исчерпана — до следующего сброса используются превью'
			: 'положите data/youtube-api-key.txt или смените IP';
		const msg = `InnerTube player: YouTube закрыл ${botChecked} из ${toFetch.length} видео проверкой на бота (${hint})`;
		stats.errors.push(msg);
		console.warn(`⚠️ ${msg}`);
	}

	const todo = [];
	for (const [id, v] of videos) {
		const srcs = [...(candidates.get(id)?.sources || [])];
		const fromTelegram = srcs.some(s => s.startsWith('telegram'));
		const fromRetry = retryIds.has(id);
		const fromPlaylist = playlistHintIds.has(id);
		const fromSoftPlaylist = playlistSoftIds.has(id);
		const confirmedCh = isConfirmedChannel(v.channelId);
		const minLength = (confirmedCh || fromPlaylist || fromSoftPlaylist || fromTelegram)
			? MIN_CONFIRMED_LENGTH_S
			: MIN_LENGTH_S;
		if (!fromTelegram && !fromRetry && !fromPlaylist && channelCutoff > 0 && v.publishedAt > 0 && v.publishedAt < channelCutoff) {
			skipped.old++;
			continue;
		}
		// Полная проверка: title || description/tags (всегда) || softTitle (локальный OCR / мягкий плейлист) || strongPackTitle (подтверждённый канал)
		const check = shouldSkipVideo(v, {
			requireTitleMatch: !(tgHintIds.has(id) || fromRetry || fromPlaylist),
			allowSoftTitle: preferInnertubeSearch && (confirmedCh || fromSoftPlaylist),
			allowStrongPackTitle: confirmedCh || fromSoftPlaylist,
			minLength,
		});
		if (check.skip) {
			noteSkipReason(check.reason);
			if (fromTelegram && check.reason !== 'прямой эфир / анонс') prunedExtraIds.push(id);
			continue;
		}
		todo.push({ video: v, source: srcs.join('+') });
	}

	// Очередь приоритета с учётом реальной отдачи каналов:
	//   5 — свежие ролики (≤ 14 дней), КРОМЕ «сухих» каналов (0 паков на ≥5 видео);
	//   4 — бэклог паковых каналов (withPacks > 0: Архив Графона, Dark Kingdom, TWOLFACE, ALEX TEM GAMER…),
	//       внутри выше каналы с большим % попаданий;
	//   3 — первые пробы неразведанных каналов (scanned < 5, withPacks = 0) — не более (5 - scanned)
	//       видео на один канал за запуск, чтобы неизвестный канал с частными паками не сожрал весь прогон;
	//   2 — каналы с 3–4 видео и 0 паков;
	//   1 — «сухие» каналы (≥5 видео и 0 паков) и хвост неразведанных сверх пробной квоты.
	const freshCutoff = now - 14 * 864e5;
	// Сначала сортируем по дате (свежие вперёд), чтобы пробные слоты неразведанных каналов
	// доставались их самым свежим роликам
	todo.sort((a, b) => (b.video.publishedAt || 0) - (a.video.publishedAt || 0));

	const unprovenAssigned = new Map();
	const scored = todo.map(item => {
		const v = item.video;
		const chId = String(v.channelId || '');
		const y = yieldOf(chId);
		const pub = v.publishedAt || 0;
		const cold = isColdChannel(chId);
		let tier;
		let rate = 0;

		if (retryIds.has(v.id)) {
			tier = 5;
			rate = Number(known.get(v.id)?.signs || 0) >= 5 ? 1 : 0.8;
		} else if (pub >= freshCutoff && !cold) {
			tier = 5;
			rate = y.scanned > 0 ? y.withPacks / y.scanned : 0.5;
		} else if (y.withPacks > 0) {
			tier = 4;
			rate = y.withPacks / Math.max(1, y.scanned);
		} else if (!cold) {
			const used = unprovenAssigned.get(chId) || 0;
			const trialAllowance = Math.max(1, 5 - y.scanned);
			if (used < trialAllowance) {
				unprovenAssigned.set(chId, used + 1);
				tier = y.scanned < 3 ? 3 : 2;
			} else {
				tier = 1;
			}
		} else {
			tier = 1;
		}
		return { item, tier, rate, pub };
	});

	scored.sort((a, b) => b.tier - a.tier || b.rate - a.rate || b.pub - a.pub);

	return {
		todo: scored.map(s => s.item),
		stats,
		skipped,
		checkedChannelIds,
		prunedExtraIds,
		goneRetryIds,
		channelsTotal: sortedChannels.length,
		maxWave: YOUTUBE_MAX_WAVE,
	};
}
