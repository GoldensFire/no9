// VK Видео Live (live.vkvideo.ru, бывш. VK Play Live): открытый REST API
// без авторизации и ключей.
//
// Все эндпоинты проверены живыми запросами 01.12.2026:
//   - /v1/catalog/public_video_streams/category/{catId}/record/ — все VOD категории SIGame
//   - /v1/catalog/public_video_streams/category/{catId}/stream/ — живые стримы категории
//   - /v1/catalog/public_video_streams/category/{catId}/clip/   — клипы категории
//   - /v1/blog/{blogUrl}/public_video_stream/record/            — все VOD канала
//   - /v1/blog/{blogUrl}/public_video_stream/record/{recordId}  — детали, живость и HLS URL

export const VKLIVE_API = 'https://api.live.vkvideo.ru';
export const VKLIVE_SIGAME_CATEGORY_ID = '0073f9d5-cc49-4a92-b93f-6d6ce6f233eb';
export const VKLIVE_MIN_LENGTH_S = 900;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const VKLIVE_HEADERS = {
	'User-Agent': UA,
	Origin: 'https://live.vkvideo.ru',
	Referer: 'https://live.vkvideo.ru/',
};

const FETCH_TIMEOUT_MS = 25_000;
const sleep = ms => new Promise(res => setTimeout(res, ms));

const RESERVED_SLUGS = new Set([
	'app', 'catalog', 'search', 'category', 'categories', 'about', 'settings',
	'profile', 'subscriptions', 'following', 'auth', 'login', 'logout',
	'rules', 'docs', 'help', 'support', 'terms', 'privacy', 'embed',
]);

async function getJson(url, { tries = 3, allowNotFound = false } = {}) {
	for (let i = 1; ; i++) {
		try {
			const r = await fetch(url, { headers: VKLIVE_HEADERS, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
			if (allowNotFound && (r.status === 404 || r.status === 410)) {
				return { notFound: true, status: r.status, json: null };
			}
			const text = await r.text();
			if (r.status >= 500 || r.status === 429) throw new Error(`VK Live HTTP ${r.status}`);
			if (!r.ok) {
				throw Object.assign(new Error(`VK Live HTTP ${r.status}: ${text.slice(0, 160)}`), { final: true, status: r.status });
			}
			return { notFound: false, status: r.status, json: JSON.parse(text) };
		} catch (e) {
			if (e.final || i >= tries) throw e;
			await sleep(1200 * i);
		}
	}
}

/** Разобрать ссылку на канал VK Видео Live (из Twitch socialMedias / панелей). */
export function parseVkliveBlogUrl(rawUrl) {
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
	if (host !== 'live.vkvideo.ru' && host !== 'live.vkplay.ru' && host !== 'vkplay.live') return null;
	const parts = u.pathname.split('/').filter(Boolean);
	if (!parts.length) return null;
	const blog = parts[0].trim();
	if (!blog || RESERVED_SLUGS.has(blog.toLowerCase()) || !/^[a-zA-Z0-9_.-]{2,80}$/.test(blog)) return null;
	return { blogUrl: blog, key: blog.toLowerCase() };
}

/**
 * Разобрать ссылку или идентификатор записи VK Видео Live:
 *   - vkl:peacedenis/d142229b-...
 *   - peacedenis/d142229b-...
 *   - https://live.vkvideo.ru/peacedenis/record/d142229b-...
 *   - https://live.vkvideo.ru/app/embed/peacedenis/d142229b-...
 */
export function parseVkliveRecordRef(raw) {
	if (!raw) return null;
	const s = String(raw).trim();
	const urlMatch = /(?:live\.(?:vkvideo|vkplay)\.ru|vkplay\.live)\/(?:app\/embed\/)?([^/?#]+)\/(?:record\/)?([0-9a-f-]{16,})/i.exec(s);
	if (urlMatch) {
		return { blogUrl: urlMatch[1], recordId: urlMatch[2], vodId: `vkl:${urlMatch[1]}/${urlMatch[2]}` };
	}
	if (/^https?:\/\//i.test(s)) return null;
	const clean = s.startsWith('vkl:') ? s.slice(4) : s;
	const slash = clean.indexOf('/');
	if (slash > 0) {
		const blogUrl = clean.slice(0, slash).trim();
		const recordId = clean.slice(slash + 1).trim();
		if (/^[a-zA-Z0-9_.-]{2,80}$/.test(blogUrl) && /^[0-9a-f-]{16,}$/i.test(recordId)) {
			return { blogUrl, recordId, vodId: `vkl:${blogUrl}/${recordId}` };
		}
	}
	return null;
}

/** Публичная ссылка на запись VK Видео Live. */
export function vkliveRecordUrl(v) {
	const blog = v.channelId || '';
	const rec = v.recordId || String(v.id || '').split('/').slice(1).join('/');
	return `https://live.vkvideo.ru/${encodeURIComponent(blog)}/record/${encodeURIComponent(rec)}`;
}

/** Привести объект записи VK Видео Live к единому формату сканера. */
export function normalizeRecord(rec, fallbackBlogUrl = '') {
	if (!rec || !rec.id) return null;
	const blogUrl = String(rec.blog?.blogUrl || fallbackBlogUrl || '').trim();
	if (!blogUrl) return null;
	const recordId = String(rec.id).trim();
	const channelTitle = String(rec.blog?.owner?.nick || rec.blog?.title || blogUrl).trim();
	const startSec = Number(rec.startTime || rec.createdAt || 0);
	const publishedAt = startSec > 1e12 ? startSec : (startSec > 0 ? startSec * 1000 : 0);
	const embedUrl = rec.embedUrl
		? String(rec.embedUrl).replace('https://live.vkplay.ru/', 'https://live.vkvideo.ru/')
		: `https://live.vkvideo.ru/app/embed/${encodeURIComponent(blogUrl)}/${encodeURIComponent(recordId)}`;
	const views = rec.count?.views != null && Number.isFinite(Number(rec.count.views))
		? Number(rec.count.views)
		: null;
	const viewAllowed = rec.accessRestrictions?.view?.allowed !== false;
	return {
		vodId: `vkl:${blogUrl}/${recordId}`,
		id: `${blogUrl}/${recordId}`,
		recordId,
		channelId: blogUrl,
		channelTitle,
		title: String(rec.title || '').trim(),
		description: String(rec.description || '').trim(),
		publishedAt,
		length: Math.round(Number(rec.duration || 0)),
		views,
		category: String(rec.category?.title || '').trim(),
		hasAccess: rec.hasAccess !== false && viewAllowed,
		isHidden: Boolean(rec.isHidden),
		denyReason: String(rec.accessRestrictions?.view?.denyReason || ''),
		processState: String(rec.processState || ''),
		embedUrl,
		embeddable: rec.hasAccess !== false && viewAllowed && !rec.isHidden,
	};
}

/** Все VOD категории SIGame (по 50 на страницу). */
export async function categoryRecords({ categoryId = VKLIVE_SIGAME_CATEGORY_ID, maxPages = 40, since = 0 } = {}) {
	const out = [];
	const seen = new Set();
	let offset = 0;

	for (let page = 0; page < maxPages; page++) {
		if (page > 0) await sleep(180);
		const url = `${VKLIVE_API}/v1/catalog/public_video_streams/category/${encodeURIComponent(categoryId)}/record/?limit=50&offset=${offset}`;
		const { json } = await getJson(url);
		const records = json?.data?.records || [];
		if (!records.length) break;

		let allOlder = since > 0;
		for (const raw of records) {
			const v = normalizeRecord(raw);
			if (!v || seen.has(v.vodId)) continue;
			seen.add(v.vodId);
			if (since > 0 && v.publishedAt > 0 && v.publishedAt < since) continue;
			allOlder = false;
			out.push(v);
		}

		if (json?.extra?.isLast || allOlder) break;
		const nextOffset = Number(json?.extra?.offset ?? (offset + records.length));
		if (!Number.isFinite(nextOffset) || nextOffset <= offset) break;
		offset = nextOffset;
	}
	return out;
}

/** Каналы из свежих клипов категории SIGame. */
export async function categoryClips({ categoryId = VKLIVE_SIGAME_CATEGORY_ID, limit = 50 } = {}) {
	const url = `${VKLIVE_API}/v1/catalog/public_video_streams/category/${encodeURIComponent(categoryId)}/clip/?limit=${limit}`;
	const { json } = await getJson(url);
	const byId = new Map();
	for (const clip of json?.data?.clips || []) {
		const blogUrl = String(clip?.blog?.blogUrl || '').trim();
		if (!blogUrl) continue;
		const title = String(clip?.blog?.owner?.nick || clip?.blog?.title || blogUrl).trim();
		byId.set(blogUrl.toLowerCase(), { channelId: blogUrl, title, source: 'clip' });
	}
	return [...byId.values()];
}

/** Живые стримы категории SIGame прямо сейчас. */
export async function categoryLiveStreams({ categoryId = VKLIVE_SIGAME_CATEGORY_ID, limit = 50 } = {}) {
	const url = `${VKLIVE_API}/v1/catalog/public_video_streams/category/${encodeURIComponent(categoryId)}/stream/?limit=${limit}`;
	const { json } = await getJson(url);
	const byId = new Map();
	for (const item of json?.data?.streamBlogs || []) {
		const blog = item?.blog || item;
		const blogUrl = String(blog?.blogUrl || '').trim();
		if (!blogUrl) continue;
		const title = String(blog?.owner?.nick || blog?.title || blogUrl).trim();
		byId.set(blogUrl.toLowerCase(), { channelId: blogUrl, title, source: 'live' });
	}
	return [...byId.values()];
}

/** Записи конкретного канала (ловит SIGame под чужими категориями). */
export async function channelRecords(blogUrl, { maxPages = 3, since = 0 } = {}) {
	const out = [];
	const seen = new Set();
	let offset = 0;

	for (let page = 0; page < maxPages; page++) {
		if (page > 0) await sleep(150);
		const url = `${VKLIVE_API}/v1/blog/${encodeURIComponent(blogUrl)}/public_video_stream/record/?limit=50&offset=${offset}`;
		const { notFound, json } = await getJson(url, { allowNotFound: true });
		if (notFound) break;
		const records = json?.data?.records || [];
		if (!records.length) break;

		let allOlder = since > 0;
		for (const raw of records) {
			const v = normalizeRecord(raw, blogUrl);
			if (!v || seen.has(v.vodId)) continue;
			seen.add(v.vodId);
			if (since > 0 && v.publishedAt > 0 && v.publishedAt < since) continue;
			allOlder = false;
			out.push(v);
		}

		if (json?.extra?.isLast || allOlder) break;
		const nextOffset = Number(json?.extra?.offset ?? (offset + records.length));
		if (!Number.isFinite(nextOffset) || nextOffset <= offset) break;
		offset = nextOffset;
	}
	return out;
}

/**
 * Подробности записи, проверка живости и прямой HLS URL (ondemand_hls).
 *
 * @returns {Promise<{ gone: boolean, restricted: boolean, record: object|null, hlsUrl: string|null }>}
 */
export async function getRecordDetails(blogUrl, recordId) {
	const url = `${VKLIVE_API}/v1/blog/${encodeURIComponent(blogUrl)}/public_video_stream/record/${encodeURIComponent(recordId)}`;
	const { notFound, json } = await getJson(url, { allowNotFound: true });
	if (notFound || !json?.data?.record) {
		return { gone: true, restricted: false, record: null, hlsUrl: null };
	}
	const raw = json.data.record;
	const record = normalizeRecord(raw, blogUrl);
	if (raw.hasAccess === false || raw.isHidden === true || raw.accessRestrictions?.view?.allowed === false) {
		return { gone: false, restricted: true, record, hlsUrl: null };
	}
	const playerUrls = raw.data?.[0]?.playerUrls || [];
	const hls = playerUrls.find(p => p?.type === 'ondemand_hls' && p.url)?.url
		|| playerUrls.find(p => /hls/i.test(p?.type || '') && p.url)?.url
		|| null;
	return { gone: false, restricted: false, record, hlsUrl: hls };
}
