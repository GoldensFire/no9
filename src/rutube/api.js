// Rutube (rutube.ru): полностью открытый REST API без авторизации и ключей.
//
// Проверенные эндпоинты (stream-platforms-analysis.md):
//   - GET /api/search/video/?query=<q>&duration=over_20&format=json&page=N — поиск видео
//   - GET /api/video/person/<authorId>/?format=json&page=N                 — архив канала
//   - GET /api/video/<id>/?format=json                                     — метаданные и проверка живости
//   - GET /api/play/options/<id>/?format=json&no_404=true                  — прямой HLS URL (video_balancer.m3u8)

import { fetchMultiIp } from '../video/http.js';

export const RUTUBE_API = 'https://rutube.ru/api';
export const RUTUBE_MIN_LENGTH_S = 900;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const RUTUBE_HEADERS = {
	'User-Agent': UA,
	Origin: 'https://rutube.ru',
	Referer: 'https://rutube.ru/',
	Accept: 'application/json, text/plain, */*',
};

const FETCH_TIMEOUT_MS = 25_000;
const MIN_GAP_MS = 350;
const sleep = ms => new Promise(res => setTimeout(res, ms));

let lastCallAt = 0;
async function throttle() {
	const wait = lastCallAt + MIN_GAP_MS - Date.now();
	if (wait > 0) await sleep(wait);
	lastCallAt = Date.now();
}

async function getJson(url, { tries = 3, allowNotFound = false } = {}) {
	for (let i = 1; ; i++) {
		try {
			await throttle();
			const r = await fetchMultiIp(url, { headers: RUTUBE_HEADERS, timeoutMs: FETCH_TIMEOUT_MS });
			if (allowNotFound && (r.status === 404 || r.status === 410)) {
				return { notFound: true, status: r.status, json: null };
			}
			const text = r.text();
			if (r.status >= 500 || r.status === 429) throw new Error(`Rutube HTTP ${r.status}`);
			if (!r.ok) {
				throw Object.assign(new Error(`Rutube HTTP ${r.status}: ${text.slice(0, 160)}`), { final: true, status: r.status });
			}
			return { notFound: false, status: r.status, json: JSON.parse(text) };
		} catch (e) {
			if (e.final || i >= tries) throw e;
			await sleep(1200 * i);
		}
	}
}

/**
 * Разобрать идентификатор или URL видео Rutube:
 *   - rt:04c7571106a6d39428486583c04a4e1d
 *   - 04c7571106a6d39428486583c04a4e1d
 *   - https://rutube.ru/video/04c7571106a6d39428486583c04a4e1d/
 *   - https://rutube.ru/play/embed/04c7571106a6d39428486583c04a4e1d/
 */
export function parseRutubeVideoRef(raw) {
	if (!raw) return null;
	const s = String(raw).trim();
	const urlMatch = /rutube\.ru\/(?:video|play\/embed)\/([0-9a-f]{32})/i.exec(s);
	if (urlMatch) {
		const id = urlMatch[1].toLowerCase();
		return { id, vodId: `rt:${id}` };
	}
	const clean = s.startsWith('rt:') ? s.slice(3).trim() : s;
	if (/^[0-9a-f]{32}$/i.test(clean)) {
		const id = clean.toLowerCase();
		return { id, vodId: `rt:${id}` };
	}
	return null;
}

/** Разобрать ссылку на канал Rutube (из Twitch socialMedias / панелей / Telegram). */
export function parseRutubeChannelUrl(rawUrl) {
	if (!rawUrl) return null;
	let s = String(rawUrl).trim();
	if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
	let u;
	try {
		u = new URL(s);
	} catch {
		return null;
	}
	const host = u.hostname.toLowerCase().replace(/^www\./, '');
	if (host !== 'rutube.ru') return null;
	const m = /^\/channel\/(\d+)(?:\/|$)/i.exec(u.pathname);
	if (m) {
		return { channelId: m[1], key: m[1] };
	}
	return null;
}

/** Публичная ссылка на видео Rutube. */
export function rutubeWatchUrl(v, t = 0) {
	const id = v.id || String(v.vodId || '').replace(/^rt:/, '');
	return `https://rutube.ru/video/${encodeURIComponent(id)}/${t > 0 ? `?t=${Math.floor(t)}` : ''}`;
}

function parseRutubeTimestamp(raw) {
	if (!raw) return 0;
	const ms = Date.parse(String(raw));
	return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/** Привести объект видео Rutube к единому формату сканера. */
export function normalizeRutubeVideo(raw) {
	if (!raw || !raw.id) return null;
	const id = String(raw.id).trim().toLowerCase();
	if (!/^[0-9a-f]{32}$/.test(id)) return null;
	const authorId = raw.author?.id != null ? String(raw.author.id).trim() : '';
	const channelTitle = String(raw.author?.name || authorId || '').trim();
	const publishedAt = parseRutubeTimestamp(raw.publication_ts || raw.created_ts);
	const views = raw.hits != null && Number.isFinite(Number(raw.hits)) ? Number(raw.hits) : null;
	const isDeleted = Boolean(raw.is_deleted);
	const isLive = Boolean(raw.is_livestream || raw.is_broadcast || raw.is_on_air);
	const isAdult = Boolean(raw.is_adult);
	const isRestricted = Boolean(raw.is_hidden || raw.is_paid || isAdult || raw.is_locked);
	return {
		vodId: `rt:${id}`,
		id,
		channelId: authorId,
		channelTitle,
		title: String(raw.title || '').trim(),
		description: String(raw.description || '').trim(),
		publishedAt,
		length: Math.round(Number(raw.duration || 0)),
		views,
		isLive,
		isDeleted,
		isAdult,
		restricted: isRestricted,
		embedUrl: `https://rutube.ru/play/embed/${id}/`,
		embeddable: !isDeleted && !isRestricted,
	};
}

/**
 * Поиск видео Rutube.
 *
 * @param {string} query
 * @param {{ maxPages?: number, duration?: string, created?: '' | 'today' | 'week' | 'month' | 'year', since?: number }} [opts]
 */
export async function searchVideos(query, { maxPages = 3, duration = 'over_20', created = '', since = 0 } = {}) {
	const out = [];
	const seen = new Set();

	for (let page = 1; page <= maxPages; page++) {
		const qs = new URLSearchParams({ query, format: 'json', page: String(page) });
		if (duration) qs.set('duration', duration);
		if (created) qs.set('created', created);
		const url = `${RUTUBE_API}/search/video/?${qs}`;
		const { notFound, json } = await getJson(url, { allowNotFound: true });
		if (notFound) break;
		const list = json?.results || [];
		if (!list.length) break;

		for (const raw of list) {
			const v = normalizeRutubeVideo(raw);
			if (!v || seen.has(v.vodId)) continue;
			seen.add(v.vodId);
			if (since > 0 && v.publishedAt > 0 && v.publishedAt < since) continue;
			out.push(v);
		}
		if (!json?.has_next) break;
	}
	return out;
}

/** Все публичные видео канала Rutube (/api/video/person/<authorId>/). */
export async function channelVideos(authorId, { maxPages = 3, since = 0 } = {}) {
	const out = [];
	const seen = new Set();
	const id = String(authorId || '').trim();
	if (!id) return out;

	for (let page = 1; page <= maxPages; page++) {
		const url = `${RUTUBE_API}/video/person/${encodeURIComponent(id)}/?format=json&page=${page}`;
		const { notFound, json } = await getJson(url, { allowNotFound: true });
		if (notFound) break;
		const list = json?.results || [];
		if (!list.length) break;

		let allOlder = since > 0;
		for (const raw of list) {
			const v = normalizeRutubeVideo(raw);
			if (!v || seen.has(v.vodId)) continue;
			seen.add(v.vodId);
			if (since > 0 && v.publishedAt > 0 && v.publishedAt < since) continue;
			allOlder = false;
			out.push(v);
		}
		if (!json?.has_next || allOlder) break;
	}
	return out;
}

/**
 * Подробности видео и проверка живости (/api/video/<id>/).
 *
 * @returns {Promise<{ gone: boolean, restricted: boolean, video: object|null }>}
 */
export async function getVideoDetails(id) {
	const clean = String(id || '').replace(/^rt:/, '').trim().toLowerCase();
	const url = `${RUTUBE_API}/video/${encodeURIComponent(clean)}/?format=json`;
	const { notFound, json } = await getJson(url, { allowNotFound: true });
	if (notFound || !json || json.is_deleted) {
		return { gone: true, restricted: false, video: null };
	}
	const video = normalizeRutubeVideo(json);
	if (!video) return { gone: true, restricted: false, video: null };
	return { gone: false, restricted: video.restricted, video };
}

/**
 * Получить прямой HLS-плейлист видео (/api/play/options/<id>/ → video_balancer.m3u8).
 *
 * @returns {Promise<{ gone: boolean, restricted: boolean, hlsUrl: string|null, reason?: string }>}
 */
export async function getPlayOptions(id) {
	const clean = String(id || '').replace(/^rt:/, '').trim().toLowerCase();
	const url = `${RUTUBE_API}/play/options/${encodeURIComponent(clean)}/?format=json&no_404=true`;
	const { notFound, json } = await getJson(url, { allowNotFound: true });
	if (notFound || !json) {
		return { gone: true, restricted: false, hlsUrl: null, reason: 'видео удалено (404)' };
	}
	if (json.detail) {
		const errType = String(json.detail?.type || '');
		const errText = String(json.detail?.description || json.detail?.title || errType || 'недоступно');
		if (/not_found|deleted|removed/i.test(errType)) {
			return { gone: true, restricted: false, hlsUrl: null, reason: errText };
		}
		return { gone: false, restricted: true, hlsUrl: null, reason: errText };
	}
	const hlsUrl = json.video_balancer?.m3u8 || json.live_streams?.hls?.[0]?.url || null;
	if (!hlsUrl) {
		return { gone: false, restricted: false, hlsUrl: null, reason: 'в play/options нет video_balancer.m3u8' };
	}
	return { gone: false, restricted: false, hlsUrl };
}

/** Проверить канал Rutube и узнать его отображаемое название (для моста Twitch/Telegram). */
export async function resolveRutubeChannel(ref) {
	const id = String(ref?.channelId || '').trim();
	if (!/^\d+$/.test(id)) return null;
	try {
		const vids = await channelVideos(id, { maxPages: 1 });
		if (!vids.length) return null;
		return {
			channelId: id,
			title: vids[0]?.channelTitle || `channel_${id}`,
		};
	} catch {
		return null;
	}
}
