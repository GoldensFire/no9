// VK Видео (vkvideo.ru / api.vk.com): работа через публичный анонимный JWT-токен
// без VK_USER_TOKEN и без cookies:
//   - POST https://login.vk.com/?act=get_anonym_token (client_id=7879029)
//   - catalog.getVideoSearch + catalog.getSection — поиск и пагинация
//   - video.get(owner_id) — обход архива канала
//   - video.get(videos=...) — детали, свежий HLS URL, embed hash и пачечная проверка живости
//   - utils.resolveScreenName — резолв групп/профилей ВК из моста Twitch

const VK_API = 'https://api.vk.com/method';
const VK_API_V = '5.236';
const ANONYM_TOKEN_URL = 'https://login.vk.com/?act=get_anonym_token';
const ANONYM_CLIENT_ID = '7879029';

export const VKVIDEO_MIN_LENGTH_S = 900;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const VKVIDEO_HEADERS = {
	'User-Agent': UA,
	'Accept-Language': 'ru-RU,ru;q=0.9',
	Origin: 'https://vkvideo.ru',
	Referer: 'https://vkvideo.ru/',
};

const FETCH_TIMEOUT_MS = 25_000;
const TOKEN_TTL_MS = 45 * 60_000;
const MIN_GAP_MS = 350;
const sleep = ms => new Promise(res => setTimeout(res, ms));

const RESERVED_VK_SLUGS = new Set([
	'video', 'videos', 'clips', 'clip', 'wall', 'photo', 'photos', 'albums', 'album',
	'doc', 'docs', 'app', 'apps', 'share', 'share.php', 'away.php', 'im', 'feed',
	'search', 'login', 'join', 'dev', 'about', 'terms', 'privacy', 'support', 'help',
	'stickers', 'music', 'audio', 'audios', 'friends', 'groups', 'settings', 'market',
	'pay', 'donut', 'podcasts', 'articles', 'services', 'vkvideo', 'playlist', 'playlists',
]);

let cachedToken = null;
let cachedTokenAt = 0;
let lastCallAt = 0;

async function throttle() {
	const wait = lastCallAt + MIN_GAP_MS - Date.now();
	if (wait > 0) await sleep(wait);
	lastCallAt = Date.now();
}

/** Получить (или обновить) публичный анонимный токен VK Видео. */
export async function getAnonymToken({ forceRefresh = false } = {}) {
	if (!forceRefresh && cachedToken && Date.now() - cachedTokenAt < TOKEN_TTL_MS) {
		return cachedToken;
	}
	for (let i = 1; ; i++) {
		try {
			const r = await fetch(ANONYM_TOKEN_URL, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/x-www-form-urlencoded',
					Origin: 'https://vkvideo.ru',
					Referer: 'https://vkvideo.ru/',
					'User-Agent': UA,
				},
				body: `client_id=${ANONYM_CLIENT_ID}&client_secret=&version=1&app_id=${ANONYM_CLIENT_ID}`,
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			});
			const text = await r.text();
			if (r.status >= 500 || r.status === 429) throw new Error(`VK anonym HTTP ${r.status}`);
			if (!r.ok) throw Object.assign(new Error(`VK anonym HTTP ${r.status}: ${text.slice(0, 160)}`), { final: true });
			const j = JSON.parse(text);
			const tok = j?.data?.access_token;
			if (!tok) throw new Error(`VK anonym: нет access_token (${text.slice(0, 160)})`);
			cachedToken = tok;
			cachedTokenAt = Date.now();
			return tok;
		} catch (e) {
			if (e.final || i >= 3) throw e;
			await sleep(1500 * i);
		}
	}
}

/** Вызвать метод VK API с анонимным токеном, троттлингом и автообновлением токена. */
export async function vkMethod(method, params = {}, { tries = 3 } = {}) {
	let refreshed = false;
	for (let i = 1; ; i++) {
		try {
			await throttle();
			const token = await getAnonymToken({ forceRefresh: refreshed });
			const body = new URLSearchParams({
				...Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])),
				lang: 'ru',
				v: VK_API_V,
				access_token: token,
			});
			const r = await fetch(`${VK_API}/${method}`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/x-www-form-urlencoded',
					...VKVIDEO_HEADERS,
				},
				body,
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			});
			const text = await r.text();
			if (r.status >= 500 || r.status === 429) throw new Error(`VK ${method} HTTP ${r.status}`);
			if (!r.ok) throw Object.assign(new Error(`VK ${method} HTTP ${r.status}: ${text.slice(0, 160)}`), { final: true });
			const j = JSON.parse(text);
			if (j.error) {
				const code = Number(j.error.error_code);
				if ((code === 5 || code === 1114 || code === 1116) && !refreshed) {
					refreshed = true;
					cachedToken = null;
					continue;
				}
				if (code === 6 || code === 9 || code === 10 || code === 29) {
					throw new Error(`VK ${method} error ${code}: ${j.error.error_msg}`);
				}
				throw Object.assign(new Error(`VK ${method} error ${code}: ${j.error.error_msg}`), { final: true, vkCode: code });
			}
			return j.response;
		} catch (e) {
			if (e.final || i >= tries) throw e;
			await sleep(1200 * i);
		}
	}
}

/** Собрать карту owner_id → отображаемое название из groups и profiles ответа VK API. */
function buildOwnersMap(resp) {
	const owners = new Map();
	for (const g of resp?.groups || []) {
		if (g?.id) owners.set(-Math.abs(Number(g.id)), String(g.name || g.screen_name || `club${g.id}`).trim());
	}
	for (const p of resp?.profiles || []) {
		if (p?.id) {
			const full = [p.first_name, p.last_name].filter(Boolean).join(' ').trim();
			owners.set(Number(p.id), full || String(p.screen_name || `id${p.id}`));
		}
	}
	return owners;
}

/**
 * Определить внешнюю платформу (YouTube, Rutube и т. д.): в VK API v5.236 поле
 * `v.platform` часто не приходит, а признак внешней вставки лежит в `files.external`
 * или в чужом домене `v.player`.
 */
function detectExternalPlatform(v) {
	const raw = String(v.platform || '').trim();
	if (raw) return raw;
	const candidate = v.files?.external || v.player || '';
	if (!candidate) return '';
	try {
		const host = new URL(String(candidate)).hostname.toLowerCase().replace(/^(?:www\.|m\.)/, '');
		if (host && host !== 'vk.com' && host !== 'vk.ru' && host !== 'vkvideo.ru'
			&& !host.endsWith('.vk.com') && !host.endsWith('.vkvideo.ru')) {
			if (host === 'youtu.be' || host.endsWith('youtube.com')) return 'YouTube';
			if (host.endsWith('rutube.ru')) return 'Rutube';
			if (host.endsWith('twitch.tv')) return 'Twitch';
			return host;
		}
	} catch {
		// игнорируем кривой URL
	}
	return v.files?.external ? 'external' : '';
}

/**
 * Привести player URL к каноничному виду на домене vkvideo.ru с сохранением hash
 * (VK API иногда отдаёт vk.com/video_ext.php?...&__ref=vk.mvk — нормализуем хост
 * в vkvideo.ru, чтобы укладываться в CSP frame-src без добавления vk.com).
 * Для внешних плееров (youtube.com и др.) возвращаем null.
 */
export function normalizeEmbedUrl(playerUrl, ownerId, videoId) {
	if (!playerUrl) return null;
	try {
		const u = new URL(String(playerUrl));
		const host = u.hostname.toLowerCase().replace(/^(?:www\.|m\.)/, '');
		if (host !== 'vk.com' && host !== 'vk.ru' && host !== 'vkvideo.ru') return null;
		const oid = u.searchParams.get('oid') || String(ownerId);
		const id = u.searchParams.get('id') || String(videoId);
		const hash = u.searchParams.get('hash') || '';
		if (!oid || !id) return null;
		const qs = new URLSearchParams({ oid, id });
		if (hash) qs.set('hash', hash);
		return `https://vkvideo.ru/video_ext.php?${qs}`;
	} catch {
		return null;
	}
}

/** Привести объект видео VK к единому формату сканера. */
export function normalizeVkVideo(v, owners = new Map()) {
	if (!v || v.owner_id == null || v.id == null) return null;
	const ownerId = Number(v.owner_id);
	const videoId = Number(v.id);
	if (!Number.isFinite(ownerId) || !Number.isFinite(videoId)) return null;
	const rawId = `${ownerId}_${videoId}`;
	const platform = detectExternalPlatform(v);
	const liveStatus = String(v.live_status || '').toLowerCase();
	// Для завершённых записей трансляций VK возвращает type='video', live=1 и live_status='postlive'
	// (или 'finished'/'completed') с нормальной duration и files.hls — это уже полноценный VOD, а не прямой эфир.
	const isCompletedLive = liveStatus === 'postlive' || liveStatus === 'finished' || liveStatus === 'completed';
	const hasVodHls = Boolean(v.files?.hls || v.files?.hls_ondemand || v.files?.hls_fmp4);
	const isLive = Boolean(
		v.upcoming
		|| v.type === 'live'
		|| (liveStatus && !isCompletedLive)
		|| (v.live && !isCompletedLive && (!v.duration || (v.files?.hls_live && !hasVodHls))),
	);
	const dateSec = Number(v.date || v.adding_date || 0);
	const publishedAt = dateSec > 1e12 ? dateSec : (dateSec > 0 ? dateSec * 1000 : 0);
	const embedUrl = platform ? null : normalizeEmbedUrl(v.player, ownerId, videoId);
	const externalUrl = platform ? String(v.files?.external || v.player || '').trim() || null : null;
	const hlsUrl = v.files?.hls || v.files?.hls_ondemand || v.files?.hls_fmp4 || null;
	const views = v.views != null && Number.isFinite(Number(v.views)) ? Number(v.views) : null;
	const restricted = Boolean(v.restriction || v.is_private || v.content_restricted);
	return {
		vodId: `vk:${rawId}`,
		id: rawId,
		ownerId,
		videoId,
		channelId: String(ownerId),
		channelTitle: owners.get(ownerId) || String(ownerId),
		title: String(v.title || '').trim(),
		description: String(v.description || '').trim(),
		publishedAt,
		length: Math.round(Number(v.duration || 0)),
		views,
		platform,
		externalUrl,
		isLive,
		hlsUrl,
		embedUrl,
		embeddable: Boolean(embedUrl && !restricted),
		restricted,
	};
}

/** Публичная ссылка на видео VK Видео. */
export function vkvideoWatchUrl(v, t = 0) {
	const rawId = v.id || String(v.vodId || '').replace(/^vk:/, '');
	return `https://vkvideo.ru/video${rawId}${t > 0 ? `?t=${Math.floor(t)}s` : ''}`;
}

/** Разобрать идентификатор или URL видео VK Видео (для --videos и проверки живости). */
export function parseVkVideoRef(raw) {
	if (!raw) return null;
	const s = String(raw).trim();
	const extMatch = /oid=(-?\d+)&id=(\d+)/i.exec(s);
	if (extMatch) {
		const id = `${extMatch[1]}_${extMatch[2]}`;
		return { id, vodId: `vk:${id}` };
	}
	const urlMatch = /(?:video|clip)(-?\d+_\d+)/i.exec(s);
	if (urlMatch) {
		const id = urlMatch[1];
		return { id, vodId: `vk:${id}` };
	}
	const clean = s.startsWith('vk:') ? s.slice(3) : s;
	if (/^-?\d+_\d+$/.test(clean)) {
		return { id: clean, vodId: `vk:${clean}` };
	}
	return null;
}

/** Разобрать ссылку на группу/канал ВК из Twitch socialMedias / панелей. */
export function parseVkChannelUrl(rawUrl) {
	if (!rawUrl) return null;
	let s = String(rawUrl).trim();
	if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
	let u;
	try {
		u = new URL(s);
	} catch {
		return null;
	}
	const host = u.hostname.toLowerCase().replace(/^(?:www\.|m\.)/, '');
	if (host !== 'vk.com' && host !== 'vk.ru' && host !== 'vkvideo.ru') return null;
	const parts = u.pathname.split('/').filter(Boolean);
	if (!parts.length) return null;
	let slug = parts[0].trim();
	if (slug.startsWith('@')) slug = slug.slice(1);
	if (!slug) return null;
	const lower = slug.toLowerCase();
	if (RESERVED_VK_SLUGS.has(lower)) return null;
	if (/^(?:video|clip)-?\d+_\d+$/i.test(lower)) return null;
	if (!/^[a-zA-Z0-9_.]{2,80}$/.test(slug)) return null;

	const clubMatch = /^(?:club|public|event)(\d+)$/i.exec(lower);
	if (clubMatch) {
		const ownerId = -Number(clubMatch[1]);
		return { kind: 'owner_id', ownerId, key: String(ownerId) };
	}
	const idMatch = /^id(\d+)$/i.exec(lower);
	if (idMatch) {
		const ownerId = Number(idMatch[1]);
		return { kind: 'owner_id', ownerId, key: String(ownerId) };
	}
	return { kind: 'screen_name', screenName: slug, key: `sn:${lower}` };
}

/**
 * Поиск видео через catalog.getVideoSearch + пагинация через catalog.getSection.
 *
 * @param {string} query
 * @param {{ sort?: 0 | 2, maxPages?: number, longer?: number, since?: number }} [opts]
 *   sort: 0 — по дате, 2 — по релевантности
 */
export async function searchVideos(query, { sort = 0, maxPages = 3, longer = VKVIDEO_MIN_LENGTH_S, since = 0 } = {}) {
	const out = [];
	const seen = new Set();

	const first = await vkMethod('catalog.getVideoSearch', {
		q: query,
		longer,
		sort,
		extended: 1,
	});
	let effectiveSince = since;
	const consume = (resp, pageIdx) => {
		const owners = buildOwnersMap(resp);
		const list = resp?.catalog_videos || [];
		const normalized = [];
		for (const item of list) {
			const v = normalizeVkVideo(item?.video || item, owners);
			if (!v || seen.has(v.vodId)) continue;
			seen.add(v.vodId);
			normalized.push(v);
		}
		// С зарубежных/облачных IP VK иногда игнорирует sort=0 и отдаёт выдачу по релевантности
		// (видео 2022–2026 вперемешку): если даты на 1-й странице идут не по убыванию, не режем
		// их по since и не рвём пагинацию по allOlder, иначе ежедневный поиск находит 1–2 видео вместо сотен.
		if (pageIdx === 0 && sort === 0 && effectiveSince > 0 && normalized.length >= 4) {
			let jumpsForward = 0;
			let prevTs = Infinity;
			for (const v of normalized) {
				if (!v.publishedAt) continue;
				if (prevTs !== Infinity && v.publishedAt > prevTs + 7 * 864e5) jumpsForward++;
				prevTs = v.publishedAt;
			}
			const newest = Math.max(...normalized.map(v => v.publishedAt || 0));
			if (jumpsForward >= 2 || (newest > 0 && newest < effectiveSince)) {
				effectiveSince = 0;
			}
		}
		let allOlder = effectiveSince > 0 && normalized.length > 0;
		for (const v of normalized) {
			if (effectiveSince > 0 && v.publishedAt > 0 && v.publishedAt < effectiveSince) continue;
			allOlder = false;
			out.push(v);
		}
		return { count: list.length, allOlder };
	};

	const firstStats = consume(first, 0);
	const section = first?.catalog?.sections?.[0];
	const sectionId = section?.id || '';
	let nextFrom = section?.next_from || '';
	const seenCursors = new Set();

	if (sectionId && nextFrom && !firstStats.allOlder) {
		for (let page = 1; page < maxPages; page++) {
			if (!nextFrom || seenCursors.has(nextFrom)) break;
			seenCursors.add(nextFrom);
			const nextResp = await vkMethod('catalog.getSection', {
				section_id: sectionId,
				start_from: nextFrom,
				extended: 1,
			});
			const st = consume(nextResp, page);
			const cursor = nextResp?.section?.next_from || '';
			if (!st.count || !cursor || cursor === nextFrom || st.allOlder) break;
			nextFrom = cursor;
		}
	}
	return out;
}

/** Обход видео конкретного сообщества/канала VK (video.get по owner_id). */
export async function channelVideos(ownerId, { count = 50, maxPages = 4, since = 0 } = {}) {
	const out = [];
	const seen = new Set();
	for (let page = 0; page < maxPages; page++) {
		const resp = await vkMethod('video.get', {
			owner_id: ownerId,
			count,
			offset: page * count,
			extended: 1,
		});
		const owners = buildOwnersMap(resp);
		const items = resp?.items || [];
		if (!items.length) break;

		let allOlder = since > 0;
		for (const raw of items) {
			const v = normalizeVkVideo(raw, owners);
			if (!v || seen.has(v.vodId)) continue;
			seen.add(v.vodId);
			if (since > 0 && v.publishedAt > 0 && v.publishedAt < since) continue;
			allOlder = false;
			out.push(v);
		}
		if (items.length < count || allOlder) break;
	}
	return out;
}

/**
 * Получить актуальные метаданные, HLS URL и embed hash пачкой (до 100 видео за 1 запрос).
 * Сбой на пачке не помечает её видео как missing — иначе минутный сбой VK стёр бы полосу.
 *
 * @param {string[]} rawIds идентификаторы вида '-195177506_456240037'
 * @returns {Promise<{ videos: Map<string, object>, missing: string[], failedBatches: number }>}
 */
export async function videosByIds(rawIds) {
	const videos = new Map();
	const missing = [];
	let failedBatches = 0;
	const unique = [...new Set(rawIds.map(s => String(s).replace(/^vk:/, '')).filter(Boolean))];

	for (let i = 0; i < unique.length; i += 100) {
		const chunk = unique.slice(i, i + 100);
		try {
			const resp = await vkMethod('video.get', {
				videos: chunk.join(','),
				extended: 1,
			});
			const owners = buildOwnersMap(resp);
			const foundInChunk = new Set();
			for (const raw of resp?.items || []) {
				const v = normalizeVkVideo(raw, owners);
				if (!v) continue;
				videos.set(v.id, v);
				foundInChunk.add(v.id);
			}
			for (const id of chunk) {
				if (!foundInChunk.has(id)) missing.push(id);
			}
		} catch (e) {
			failedBatches++;
			console.warn(`VK video.get batch failed (${chunk.length} ids): ${e.message}`);
		}
	}
	return { videos, missing, failedBatches };
}

/**
 * Отрезолвить ссылку на группу/страницу ВК из Twitch socialMedias в owner_id
 * и убедиться, что там вообще есть публичные видео.
 */
export async function resolveVkChannel(ref) {
	let ownerId = ref.kind === 'owner_id' ? ref.ownerId : null;
	if (ownerId == null && ref.screenName) {
		const r = await vkMethod('utils.resolveScreenName', { screen_name: ref.screenName });
		if (!r || Array.isArray(r) || !r.object_id) return null;
		if (r.type === 'group' || r.type === 'page' || r.type === 'event') {
			ownerId = -Math.abs(Number(r.object_id));
		} else if (r.type === 'user') {
			ownerId = Number(r.object_id);
		} else {
			return null;
		}
	}
	if (ownerId == null) return null;

	try {
		const resp = await vkMethod('video.get', { owner_id: ownerId, count: 1, extended: 1 });
		const total = Number(resp?.count || 0);
		if (total <= 0) return null;
		const owners = buildOwnersMap(resp);
		const title = owners.get(ownerId) || ref.screenName || String(ownerId);
		return {
			channelId: String(ownerId),
			title,
			videoCount: total,
		};
	} catch {
		return null;
	}
}
