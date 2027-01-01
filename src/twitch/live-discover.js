// Живые стримы Twitch (SIGame + русскоязычный Just Chatting) и снятие
// одного свежего кадра из прямого эфира без API-ключей.
//
// Как работает:
//   - список живых стримов забирается через открытый Twitch GQL (тот же клиент,
//     что в src/twitch/twitch.js — ключи TWITCH_CLIENT_ID/SECRET не требуются);
//   - токен HLS запрашивается с playerType: "embed" (запасной: "frontpage"),
//     благодаря чему Twitch отдаёт живые сегменты без 30-секундной рекламы;
//   - для уже записываемого канала кадр снимается прямо с хвоста растущего
//     .ts-файла (`ffmpeg -sseof -4`) — без лишнего трафика и второй сессии к Twitch.
//
// Только для Node (тянет node:child_process и node:fs).

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { isSigame, isSvoyakShow, SIGAME_TITLE_RE } from './plan.js';
import { MINI_FILTER } from './showman.js';
import { gql, HEADERS } from './twitch.js';

const execFileAsync = promisify(execFile);
const FFMPEG = process.env.FFMPEG || 'ffmpeg';

const FETCH_TIMEOUT_MS = 15_000;
const MAX_SIGAME_PAGES = 10;
const MAX_JC_PAGES = 10;
const HELIX_LIVE_QUERIES = ['sigame', 'сигейм', 'си гейм', 'сигаме', 'сишечка', 'своя игра', 'свою игру', 'свояк', 'своячок'];
const GQL_LIVE_TAGS = ['sigame', 'сигейм', 'свояигра', 'свояк'];
const CIS_LANGS = new Set(['', 'ru', 'uk', 'be', 'kk']);

let helixTokenCache = { token: '', expiresAt: 0 };

async function getHelixAppToken(forceRefresh = false) {
	const clientId = String(process.env.TWITCH_CLIENT_ID || '').trim();
	const clientSecret = String(process.env.TWITCH_CLIENT_SECRET || '').trim();
	if (!clientId || !clientSecret) return null;
	if (!forceRefresh && helixTokenCache.token && Date.now() < helixTokenCache.expiresAt - 60_000) {
		return { clientId, token: helixTokenCache.token };
	}
	const body = new URLSearchParams({
		client_id: clientId,
		client_secret: clientSecret,
		grant_type: 'client_credentials',
	});
	const res = await fetch('https://id.twitch.tv/oauth2/token', {
		method: 'POST',
		body,
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
	});
	if (!res.ok) throw new Error(`Twitch OAuth HTTP ${res.status}`);
	const data = await res.json();
	if (!data?.access_token) throw new Error('Twitch OAuth не вернул access_token');
	helixTokenCache = {
		token: String(data.access_token),
		expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
	};
	return { clientId, token: helixTokenCache.token };
}

async function helixGet(endpoint, retry = true) {
	const auth = await getHelixAppToken(!retry);
	if (!auth) return null;
	const res = await fetch(`https://api.twitch.tv/helix/${endpoint}`, {
		headers: {
			'Client-Id': auth.clientId,
			Authorization: `Bearer ${auth.token}`,
		},
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
	});
	if (res.status === 401 && retry) {
		return helixGet(endpoint, false);
	}
	if (!res.ok) throw new Error(`Helix HTTP ${res.status}`);
	return res.json();
}

async function fetchHelixLiveByTitle(byLogin) {
	const auth = await getHelixAppToken();
	if (!auth) return 0;

	const candidates = new Map();
	for (const q of HELIX_LIVE_QUERIES) {
		const data = await helixGet(`search/channels?query=${encodeURIComponent(q)}&live_only=true&first=100`);
		for (const ch of data?.data || []) {
			if (!ch?.is_live) continue;
			const login = String(ch.broadcaster_login || '').trim().toLowerCase();
			if (!login || byLogin.has(login) || candidates.has(login)) continue;
			const title = String(ch.title || '');
			const game = String(ch.game_name || '');
			const tags = Array.isArray(ch.tags) ? ch.tags.map(t => String(t || '')).filter(Boolean) : [];
			const matched = isSigame(game) || SIGAME_TITLE_RE.test(title) || tags.some(t => SIGAME_TITLE_RE.test(t));
			if (!matched || isSvoyakShow({ game, title })) continue;
			const lang = String(ch.broadcaster_language || '').toLowerCase();
			if (!isSigame(game) && !CIS_LANGS.has(lang) && !/[а-яё]/i.test(title)) continue;
			candidates.set(login, {
				id: '',
				channel: login,
				channelName: String(ch.display_name || login),
				title,
				game,
				viewers: 0,
				startedAt: ch.started_at ? Date.parse(ch.started_at) : Date.now(),
				archiveVideoId: null,
				archiveVideoStatus: null,
				tags,
				source: 'helix_search',
			});
		}
	}

	if (!candidates.size) return 0;

	// Добираем точный viewer_count и stream.id одним батчем /helix/streams
	const logins = [...candidates.keys()];
	for (let i = 0; i < logins.length; i += 100) {
		const chunk = logins.slice(i, i + 100);
		const qs = chunk.map(l => `user_login=${encodeURIComponent(l)}`).join('&');
		try {
			const sd = await helixGet(`streams?${qs}&first=100`);
			for (const s of sd?.data || []) {
				const login = String(s.user_login || '').trim().toLowerCase();
				const item = candidates.get(login);
				if (!item) continue;
				item.id = String(s.id || '');
				item.viewers = Number.isFinite(s.viewer_count) ? s.viewer_count : 0;
				if (s.title) item.title = String(s.title);
				if (s.game_name) item.game = String(s.game_name);
				if (s.started_at) item.startedAt = Date.parse(s.started_at);
				if (Array.isArray(s.tags) && s.tags.length) item.tags = s.tags.map(String);
			}
		} catch {}
	}

	let added = 0;
	for (const [login, item] of candidates) {
		if (!byLogin.has(login)) {
			byLogin.set(login, item);
			added++;
		}
	}
	return added;
}

const STREAM_NODE = `
	id
	title
	viewersCount
	createdAt
	archiveVideo { id status }
	broadcaster { login displayName }
	freeformTags { name }
`;

function toStreamItem(node, game, source) {
	const login = String(node?.broadcaster?.login || '').trim().toLowerCase();
	if (!login) return null;
	const av = node?.archiveVideo;
	return {
		id: String(node.id || ''),
		channel: login,
		channelName: String(node.broadcaster?.displayName || login),
		title: String(node.title || ''),
		game,
		viewers: Number.isFinite(node.viewersCount) ? node.viewersCount : 0,
		startedAt: node.createdAt ? Date.parse(node.createdAt) : Date.now(),
		archiveVideoId: av?.id ? String(av.id) : null,
		archiveVideoStatus: av?.status ? String(av.status) : null,
		tags: (node.freeformTags || []).map(t => String(t?.name || '')).filter(Boolean),
		source,
	};
}

/**
 * Все текущие прямые эфиры категории SIGame и (опционально) русскоязычного
 * Just Chatting с упоминанием SIGame/Своей игры в заголовке или тегах.
 *
 * @param {{ includeJustChatting?: boolean, channels?: string[]|null }} [opts]
 * @returns {Promise<{ streams: Array, sigameCount: number, jcCount: number, errors: string[] }>}
 */
export async function fetchLiveStreams({ includeJustChatting = true, channels = null } = {}) {
	const errors = [];
	const byLogin = new Map();

	if (Array.isArray(channels) && channels.length > 0) {
		for (const raw of channels) {
			const login = String(raw || '').trim().toLowerCase();
			if (!login) continue;
			try {
				const d = await gql(`query($l:String!){
					user(login:$l){
						login displayName
						stream { id title viewersCount createdAt archiveVideo { id status } game { name } freeformTags { name } }
					}
				}`, { l: login });
				const u = d?.user;
				if (u?.stream) {
					const av = u.stream.archiveVideo;
					byLogin.set(login, {
						id: String(u.stream.id || ''),
						channel: login,
						channelName: String(u.displayName || login),
						title: String(u.stream.title || ''),
						game: String(u.stream.game?.name || ''),
						viewers: Number.isFinite(u.stream.viewersCount) ? u.stream.viewersCount : 0,
						startedAt: u.stream.createdAt ? Date.parse(u.stream.createdAt) : Date.now(),
						archiveVideoId: av?.id ? String(av.id) : null,
						archiveVideoStatus: av?.status ? String(av.status) : null,
						tags: (u.stream.freeformTags || []).map(t => String(t?.name || '')).filter(Boolean),
						source: 'manual',
					});
				}
			} catch (e) {
				errors.push(`канал ${login}: ${e.message}`);
			}
		}
		return { streams: [...byLogin.values()], sigameCount: byLogin.size, jcCount: 0, searchCount: 0, errors };
	}

	let sigameCount = 0;
	try {
		let after = null;
		for (let page = 0; page < MAX_SIGAME_PAGES; page++) {
			const d = await gql(`query($a:Cursor){
				game(name:"SIGame"){
					streams(first:100, after:$a){
						edges { cursor node { ${STREAM_NODE} } }
						pageInfo { hasNextPage }
					}
				}
			}`, { a: after });
			const box = d?.game?.streams;
			const edges = box?.edges || [];
			for (const e of edges) {
				const item = toStreamItem(e?.node, 'SIGame', 'sigame');
				if (item && !byLogin.has(item.channel)) {
					byLogin.set(item.channel, item);
					sigameCount++;
				}
			}
			if (!box?.pageInfo?.hasNextPage || !edges.length) break;
			after = edges.at(-1).cursor;
		}
	} catch (e) {
		errors.push(`категория SIGame: ${e.message}`);
	}

	let jcCount = 0;
	if (includeJustChatting) {
		try {
			let after = null;
			for (let page = 0; page < MAX_JC_PAGES; page++) {
				const d = await gql(`query($a:Cursor){
					game(name:"Just Chatting"){
						streams(first:100, after:$a, options:{languages:["RU"]}){
							edges { cursor node { ${STREAM_NODE} } }
							pageInfo { hasNextPage }
						}
					}
				}`, { a: after });
				const box = d?.game?.streams;
				const edges = box?.edges || [];
				for (const e of edges) {
					const item = toStreamItem(e?.node, 'Just Chatting', 'just_chatting');
					if (!item || byLogin.has(item.channel)) continue;
					const matched = SIGAME_TITLE_RE.test(item.title) || item.tags.some(t => SIGAME_TITLE_RE.test(t));
					if (!matched || isSvoyakShow({ game: 'Just Chatting', title: item.title })) continue;
					byLogin.set(item.channel, item);
					jcCount++;
				}
				if (!box?.pageInfo?.hasNextPage || !edges.length) break;
				after = edges.at(-1).cursor;
			}
		} catch (e) {
			errors.push(`Just Chatting RU: ${e.message}`);
		}
	}

	let searchCount = 0;
	if (includeJustChatting) {
		try {
			searchCount += await fetchHelixLiveByTitle(byLogin);
		} catch (e) {
			errors.push(`Helix поиск: ${e.message}`);
		}

		for (const tag of GQL_LIVE_TAGS) {
			try {
				const d = await gql(`query($t:String!){
					streams(first:50, options:{languages:[RU], freeformTags:[$t]}){
						edges { node { ${STREAM_NODE} game { name } } }
					}
				}`, { t: tag });
				for (const e of d?.streams?.edges || []) {
					const gameName = String(e?.node?.game?.name || '');
					const item = toStreamItem(e?.node, gameName, 'gql_tag');
					if (!item || byLogin.has(item.channel)) continue;
					if (isSvoyakShow({ game: gameName, title: item.title })) continue;
					byLogin.set(item.channel, item);
					searchCount++;
				}
			} catch (e) {
				errors.push(`GQL тег ${tag}: ${e.message}`);
			}
		}
	}

	// Сначала каналы с большим числом зрителей (обычно стабильнее битрейт и интереснее)
	const streams = [...byLogin.values()].sort((a, b) => b.viewers - a.viewers);
	return { streams, sigameCount, jcCount, searchCount, errors };
}

async function fetchWithTimeout(url, opts = {}) {
	return fetch(url, {
		...opts,
		headers: { ...HEADERS, ...(opts.headers || {}) },
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
	});
}

function pickMasterVariant(masterText) {
	const variants = [];
	const lines = masterText.split('\n');
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
		const url = lines.slice(i + 1).find(l => l.startsWith('https://'))?.trim();
		if (!url) continue;
		const res = /RESOLUTION=(\d+)x(\d+)/.exec(line);
		const height = res ? Number(res[2]) : 0;
		const video = /VIDEO="([^"]+)"/.exec(line)?.[1] || '';
		const codecs = /CODECS="([^"]+)"/.exec(line)?.[1] || '';
		if (video === 'audio_only' || /^mp4a/.test(codecs)) continue;
		variants.push({ url, height, video });
	}
	if (!variants.length) return null;
	// Для OCR 720p идеально: 1280×720, сегмент весит 300–600 КБ вместо 1,5 МБ
	return variants.find(v => v.height === 720 || /^720p/.test(v.video))
		|| variants.find(v => v.height >= 720 && v.height <= 1080)
		|| variants.find(v => v.video === 'chunked')
		|| variants[0];
}

function pickLiveSegment(playlistText, playlistUrl) {
	const lines = playlistText.split('\n');
	const base = playlistUrl.slice(0, playlistUrl.lastIndexOf('/') + 1);
	const resolveUrl = raw => (/^https?:\/\//i.test(raw) ? raw : base + raw);
	const liveSegs = [];
	const fallbackSegs = [];
	let initUrl = null;
	let inAd = false;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trim();
		if (!line) continue;
		if (line.startsWith('#EXT-X-MAP:')) {
			const uri = /URI="([^"]+)"/.exec(line)?.[1];
			if (uri && !inAd) initUrl = resolveUrl(uri);
			continue;
		}
		if (line.startsWith('#EXT-X-DATERANGE:') && /twitch-stitched-ad|twitch-ad-quartile|Amazon\|/i.test(line)) {
			inAd = true;
			continue;
		}
		if (line.startsWith('#EXTINF:')) {
			const isAdLine = /Amazon\||stitched-ad/i.test(line);
			const isLiveLine = /,\s*live\b/i.test(line);
			if (isLiveLine) inAd = false;
			const nextUrl = lines.slice(i + 1).find(l => l.trim().startsWith('https://'))?.trim();
			if (!nextUrl) continue;
			if (!isAdLine && isLiveLine) {
				liveSegs.push({ url: nextUrl, initUrl });
			} else if (!isAdLine && !inAd) {
				fallbackSegs.push({ url: nextUrl, initUrl });
			}
		}
	}

	const pool = liveSegs.length ? liveSegs : fallbackSegs;
	return pool.length ? pool.at(-1) : null;
}

async function decodeFrame(inputPath, pngPath, rgbPath, extraInputArgs = []) {
	try {
		await execFileAsync(FFMPEG, [
			'-hide_banner', '-loglevel', 'error', '-y',
			...extraInputArgs,
			'-i', inputPath,
			'-filter_complex', MINI_FILTER,
			'-map', '[full]', '-frames:v', '1', pngPath,
			'-map', '[left]', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', rgbPath,
		], { timeout: 20_000, windowsHide: true });
	} catch (err) {
		const stderr = String(err?.stderr || '').trim().split(/\r?\n/).map(l => l.trim()).filter(Boolean).at(-1) || '';
		throw new Error(stderr ? stderr.slice(0, 160) : (err?.killed ? 'таймаут ffmpeg' : 'сбой ffmpeg'));
	}
	if (!fs.existsSync(pngPath) || fs.statSync(pngPath).size === 0) {
		throw new Error('ffmpeg не дал кадра');
	}
	return fs.existsSync(rgbPath) ? fs.readFileSync(rgbPath) : null;
}

/**
 * Снять 1 свежий кадр прямого эфира канала через HLS (без рекламы).
 *
 * @param {string} login логин канала Twitch
 * @param {string} pngPath куда сохранить кадр 1280×720
 * @returns {Promise<{ bytes: number, rgb: Buffer|null, variant: string }>}
 */
export async function grabLiveFrame(login, pngPath) {
	let seg = null;
	let variantName = '';
	let lastErr = 'нет живых сегментов';

	for (const playerType of ['embed', 'frontpage']) {
		try {
			const d = await gql(`query($l:String!,$pt:String!){
				streamPlaybackAccessToken(channelName:$l, params:{platform:"web", playerBackend:"mediaplayer", playerType:$pt}){
					value signature
				}
			}`, { l: login, pt: playerType });
			const tok = d?.streamPlaybackAccessToken;
			if (!tok?.value || !tok?.signature) {
				lastErr = 'нет токена эфира';
				continue;
			}
			const usherUrl = `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(login)}.m3u8`
				+ `?allow_source=true&allow_audio_only=false&fast_bread=true`
				+ `&player_backend=mediaplayer&supported_codecs=h264`
				+ `&sig=${tok.signature}&token=${encodeURIComponent(tok.value)}`;
			const mr = await fetchWithTimeout(usherUrl);
			const master = await mr.text();
			if (mr.status === 404) throw Object.assign(new Error('канал не в эфире'), { offline: true });
			if (mr.status === 403) throw Object.assign(new Error('только для подписчиков'), { subonly: true });
			if (!mr.ok || !master.startsWith('#EXTM3U')) {
				lastErr = `usher HTTP ${mr.status}`;
				continue;
			}
			const v = pickMasterVariant(master);
			if (!v) {
				lastErr = 'в плейлисте нет видео';
				continue;
			}
			variantName = v.video || `${v.height}p`;
			const pr = await fetchWithTimeout(v.url);
			const pl = await pr.text();
			if (!pr.ok || !pl.startsWith('#EXTM3U')) {
				lastErr = `плейлист HTTP ${pr.status}`;
				continue;
			}
			seg = pickLiveSegment(pl, v.url);
			if (seg) break;
			lastErr = 'в плейлисте только реклама';
		} catch (e) {
			if (e.offline || e.subonly) throw e;
			lastErr = e.message;
		}
	}

	if (!seg) throw new Error(lastErr);

	const sr = await fetchWithTimeout(seg.url);
	if (!sr.ok) throw new Error(`сегмент HTTP ${sr.status}`);
	let buf = Buffer.from(await sr.arrayBuffer());
	if (!buf.length) throw new Error('пустой сегмент');

	let totalBytes = buf.length;
	if (seg.initUrl) {
		const ir = await fetchWithTimeout(seg.initUrl);
		if (!ir.ok) throw new Error(`init HTTP ${ir.status}`);
		const initBuf = Buffer.from(await ir.arrayBuffer());
		totalBytes += initBuf.length;
		buf = Buffer.concat([initBuf, buf]);
	}

	const rawPath = pngPath + (seg.initUrl ? '.mp4' : '.ts');
	const rgbPath = pngPath + '.rgb';
	try {
		fs.writeFileSync(rawPath, buf);
		const rgb = await decodeFrame(rawPath, pngPath, rgbPath);
		return { bytes: totalBytes, rgb, variant: variantName };
	} finally {
		fs.rmSync(rawPath, { force: true });
		fs.rmSync(rgbPath, { force: true });
	}
}

/**
 * Проверить, сохраняет ли канал открытую запись (VOD) текущего эфира на Twitch.
 *
 * Twitch возвращает `stream.archiveVideo` (со статусом `RECORDING`) только тогда,
 * когда у стримера включено «Сохранять прошедшие трансляции» И «Всегда публиковать VOD».
 * Если VOD включён, дополнительно проверяем usher: статус 403 означает sub-only VOD
 * (недоступен без подписки → надо записывать вживую).
 *
 * @param {string} login логин канала Twitch
 * @returns {Promise<{ savesVod: boolean|null, access: 'public'|'subonly'|'no_vod'|'unknown', vodId: string|null }>}
 */
export async function checkLiveVodAvailability(login) {
	const clean = String(login || '').trim().toLowerCase();
	if (!clean) return { savesVod: null, access: 'unknown', vodId: null };

	try {
		const d = await gql(`query($l:String!){
			user(login:$l){
				stream { id archiveVideo { id status } }
				videos(first:1, type:ARCHIVE, sort:TIME){ edges{ node{ id status } } }
			}
		}`, { l: clean });

		const av = d?.user?.stream?.archiveVideo;
		const latest = d?.user?.videos?.edges?.[0]?.node;
		const vodId = av?.id
			? String(av.id)
			: (latest?.status === 'RECORDING' && latest?.id ? String(latest.id) : null);

		if (!vodId) {
			return { savesVod: false, access: 'no_vod', vodId: null };
		}

		const td = await gql(`query($id:ID!){
			videoPlaybackAccessToken(id:$id, params:{platform:"web", playerBackend:"mediaplayer", playerType:"site"}){
				value signature
			}
		}`, { id: vodId });
		const tok = td?.videoPlaybackAccessToken;
		if (!tok?.value || !tok?.signature) {
			return { savesVod: true, access: 'unknown', vodId };
		}

		const usherUrl = `https://usher.ttvnw.net/vod/${encodeURIComponent(vodId)}.m3u8`
			+ `?allow_source=true&allow_audio_only=true&playlist_include_framerate=true`
			+ `&player_backend=mediaplayer&supported_codecs=h264`
			+ `&sig=${tok.signature}&token=${encodeURIComponent(tok.value)}`;
		const ur = await fetchWithTimeout(usherUrl);
		if (ur.status === 403) {
			return { savesVod: true, access: 'subonly', vodId };
		}
		if (ur.ok) {
			const text = await ur.text();
			if (text.startsWith('#EXTM3U')) {
				return { savesVod: true, access: 'public', vodId };
			}
		}
		return { savesVod: true, access: 'unknown', vodId };
	} catch {
		return { savesVod: null, access: 'unknown', vodId: null };
	}
}

/**
 * Снять свежий кадр с хвоста уже идущей локальной .ts-записи без сети.
 * Возвращает null, если файл ещё слишком маленький или не читается.
 *
 * @param {string} tsPath путь к записываемому .ts
 * @param {string} pngPath куда сохранить кадр 1280×720
 * @returns {Promise<{ bytes: number, rgb: Buffer|null } | null>}
 */
export async function grabTailFrame(tsPath, pngPath) {
	if (!tsPath || !fs.existsSync(tsPath)) return null;
	const size = fs.statSync(tsPath).size;
	if (size < 256 * 1024) return null;
	const rgbPath = pngPath + '.rgb';
	try {
		const rgb = await decodeFrame(tsPath, pngPath, rgbPath, ['-sseof', '-4']);
		return { bytes: 0, rgb };
	} catch {
		return null;
	} finally {
		fs.rmSync(rgbPath, { force: true });
	}
}
