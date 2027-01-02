// Общий HLS-движок для внешних видеоплощадок (VK Видео Live, VK Видео, Rutube):
//   парсинг master/variant .m3u8 → Range-скачка начала сегмента через Node fetch()
//   → декодирование кадра ffmpeg (MINI_FILTER: 1280×720 PNG + 80×145 RGB24)
//   → Tesseract OCR (src/twitch/ocr.js) → матчер FirePacks (match.js / verdict.js / marks.js / showman.js).
//
// Скачивание сегментов средствами Node fetch() (а не ffmpeg -i https://...) решает
// сразу две задачи: быстрее в 5–10× и полностью обходит ошибку проверки сертификата
// okcdn.ru в Windows-сборках ffmpeg. yt-dlp и квота Gemini не требуются.

import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { frameWords, marksOf, themeWordsOf } from '../twitch/marks.js';
import { analyzeFrame } from '../twitch/match.js';
import { linesOf, ocrPool } from '../twitch/ocr.js';
import { COARSE, grid, merge, openings, STEP } from '../twitch/plan.js';
import { inspectShowman, judgeHostBot, MINI_FILTER } from '../twitch/showman.js';
import { collectHits, collectNames, collectQuestionHits, judge } from '../twitch/verdict.js';
import { parseChapterTimestamps } from '../youtube/plan.js';
import { packOcrHints } from './hints.js';
import { fetchMultiIp } from './http.js';

const execFileAsync = promisify(execFile);

export const HLS_PLAN_KEY = 'hls-v1/tesseract';

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const FETCH_TIMEOUT_MS = 25_000;
const FFMPEG_TIMEOUT_MS = 30_000;
const MAX_HLS_FRAMES = 180;
const MAX_OPENING_FRAMES = 16;
const PROBE_FRACTIONS = [0.08, 0.24, 0.40, 0.56, 0.72, 0.88];
const sleep = ms => new Promise(res => setTimeout(res, ms));

function safeToken(raw) {
	return String(raw || 'vid').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 80);
}

function cleanFfmpegError(err) {
	if (err?.killed || err?.signal === 'SIGTERM' || err?.code === 'ETIMEDOUT') {
		return `таймаут ffmpeg (${Math.round(FFMPEG_TIMEOUT_MS / 1000)} с)`;
	}
	const stderr = String(err?.stderr || '').trim().split(/\r?\n/).map(l => l.trim()).filter(Boolean).at(-1) || '';
	const clean = stderr.replace(/https?:\/\/\S+/gi, '').replace(/[A-Za-z]:\\[^\s'"]+/g, '').replace(/\s+/g, ' ').trim();
	return clean ? clean.slice(0, 180) : 'сбой ffmpeg';
}

function commandExists(cmd) {
	try {
		const res = spawnSync(cmd, ['-version'], { stdio: 'ignore', windowsHide: true });
		if (res.status === 0 || res.status === 1) return true;
		const res2 = spawnSync(cmd, ['--version'], { stdio: 'ignore', windowsHide: true });
		return res2.status === 0;
	} catch {
		return false;
	}
}

/** Найти ffmpeg (env FFMPEG, PATH или популярные пути на Windows). */
export function findFfmpeg() {
	if (process.env.FFMPEG && fs.existsSync(process.env.FFMPEG)) return process.env.FFMPEG;
	if (commandExists('ffmpeg')) return 'ffmpeg';
	if (process.platform === 'win32') {
		const home = os.homedir();
		const localApp = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
		const candidates = [
			path.join(home, 'Desktop', 'SI-HYX', 'bin', 'ffmpeg.exe'),
			'C:\\Program Files\\ShareX\\ffmpeg.exe',
			'C:\\Program Files\\Shutter Encoder\\Library\\ffmpeg.exe',
			'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
			'C:\\ffmpeg\\bin\\ffmpeg.exe',
			path.join(localApp, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
			path.join(home, 'scoop', 'shims', 'ffmpeg.exe'),
			'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe',
		];
		for (const p of candidates) {
			if (fs.existsSync(p)) return p;
		}
	}
	return null;
}

/** Проверить наличие ffmpeg и tesseract (yt-dlp для HLS-движка не нужен). */
export function detectHlsTools() {
	const ffmpeg = findFfmpeg();
	const tesseract = commandExists('tesseract')
		? 'tesseract'
		: (process.platform === 'win32' && fs.existsSync('C:\\Program Files\\Tesseract-OCR\\tesseract.exe')
			? 'C:\\Program Files\\Tesseract-OCR\\tesseract.exe'
			: null);
	const missing = [];
	if (!ffmpeg) missing.push('ffmpeg (переменная FFMPEG или winget install Gyan.FFmpeg)');
	if (!tesseract) missing.push('tesseract с языками rus+eng (winget install UB-Mannheim.TesseractOCR)');
	if (missing.length) {
		throw new Error(`Для HLS-сканирования не хватает программ:\n  - ${missing.join('\n  - ')}`);
	}
	return { ffmpeg, tesseract };
}

/** Создать переиспользуемый контекст HLS-сканера (пул Tesseract + временная папка). */
export function createHlsScanner({ jobs = 6, prefix = 'hls-scan-' } = {}) {
	const tools = detectHlsTools();
	if (tools.tesseract !== 'tesseract') {
		const dir = path.dirname(tools.tesseract);
		if (!String(process.env.PATH || '').toLowerCase().includes(dir.toLowerCase())) {
			process.env.PATH = `${dir}${path.delimiter}${process.env.PATH || ''}`;
		}
	}
	const workers = Math.max(2, Math.min(10, Number(jobs) || Math.min(6, os.cpus().length)));
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	const recognize = ocrPool(workers);
	return {
		...tools,
		workers,
		tmp,
		recognize,
		close: () => {
			recognize?.close?.();
			fs.rmSync(tmp, { recursive: true, force: true });
		},
	};
}

async function fetchText(url, headers, tries = 3) {
	const reqHeaders = { 'User-Agent': DEFAULT_UA, ...headers };
	for (let i = 1; ; i++) {
		try {
			const r = await fetchMultiIp(url, { headers: reqHeaders, timeoutMs: FETCH_TIMEOUT_MS });
			const text = r.text();
			if (r.status >= 500 || r.status === 429) throw new Error(`HTTP ${r.status}`);
			if (!r.ok) throw Object.assign(new Error(`плейлист HTTP ${r.status}`), { final: true, status: r.status });
			return { text, finalUrl: r.url || url };
		} catch (e) {
			if (e.final || i >= tries) throw e;
			await sleep(1200 * i);
		}
	}
}

async function fetchBytes(url, headers, range = 0, tries = 3) {
	const baseHeaders = { 'User-Agent': DEFAULT_UA, ...headers };
	let useRange = range;
	for (let i = 1; ; i++) {
		const reqHeaders = useRange > 0 ? { ...baseHeaders, Range: `bytes=0-${useRange - 1}` } : baseHeaders;
		try {
			const r = await fetchMultiIp(url, { headers: reqHeaders, timeoutMs: FETCH_TIMEOUT_MS });
			// Часть CDN (okcdn.ru) на коротких/краевых сегментах отвечает 416 или 500
			// на заголовок Range — на повторе догружаем сегмент целиком без Range.
			if (useRange > 0 && (r.status === 416 || (r.status >= 500 && i >= tries - 1))) {
				useRange = 0;
				if (r.status === 416) continue;
			}
			if (r.status >= 500 || r.status === 429) throw new Error(`сегмент HTTP ${r.status}`);
			if (!r.ok) {
				throw Object.assign(new Error(`сегмент HTTP ${r.status}`), {
					final: r.status === 403 || r.status === 404 || r.status === 410,
					status: r.status,
				});
			}
			return r.buffer();
		} catch (e) {
			if (e.final || i >= tries) throw e;
			await sleep(1200 * i);
		}
	}
}

/** Упорядочить варианты плейлиста по приоритету: 720p, затем ближайшие в 480–1080p (с сохранением зеркал CDN). */
function rankVariants(variants) {
	const video = variants.filter(v => {
		if (!v.url) return false;
		if (v.codecs && /^mp4a/i.test(v.codecs) && !/,/.test(v.codecs)) return false;
		return true;
	});
	if (!video.length) return [];
	const tier = v => {
		if (v.height === 720) return 0;
		if (v.height >= 480 && v.height <= 1080) return 1;
		if (v.height > 0 && v.height <= 1080) return 2;
		if (v.height > 1080) return 3;
		return 4;
	};
	return [...video].sort((a, b) => {
		const ta = tier(a);
		const tb = tier(b);
		if (ta !== tb) return ta - tb;
		if (ta === 1) return Math.abs(a.height - 720) - Math.abs(b.height - 720) || a.bandwidth - b.bandwidth;
		if (ta === 2 || ta === 3) return b.height - a.height;
		return a.bandwidth - b.bandwidth;
	});
}

function parseMediaPlaylist(text, playlistUrl) {
	const segs = [];
	let acc = 0;
	let dur = 0;
	let init = null;
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		if (line.startsWith('#EXT-X-MAP:')) {
			const uri = /URI="([^"]+)"/.exec(line)?.[1];
			if (uri) init = new URL(uri, playlistUrl).href;
		} else if (line.startsWith('#EXTINF:')) {
			const v = parseFloat(line.slice(8));
			dur = Number.isFinite(v) && v > 0 ? v : 0;
		} else if (!line.startsWith('#')) {
			segs.push({ t: acc, d: dur, url: new URL(line, playlistUrl).href });
			acc += dur;
		}
	}
	return { segs, init, length: acc };
}

/**
 * Разобрать HLS master (или сразу media) плейлист в список сегментов.
 *
 * @param {string} masterUrl
 * @param {{ headers?: Record<string, string> }} [opts]
 * @returns {Promise<{ variant: string, height: number, big: boolean, segs: Array<{t:number, d:number, url:string}>, init: string|null, length: number }>}
 */
export async function parseHlsPlaylist(masterUrl, { headers = {} } = {}) {
	const { text: master, finalUrl } = await fetchText(masterUrl, headers);
	if (!master.includes('#EXTM3U')) {
		throw new Error(`невалидный HLS-плейлист: ${master.slice(0, 120)}`);
	}

	if (master.includes('#EXTINF:')) {
		const media = parseMediaPlaylist(master, finalUrl);
		if (!media.segs.length) throw new Error('в HLS-плейлисте нет сегментов');
		return { variant: 'direct', height: 0, big: true, ...media };
	}

	const variants = [];
	const lines = master.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trim();
		if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
		let next = '';
		for (let j = i + 1; j < lines.length; j++) {
			const cand = lines[j].trim();
			if (!cand) continue;
			if (cand.startsWith('#')) continue;
			next = cand;
			break;
		}
		if (!next) continue;
		const res = /RESOLUTION=(\d+)x(\d+)/i.exec(line);
		const bw = /BANDWIDTH=(\d+)/i.exec(line);
		const codecs = /CODECS="([^"]+)"/i.exec(line)?.[1] || '';
		const height = res ? Number(res[2]) : 0;
		variants.push({
			url: new URL(next, finalUrl).href,
			width: res ? Number(res[1]) : 0,
			height,
			bandwidth: bw ? Number(bw[1]) : 0,
			codecs,
			name: height ? `${height}p` : (bw ? `${Math.round(Number(bw[1]) / 1000)}k` : 'var'),
		});
	}

	const ranked = rankVariants(variants);
	if (!ranked.length) throw new Error('в master-плейлисте нет видеовариантов');

	let lastErr = null;
	for (const picked of ranked.slice(0, 4)) {
		try {
			const { text: variantText, finalUrl: variantUrl } = await fetchText(picked.url, headers);
			const media = parseMediaPlaylist(variantText, variantUrl);
			if (!media.segs.length) throw new Error(`плейлист ${picked.name}: сегментов нет`);
			return {
				variant: picked.name,
				height: picked.height,
				big: picked.height >= 1000 || picked.height === 0,
				...media,
			};
		} catch (e) {
			lastErr = e;
		}
	}
	throw lastErr || new Error('не удалось загрузить ни один видеовариант HLS');
}

async function decodeLocalSegment(ffmpeg, rawPath, png, rgbPath) {
	try {
		await execFileAsync(ffmpeg, [
			'-hide_banner', '-loglevel', 'error', '-y', '-i', rawPath,
			'-filter_complex', MINI_FILTER,
			'-map', '[full]', '-frames:v', '1', png,
			'-map', '[left]', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', rgbPath,
		], { timeout: FFMPEG_TIMEOUT_MS, windowsHide: true });
	} catch (err) {
		throw new Error(cleanFfmpegError(err));
	}
	if (!fs.existsSync(png) || fs.statSync(png).size === 0) {
		throw new Error('ffmpeg не дал кадра');
	}
}

/**
 * Снять один кадр в точке t (секунды) из разобранного HLS-плейлиста:
 * Range-запрос начала сегмента через Node fetch() → локальный ffmpeg (PNG + RGB24).
 */
export async function grabHlsFrame(media, t, png, { headers = {}, ffmpeg = 'ffmpeg' } = {}) {
	const seg = media.segs.findLast(s => s.t <= t) || media.segs[0];
	if (media.init && !media.initBytes) {
		media.initBytes = await fetchBytes(media.init, headers, 0);
	}
	const raw = png + (media.init ? '.mp4' : '.ts');
	const rgbPath = png + '.rgb';
	const glue = buf => (media.init ? Buffer.concat([media.initBytes, buf]) : buf);
	const initialBytes = media.big ? 786432 : 524288;

	let buf = await fetchBytes(seg.url, headers, initialBytes);
	let rgb = null;
	try {
		fs.writeFileSync(raw, glue(buf));
		try {
			await decodeLocalSegment(ffmpeg, raw, png, rgbPath);
		} catch {
			// Если ключевой кадр не поместился в первые 512–768 КБ — догружаем сегмент целиком
			buf = await fetchBytes(seg.url, headers, 0);
			fs.writeFileSync(raw, glue(buf));
			await decodeLocalSegment(ffmpeg, raw, png, rgbPath);
		}
		if (fs.existsSync(rgbPath)) rgb = fs.readFileSync(rgbPath);
	} finally {
		fs.rmSync(raw, { force: true });
		fs.rmSync(rgbPath, { force: true });
	}
	return { t, at: Math.round(seg.t), bytes: buf.length, rgb };
}

/** Опорные таймкоды near-паков (≥ 2 опознающих тем) для точечного добора кадров. */
function nearDrillTimes(nearList, hits, duration) {
	const out = [];
	const offsets = [-45, 45, -90, 90, -150, 150];
	for (const n of nearList.slice(0, 2)) {
		const ts = [];
		for (const h of hits.values()) {
			if (!h.th.distinctive || !h.th.packs.includes(n.key)) continue;
			ts.push(h.first);
			if (h.last !== h.first) ts.push(h.last);
		}
		if (!ts.length) continue;
		ts.sort((a, b) => a - b);
		const mid = Math.round((ts[0] + ts[ts.length - 1]) / 2);
		for (const off of offsets) {
			const t = Math.min(duration - 15, Math.max(15, mid + off));
			out.push(t);
		}
	}
	return out;
}

/**
 * Просканировать видео по HLS-плейлисту: адаптивная сетка (whole или probe) →
 * openings() → добор near ×2 → вердикт + marks + judgeHostBot.
 *
 * @param {{ vodId: string, length: number, description?: string }} video
 * @param {{
 *   masterUrl: string,
 *   headers?: Record<string, string>,
 *   mode?: 'whole' | 'probe',
 *   index: ReturnType<import('../twitch/index.js').buildIndex>,
 *   scanner: ReturnType<typeof createHlsScanner>,
 *   refreshMasterUrl?: () => Promise<string | null>,
 *   log?: (s: string) => void,
 * }} ctx
 */
export async function scanHlsVideo(video, ctx) {
	const started = Date.now();
	const scanner = ctx.scanner;
	const headers = ctx.headers || {};
	const mode = ctx.mode || 'probe';
	const filePrefix = safeToken(video.vodId);

	let media;
	try {
		media = await parseHlsPlaylist(ctx.masterUrl, { headers });
	} catch (e) {
		return {
			status: 'error',
			mode,
			frames: 0,
			signs: 0,
			errors: 1,
			lastError: e.message,
			planKey: HLS_PLAN_KEY,
			error: e.message,
			packs: [],
			near: [],
			names: [],
			inside: [],
			ms: Date.now() - started,
		};
	}

	const duration = Math.max(60, Math.floor(media.length || video.length || 0));
	const frames = new Map();
	const showmanState = { cropTries: 0, maxCrops: 3, ffmpeg: scanner.ffmpeg, tmp: scanner.tmp };
	let errors = 0;
	let lastError = '';
	let consecutiveErrors = 0;
	let refreshed = false;
	let refreshPromise = null;
	let streamDead = false;

	const refreshMedia = async () => {
		if (refreshed || !ctx.refreshMasterUrl) return false;
		if (!refreshPromise) {
			refreshPromise = (async () => {
				try {
					const freshUrl = await ctx.refreshMasterUrl();
					if (!freshUrl) {
						refreshed = true;
						return false;
					}
					media = await parseHlsPlaylist(freshUrl, { headers });
					refreshed = true;
					consecutiveErrors = 0;
					ctx.log?.(`  [hls] обновил плейлист после сбоев (${lastError.slice(0, 80)})`);
					return true;
				} catch {
					refreshed = true;
					return false;
				} finally {
					refreshPromise = null;
				}
			})();
		}
		return refreshPromise;
	};

	const shoot = async times => {
		if (streamDead) return;
		const todo = [...new Set(times.map(Math.round))]
			.filter(t => !frames.has(t) && t >= 5 && t < duration - 5);
		if (!todo.length) return;
		const retriedAfterRefresh = new Set();
		let cursor = 0;
		const worker = async () => {
			while (cursor < todo.length && !streamDead) {
				const t = todo[cursor++];
				if (frames.has(t)) continue;
				const png = path.join(scanner.tmp, `${filePrefix}_${t}.png`);
				try {
					const f = await grabHlsFrame(media, t, png, { headers, ffmpeg: scanner.ffmpeg });
					const tsv = await scanner.recognize(png);
					const lines = linesOf(tsv);
					const host = f.rgb ? await inspectShowman(f.rgb, lines, png, showmanState) : null;
					const an = analyzeFrame(lines, ctx.index);
					frames.set(t, {
						t: f.at,
						matches: an.matches,
						names: an.names,
						qMatches: an.qMatches,
						sign: an.sign,
						words: frameWords(lines),
						host,
						rawLines: an.sign ? lines : null,
					});
					consecutiveErrors = 0;
				} catch (e) {
					errors++;
					consecutiveErrors++;
					lastError = e.message;
					if (consecutiveErrors >= 4 && !refreshed && ctx.refreshMasterUrl) {
						const ok = await refreshMedia();
						if (ok && !retriedAfterRefresh.has(t)) {
							retriedAfterRefresh.add(t);
							todo.push(t);
						} else if (!ok) {
							streamDead = true;
						}
					} else if ((refreshed || !ctx.refreshMasterUrl) && consecutiveErrors >= 6) {
						streamDead = true;
					}
				} finally {
					fs.rmSync(png, { force: true });
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(scanner.workers, todo.length) }, worker));
	};

	if (mode === 'whole') {
		const step = Math.max(STEP, Math.ceil(duration / MAX_HLS_FRAMES / 60) * 60);
		await shoot(grid([[15, duration - 15]], step));
	} else {
		// Адаптивная разведка: на коротких видео (15–60 мин) — 6 точек по долям,
		// на длинных стримах (> 60 мин) — равномерная сетка каждые COARSE (10 мин)
		const probeTimes = duration < 3600
			? PROBE_FRACTIONS.map(f => Math.min(duration - 15, Math.max(15, Math.round(duration * f))))
			: grid([[15, duration - 15]], COARSE);
		const chapters = parseChapterTimestamps(video.description, duration).slice(0, 2);
		for (const c of chapters) {
			if (!probeTimes.some(p => Math.abs(p - c) < 90)) probeTimes.push(c);
		}
		await shoot(probeTimes);

		if (frames.size < 3 && errors > frames.size) {
			if (!refreshed && !streamDead && await refreshMedia()) {
				await shoot(probeTimes);
			}
			if (frames.size < 3 && errors > frames.size) {
				const tried = frames.size + errors;
				return {
					status: 'error',
					mode,
					frames: frames.size,
					signs: [...frames.values()].filter(f => f.sign).length,
					errors,
					lastError,
					planKey: `${HLS_PLAN_KEY}/${media.variant}`,
					error: `${errors} из ${tried} кадров не вышло на разведке: ${lastError}`,
					packs: [],
					near: [],
					names: [],
					inside: [],
					ms: Date.now() - started,
				};
			}
		}

		const probeSigns = [...frames.values()].filter(f => f.sign);
		if (probeSigns.length === 0 && frames.size >= 4) {
			return {
				status: 'done',
				mode,
				frames: frames.size,
				signs: 0,
				errors,
				lastError,
				planKey: `${HLS_PLAN_KEY}/${media.variant}`,
				packs: [],
				near: [],
				names: [],
				inside: [],
				ms: Date.now() - started,
			};
		}

		// Плотная доработка шагом 2 мин вокруг всех участков, где разведка увидела SIGame
		const probeGap = duration < 3600 ? Math.max(STEP * 2, Math.round(duration * 0.18)) : COARSE;
		const rawWindows = probeSigns.length
			? probeSigns.map(f => [Math.max(15, f.t - probeGap), Math.min(duration - 15, f.t + probeGap)])
			: [[15, duration - 15]];
		const windows = merge(rawWindows);
		const span = windows.reduce((a, [x, y]) => a + y - x, 0);
		const step = Math.max(STEP, Math.ceil(span / MAX_HLS_FRAMES / 30) * 30);
		await shoot(grid(windows, step));
	}

	// Густое начало игры (название пака и прокрутка тем раунда)
	const openingTimes = openings([...frames].map(([t, f]) => [t, f.sign])).slice(0, MAX_OPENING_FRAMES);
	if (openingTimes.length) await shoot(openingTimes);

	let shot = [...frames.values()].sort((a, b) => a.t - b.t);
	let hits = collectHits(shot);
	let names = collectNames(shot);
	let signs = shot.filter(f => f.sign).length;
	let verdict = judge(hits, ctx.index, names, undefined, { qHits: collectQuestionHits(shot), signs });

	// Точечный добор near ×2, если пакету не хватило 1–2 кадров до уверенного порога
	const near2 = verdict.near.filter(n => n.themes >= 2);
	if (near2.length) {
		const extra = nearDrillTimes(near2, hits, duration).slice(0, 6);
		if (extra.length) {
			ctx.log?.(`  [hls] добор ${extra.length} кадр. (near ×2: ${near2.slice(0, 2).map(n => `#${n.pack.id}`).join(', ')})`);
			await shoot(extra);
			shot = [...frames.values()].sort((a, b) => a.t - b.t);
			hits = collectHits(shot);
			names = collectNames(shot);
			signs = shot.filter(f => f.sign).length;
			verdict = judge(hits, ctx.index, names, undefined, { qHits: collectQuestionHits(shot), signs });
		}
	}

	const tried = shot.length + errors;
	if ((streamDead || (tried >= 6 && errors > tried / 2)) && verdict.packs.length === 0) {
		return {
			status: 'error',
			mode,
			frames: shot.length,
			signs: shot.filter(f => f.sign).length,
			errors,
			lastError,
			planKey: `${HLS_PLAN_KEY}/${media.variant}`,
			error: `${errors} из ${tried} кадров не вышло: ${lastError}`,
			packs: [],
			near: verdict.near,
			names: verdict.names,
			inside: verdict.inside,
			hits,
			ms: Date.now() - started,
		};
	}

	for (const p of verdict.packs) {
		p.marks = marksOf(shot, p, themeWordsOf(ctx.index, p.key));
		p.hostBot = judgeHostBot(shot, p);
	}

	const ocrHints = verdict.packs.length === 0 && signs >= 5
		? packOcrHints(shot.filter(f => f.sign && f.rawLines?.length))
		: null;

	return {
		status: 'done',
		mode,
		variant: media.variant,
		frames: shot.length,
		signs,
		errors,
		lastError,
		planKey: `${HLS_PLAN_KEY}/${media.variant}`,
		packs: verdict.packs,
		near: verdict.near,
		names: verdict.names,
		inside: verdict.inside,
		hits,
		ocrHints,
		ms: Date.now() - started,
	};
}
