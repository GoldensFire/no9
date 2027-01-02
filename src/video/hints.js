// Кэш распознанных строк OCR / Gemini (video_ocr_hints) для SIGame-видео без опознанного пака.
//
// Зачем: в базе тысячи подтверждённых SIGame-записей (signs >= 5), чей пак ещё не был
// выложен в библиотеку в момент сканирования (или не проходил старый verdict.js).
// Сохраняем ~1–2 КБ gzip-подсказок на видео — и раз в неделю на VPS за 5–10 секунд CPU
// (0 сети, 0 ffmpeg, 0 OCR, 0 Gemini) пересчитываем judge() по свежему словарю sibase.db.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { askRows } from '../../scripts/deploy/d1.js';
import { streamPlatformOf } from '../stream-platform.js';
import { buildIndexAuto } from '../twitch/index.js';
import { frameWords, marksOf, themeWordsOf } from '../twitch/marks.js';
import { analyzeFrame } from '../twitch/match.js';
import { linkGames, notifyStreamOwners, savePackStreams } from '../twitch/store.js';
import { collectHits, collectNames, collectQuestionHits, judge } from '../twitch/verdict.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const MAX_HINT_FRAMES = 90;
const MAX_LINES_PER_FRAME = 32;
const MAX_LINE_LEN = 140;
const MAX_B64_LEN = 32_000;

const HINTS_SCHEMA = [
	`CREATE TABLE IF NOT EXISTS video_ocr_hints (
		vod_id TEXT PRIMARY KEY,
		platform TEXT NOT NULL,
		lines_gz TEXT NOT NULL,
		updated_at INTEGER NOT NULL
	)`,
	'CREATE INDEX IF NOT EXISTS ix_video_ocr_hints_plat ON video_ocr_hints (platform, updated_at)',
];

const str = v => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const num = v => (v != null && v !== '' && Number.isFinite(Number(v)) ? String(Math.round(Number(v))) : 'NULL');

let schemaReady = false;

export async function ensureHintsSchema() {
	if (schemaReady) return;
	for (const sql of HINTS_SCHEMA) await askRows(sql);
	schemaReady = true;
}

function subsample(arr, maxLen) {
	if (arr.length <= maxLen) return arr;
	const out = [];
	const step = (arr.length - 1) / (maxLen - 1);
	for (let i = 0; i < maxLen; i++) {
		out.push(arr[Math.round(i * step)]);
	}
	return out;
}

function compactLine(ln) {
	const text = String(ln?.text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_LINE_LEN);
	if (!text) return null;
	const b = ln?.bbox;
	if (b && Number.isFinite(b.x0) && Number.isFinite(b.y0) && Number.isFinite(b.x1) && Number.isFinite(b.y1)) {
		return [text, Math.round(b.x0), Math.round(b.y0), Math.round(b.x1), Math.round(b.y1)];
	}
	return text;
}

function encodePayload(frames, { players = null, hostBot = null } = {}, maxFrames = MAX_HINT_FRAMES) {
	const picked = subsample(frames, maxFrames);
	const f = [];
	for (const fr of picked) {
		const raw = Array.isArray(fr.rawLines) ? fr.rawLines : [];
		const seen = new Set();
		const compact = [];
		for (const ln of raw) {
			const c = compactLine(ln);
			if (!c) continue;
			const key = typeof c === 'string' ? c : c[0];
			if (seen.has(key)) continue;
			seen.add(key);
			compact.push(c);
			if (compact.length >= MAX_LINES_PER_FRAME) break;
		}
		if (compact.length) f.push([Math.round(Number(fr.t || 0)), compact]);
	}
	if (!f.length) return null;

	const payload = { v: 1, f };
	if (Array.isArray(players) && players.length) {
		payload.p = players
			.filter(p => Array.isArray(p) && p[1])
			.slice(0, 30)
			.map(([t, ws]) => [Math.round(Number(t || 0)), String(ws).slice(0, 300)]);
	}
	if (hostBot === 0 || hostBot === 1) payload.hb = hostBot;
	return gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 6 }).toString('base64');
}

/**
 * Упаковать распознанные строки SIGame-кадров в компактную base64(gzip(JSON)) строку.
 *
 * @param {Array<{ t: number, rawLines?: Array<{ text: string, bbox?: object }> }>} frames
 * @param {{ players?: Array<[number, string]> | null, hostBot?: number | null }} [extra]
 * @returns {string | null}
 */
export function packOcrHints(frames, extra = {}) {
	const usable = (frames || []).filter(f => f && Array.isArray(f.rawLines) && f.rawLines.length > 0);
	if (!usable.length) return null;
	let b64 = encodePayload(usable, extra, MAX_HINT_FRAMES);
	if (b64 && b64.length > MAX_B64_LEN) {
		b64 = encodePayload(usable, extra, Math.floor(MAX_HINT_FRAMES / 2));
	}
	if (b64 && b64.length > MAX_B64_LEN) {
		b64 = encodePayload(usable, extra, 24);
	}
	return b64;
}

/** Распаковать base64(gzip(JSON)) обратно в кадры для analyzeFrame(). */
export function unpackOcrHints(linesGz) {
	if (!linesGz) return null;
	try {
		const buf = gunzipSync(Buffer.from(String(linesGz), 'base64'));
		const data = JSON.parse(buf.toString('utf8'));
		if (!data || !Array.isArray(data.f)) return null;
		const frames = data.f.map(([t, compact]) => ({
			t: Number(t || 0),
			rawLines: (Array.isArray(compact) ? compact : []).map(item => (
				Array.isArray(item)
					? { text: String(item[0] || ''), bbox: { x0: item[1], y0: item[2], x1: item[3], y1: item[4] } }
					: { text: String(item || '') }
			)).filter(l => l.text),
		})).filter(fr => fr.rawLines.length > 0);
		return {
			frames,
			players: Array.isArray(data.p) ? data.p : null,
			hostBot: data.hb === 0 || data.hb === 1 ? data.hb : null,
		};
	} catch {
		return null;
	}
}

/** Сохранить/обновить OCR-подсказки для неопознанного SIGame-видео. */
export async function saveOcrHints(vodId, platform, linesGz) {
	if (!vodId || !linesGz) return;
	await ensureHintsSchema();
	const now = Date.now();
	await askRows(`INSERT INTO video_ocr_hints (vod_id, platform, lines_gz, updated_at)
		VALUES (${str(vodId)}, ${str(platform)}, ${str(linesGz)}, ${num(now)})
		ON CONFLICT (vod_id) DO UPDATE SET
			platform = excluded.platform,
			lines_gz = excluded.lines_gz,
			updated_at = excluded.updated_at`);
}

/** Удалить OCR-подсказки (когда пак уже нашёлся или видео умерло). */
export async function deleteOcrHints(vodId) {
	if (!vodId) return;
	await ensureHintsSchema();
	await askRows(`DELETE FROM video_ocr_hints WHERE vod_id = ${str(vodId)}`);
}

/**
 * Синхронизировать video_ocr_hints по итогам сканирования одного видео:
 *   - если пак нашёлся — удаляем старые подсказки (если были);
 *   - если status === 'done', паков 0 и есть ocrHints — сохраняем для будущего пересчёта.
 */
export async function syncVideoOcrHints(vodId, platform, res) {
	if (!vodId || !res) return;
	if (res.status === 'gone') {
		await deleteOcrHints(vodId);
		return;
	}
	if (res.status !== 'done') return;
	if (res.packs?.length > 0) {
		await deleteOcrHints(vodId);
	} else if (res.ocrHints) {
		await saveOcrHints(vodId, platform, res.ocrHints);
	}
}

/** Загрузить метаданные (канал, дата, статус) для пачки vod_id со всех 3 таблиц. */
async function loadVideoAdapters(rows) {
	const twIds = [];
	const ytIds = [];
	const extIds = [];
	for (const r of rows) {
		const id = String(r.vod_id || '');
		const p = r.platform || streamPlatformOf(id);
		if (p === 'twitch') twIds.push(id);
		else if (p === 'youtube') ytIds.push(id.replace(/^yt:/, ''));
		else extIds.push(id);
	}

	const map = new Map();
	for (let i = 0; i < twIds.length; i += 80) {
		const list = twIds.slice(i, i + 80).map(str).join(', ');
		const res = await askRows(`SELECT vod_id, channel, created_at, status FROM twitch_vods WHERE vod_id IN (${list})`);
		for (const r of res) {
			map.set(String(r.vod_id), {
				id: String(r.vod_id),
				channel: String(r.channel || '').toLowerCase(),
				channelName: String(r.channel || ''),
				createdAt: Number(r.created_at || 0),
				status: String(r.status || ''),
			});
		}
	}
	for (let i = 0; i < ytIds.length; i += 80) {
		const list = ytIds.slice(i, i + 80).map(str).join(', ');
		const res = await askRows(`SELECT video_id, channel_id, channel_title, published_at, status FROM youtube_videos WHERE video_id IN (${list})`);
		for (const r of res) {
			const vodId = `yt:${r.video_id}`;
			map.set(vodId, {
				id: vodId,
				channel: String(r.channel_id || ''),
				channelName: String(r.channel_title || r.channel_id || ''),
				createdAt: Number(r.published_at || 0),
				status: String(r.status || ''),
			});
		}
	}
	for (let i = 0; i < extIds.length; i += 80) {
		const list = extIds.slice(i, i + 80).map(str).join(', ');
		const res = await askRows(`SELECT vod_id, channel_id, channel_title, published_at, status FROM ext_videos WHERE vod_id IN (${list})`);
		for (const r of res) {
			map.set(String(r.vod_id), {
				id: String(r.vod_id),
				channel: String(r.channel_id || ''),
				channelName: String(r.channel_title || r.channel_id || ''),
				createdAt: Number(r.published_at || 0),
				status: String(r.status || ''),
			});
		}
	}
	return map;
}

function marksFromHintPlayers(players, pack, themeWords, singlePack) {
	if (!Array.isArray(players) || !players.length) return '';
	const batches = players.map(([t, ws]) => ({
		t: Number(t || 0),
		words: new Set(String(ws || '').split(' ').filter(Boolean)),
	}));
	let own = batches.filter(b => b.words.size && b.t >= pack.from - 600 && b.t <= pack.to + 600);
	if (!own.length && singlePack) own = batches.filter(b => b.words.size);
	if (!own.length) return '';
	const count = new Map();
	for (const b of own) {
		for (const w of b.words) {
			if (themeWords.has(w)) continue;
			count.set(w, (count.get(w) || 0) + 1);
		}
	}
	return [...count]
		.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
		.slice(0, 40)
		.map(([w]) => w)
		.join(' ');
}

/**
 * Оффлайн-пересчёт judge() по накопленным video_ocr_hints против свежего словаря паков:
 * 0 сети, 0 ffmpeg, 0 OCR, 0 Gemini — ~5–10 секунд CPU на тысячи видео.
 *
 * @param {{ db?: string, platform?: string | null, limit?: number, dry?: boolean }} [opts]
 */
export async function rejudgeOcrHints({
	db = process.env.VPS_DB_PATH || path.resolve(root, 'data', 'sibase.db'),
	platform = null,
	limit = Infinity,
	dry = false,
} = {}) {
	const started = Date.now();
	await ensureHintsSchema();
	const index = await buildIndexAuto(db);

	const wherePlat = platform ? `AND h.platform = ${str(platform)}` : '';
	const limSql = Number.isFinite(limit) ? `LIMIT ${Math.max(1, Math.trunc(limit))}` : '';
	const rows = await askRows(`SELECT h.vod_id, h.platform, h.lines_gz
		FROM video_ocr_hints h
		WHERE NOT EXISTS (SELECT 1 FROM pack_streams ps WHERE ps.vod_id = h.vod_id)
			${wherePlat}
		ORDER BY h.updated_at DESC
		${limSql}`);

	if (!rows.length) {
		console.log(`video_ocr_hints: проверять нечего (словарь ${index.packs.size} паков, ${index.ms} мс)`);
		return { checked: 0, matchedVideos: 0, matchedPacks: 0, prunedGone: 0, notified: 0, ms: Date.now() - started };
	}

	const adapters = await loadVideoAdapters(rows);
	let checked = 0;
	let matchedVideos = 0;
	let matchedPacks = 0;
	let prunedGone = 0;
	let notifiedTotal = 0;

	for (const row of rows) {
		const vodId = String(row.vod_id);
		const adapter = adapters.get(vodId);
		if (!adapter || adapter.status === 'gone' || adapter.status === 'restricted') {
			prunedGone++;
			if (!dry) await deleteOcrHints(vodId);
			continue;
		}
		const unpacked = unpackOcrHints(row.lines_gz);
		if (!unpacked?.frames?.length) continue;

		checked++;
		const shot = unpacked.frames.map(f => {
			const an = analyzeFrame(f.rawLines, index);
			return {
				t: f.t,
				matches: an.matches,
				names: an.names,
				qMatches: an.qMatches,
				sign: an.sign,
				words: frameWords(f.rawLines),
			};
		});

		const hits = collectHits(shot);
		const names = collectNames(shot);
		const signs = shot.filter(f => f.sign).length;
		const verdict = judge(hits, index, names, undefined, { qHits: collectQuestionHits(shot), signs });
		if (!verdict.packs.length) continue;

		const singlePack = verdict.packs.length === 1;
		for (const p of verdict.packs) {
			const tw = themeWordsOf(index, p.key);
			p.marks = unpacked.players
				? marksFromHintPlayers(unpacked.players, p, tw, singlePack)
				: marksOf(shot, p, tw);
			p.hostBot = unpacked.hostBot;
		}

		matchedVideos++;
		matchedPacks += verdict.packs.length;
		const label = verdict.packs.map(p => `#${p.pack.id} «${p.pack.name}» (${p.themes} тем)`).join(', ');
		console.log(`  ✅ ${vodId} [${adapter.channelName || adapter.channel}] → ${label}${dry ? ' (dry)' : ''}`);

		if (!dry) {
			const fresh = await savePackStreams(adapter, verdict.packs);
			await linkGames(adapter, verdict.packs);
			const notified = await notifyStreamOwners(adapter, fresh);
			notifiedTotal += notified;
			await deleteOcrHints(vodId);
		}
	}

	const ms = Date.now() - started;
	console.log(
		`video_ocr_hints: проверено ${checked} видео за ${(ms / 1000).toFixed(1)} с →`
		+ ` нашлось ${matchedVideos} видео (${matchedPacks} связок), уведомлений ${notifiedTotal}, подчищено умерших ${prunedGone}${dry ? ' [dry-run]' : ''}`,
	);
	return { checked, matchedVideos, matchedPacks, prunedGone, notified: notifiedTotal, ms };
}
