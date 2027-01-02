// A/B-тест GPU-OCR для проблемных записей стримов («SIGame вне базы» / 360p / вебка):
//   1. Отбор стратифицированной выборки живых записей (Twitch + VK Live + VK Видео),
//      где Tesseract видел SIGame (`signs >= 6`), но не опознал ни одного пака.
//   2. Локальный съём ключевых кадров (1280×720 JPEG) + свежий базовый прогон
//      Tesseract на этих же самых кадрах (честный контроль против паков,
//      добавленных в `sibase.db` уже после первичного скана).
//   3. Упаковка кадров в `.tar` для автономного GPU-прогона в Google Colab
//      (`scripts/colab/stream-ocr-colab.py` поверх `PaddleOCR-VL-1.5` / `Qwen3-VL`).
//   4. Прогон GPU-OCR строк через родной матчер FirePacks (`analyzeFrame` → `judge`)
//      и подробный A/B-отчёт (Tesseract vs GPU-OCR vs Гибрид).
//
// Только Node (в cf/src/** не импортируется).

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { askRows } from '../../scripts/deploy/d1.js';
import { grabFrame } from '../twitch/frames.js';
import { buildIndexAuto } from '../twitch/index.js';
import { frameWords, marksOf, themeWordsOf } from '../twitch/marks.js';
import { analyzeFrame } from '../twitch/match.js';
import { linesOf, ocrPool } from '../twitch/ocr.js';
import { grid, windowsOf } from '../twitch/plan.js';
import { judgeHostBot } from '../twitch/showman.js';
import { linkGames, savePackStreams } from '../twitch/store.js';
import { openMedia, videosById as twitchVideosById } from '../twitch/twitch.js';
import { collectHits, collectNames, collectQuestionHits, judge } from '../twitch/verdict.js';
import { getRecordDetails, parseVkliveRecordRef, VKLIVE_HEADERS } from '../vklive/api.js';
import { videosByIds as vkVideosByIds, VKVIDEO_HEADERS } from '../vkvideo/api.js';
import { detectHlsTools, grabHlsFrame, parseHlsPlaylist } from './hls.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_AB_DIR = path.resolve('data', 'stream-ab');

function safeToken(raw) {
	return String(raw || 'vid').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 80);
}

/** Равномерная сетка из `count` точек внутри окон `[[a, b], ...]` с отступами от краёв. */
function sampleTimesInWindows(windows, lengthS, count) {
	const clean = (windows || [])
		.map(([a, b]) => [Math.max(15, Math.round(a)), Math.min(Math.max(30, lengthS - 15), Math.round(b))])
		.filter(([a, b]) => b > a + 30);

	const effective = clean.length > 0
		? clean
		: [[Math.max(20, Math.round(lengthS * 0.05)), Math.max(60, Math.round(lengthS * 0.95))]];

	const totalSpan = effective.reduce((acc, [a, b]) => acc + (b - a), 0);
	if (totalSpan <= 0) return [Math.round(lengthS / 2)];

	const out = [];
	const seen = new Set();
	for (let i = 0; i < count; i++) {
		const frac = count === 1 ? 0.5 : i / (count - 1);
		let target = frac * totalSpan;
		for (const [a, b] of effective) {
			const span = b - a;
			if (target <= span || b === effective.at(-1)[1]) {
				const t = Math.round(a + Math.min(span, Math.max(0, target)));
				if (!seen.has(t)) {
					seen.add(t);
					out.push(t);
				}
				break;
			}
			target -= span;
		}
	}
	return out.sort((a, b) => a - b);
}

/** Проверить, является ли план записи низкого разрешения (360p/480p). */
function isLowResPlan(planKey) {
	return /(?:^|\/)(?:360p|480p|240p)/i.test(String(planKey || ''));
}

/** Выбрать до `quota` разнообразных по каналам записей (сначала низкое разрешение, затем diverse). */
function pickStratified(rows, quota, maxPerChannel = 2) {
	const lowRes = rows.filter(r => isLowResPlan(r.planKey));
	const normal = rows.filter(r => !isLowResPlan(r.planKey));
	const ordered = [...lowRes, ...normal];

	const picked = [];
	const byChannel = new Map();
	const pickedIds = new Set();

	// Первый проход: не более 1 записи на канал (максимум разнообразия стримеров и оверлеев)
	for (const r of ordered) {
		if (picked.length >= quota) break;
		const ch = String(r.channel || '').toLowerCase();
		if ((byChannel.get(ch) || 0) >= 1) continue;
		picked.push(r);
		pickedIds.add(r.vodId);
		byChannel.set(ch, 1);
	}

	// Второй проход: добираем до quota (не более maxPerChannel на канал)
	if (picked.length < quota) {
		for (const r of ordered) {
			if (picked.length >= quota) break;
			if (pickedIds.has(r.vodId)) continue;
			const ch = String(r.channel || '').toLowerCase();
			const cur = byChannel.get(ch) || 0;
			if (cur >= maxPerChannel) continue;
			picked.push(r);
			pickedIds.add(r.vodId);
			byChannel.set(ch, cur + 1);
		}
	}

	return picked;
}

/**
 * Отобрать проблемные записи «SIGame вне базы» из D1 по Twitch, VK Live и VK Видео.
 * Берёт живые записи с подтверждённой игрой (`signs >= minSigns`) и 0 найденных паков.
 */
export async function selectProblematicVods({
	total = 50,
	twitchDays = 45,
	minSigns = 8,
	minSignRatio = 0.2,
} = {}) {
	const twQuota = Math.ceil(total * 0.36);
	const vklQuota = Math.floor((total - twQuota) / 2);
	const vkvQuota = total - twQuota - vklQuota;
	const sinceTw = Date.now() - twitchDays * 864e5;

	const [twRows, vklRows, vkvRows] = await Promise.all([
		askRows(`
			SELECT vod_id, channel, title, created_at, length_s, frames, signs, plan_key
			FROM twitch_vods
			WHERE status = 'done'
				AND signs >= ${Math.round(minSigns)}
				AND length_s BETWEEN 900 AND 21600
				AND created_at >= ${Math.round(sinceTw)}
				AND vod_id NOT IN (SELECT DISTINCT vod_id FROM pack_streams)
			ORDER BY (CASE WHEN COALESCE(plan_key, '') LIKE '%360p%' OR COALESCE(plan_key, '') LIKE '%480p%' THEN 0 ELSE 1 END) ASC,
				created_at DESC, signs DESC
			LIMIT 250
		`),
		askRows(`
			SELECT vod_id, channel_id, channel_title, title, published_at, length_s, frames, signs, plan_key
			FROM ext_videos
			WHERE platform = 'vklive'
				AND status = 'done'
				AND signs >= ${Math.round(minSigns)}
				AND length_s BETWEEN 900 AND 21600
				AND vod_id NOT IN (SELECT DISTINCT vod_id FROM pack_streams)
			ORDER BY (CASE WHEN COALESCE(plan_key, '') LIKE '%360p%' OR COALESCE(plan_key, '') LIKE '%480p%' THEN 0 ELSE 1 END) ASC,
				published_at DESC, signs DESC
			LIMIT 250
		`),
		askRows(`
			SELECT vod_id, channel_id, channel_title, title, published_at, length_s, frames, signs, plan_key
			FROM ext_videos
			WHERE platform = 'vkvideo'
				AND status = 'done'
				AND signs >= ${Math.round(minSigns)}
				AND length_s BETWEEN 900 AND 21600
				AND vod_id NOT IN (SELECT DISTINCT vod_id FROM pack_streams)
			ORDER BY (CASE WHEN COALESCE(plan_key, '') LIKE '%360p%' OR COALESCE(plan_key, '') LIKE '%480p%' THEN 0 ELSE 1 END) ASC,
				published_at DESC, signs DESC
			LIMIT 250
		`),
	]);

	const mapTw = r => ({
		platform: 'twitch',
		vodId: String(r.vod_id),
		channel: String(r.channel || ''),
		channelName: String(r.channel || ''),
		title: String(r.title || ''),
		createdAt: Number(r.created_at || 0),
		lengthS: Number(r.length_s || 0),
		prevFrames: Number(r.frames || 0),
		prevSigns: Number(r.signs || 0),
		planKey: r.plan_key ? String(r.plan_key) : '',
	});
	const mapExt = platform => r => ({
		platform,
		vodId: String(r.vod_id),
		channel: String(r.channel_id || ''),
		channelName: String(r.channel_title || r.channel_id || ''),
		title: String(r.title || ''),
		createdAt: Number(r.published_at || 0),
		lengthS: Number(r.length_s || 0),
		prevFrames: Number(r.frames || 0),
		prevSigns: Number(r.signs || 0),
		planKey: r.plan_key ? String(r.plan_key) : '',
	});

	const filterRatio = list => list.filter(r => r.prevFrames <= 0 || (r.prevSigns / r.prevFrames) >= minSignRatio);

	// Берём с запасом ×2 на случай удалённых/sub-only VOD при живом съёме кадров
	return {
		quotas: { twitch: twQuota, vklive: vklQuota, vkvideo: vkvQuota },
		candidates: {
			twitch: pickStratified(filterRatio(twRows.map(mapTw)), twQuota * 2, 2),
			vklive: pickStratified(filterRatio(vklRows.map(mapExt('vklive'))), vklQuota * 2, 2),
			vkvideo: pickStratified(filterRatio(vkvRows.map(mapExt('vkvideo'))), vkvQuota * 2, 2),
		},
	};
}

/** Сжать PNG в качественный JPEG (qscale=3 ≈ q90) для компактной загрузки в Colab. */
async function pngToJpeg(ffmpeg, pngPath, jpgPath) {
	await execFileAsync(ffmpeg, [
		'-hide_banner', '-loglevel', 'error', '-y',
		'-i', pngPath,
		'-q:v', '3',
		jpgPath,
	], { timeout: 20_000, windowsHide: true });
}

/** Прогнать список разобранных кадров через родной матчер FirePacks. */
function evaluateFrameLines(frameItems, index) {
	const shot = [];
	for (const f of frameItems) {
		const an = analyzeFrame(f.lines, index);
		shot.push({
			t: f.at,
			matches: an.matches,
			names: an.names,
			qMatches: an.qMatches,
			sign: an.sign,
			words: frameWords(f.lines),
			host: null,
		});
	}
	shot.sort((a, b) => a.t - b.t);
	const hits = collectHits(shot);
	const signs = shot.filter(f => f.sign).length;
	const verdict = judge(hits, index, collectNames(shot), undefined, { qHits: collectQuestionHits(shot), signs });
	for (const p of verdict.packs) {
		p.marks = marksOf(shot, p, themeWordsOf(index, p.key));
		p.hostBot = judgeHostBot(shot, p);
	}
	return {
		signs: shot.filter(f => f.sign).length,
		distinctiveHits: [...hits.values()].filter(h => h.th.distinctive).length,
		totalHits: hits.size,
		packs: verdict.packs.map(p => ({
			key: p.key,
			packId: p.pack?.id ?? null,
			packName: p.pack?.name ?? '',
			themes: p.themes,
			allThemes: p.allThemes,
			from: p.from,
			to: p.to,
			names: p.names,
			marks: p.marks,
			hostBot: p.hostBot,
			matchedName: p.name ? p.name.seen : null,
		})),
		near: verdict.near.map(n => ({
			key: n.key,
			packId: n.pack?.id ?? null,
			packName: n.pack?.name ?? '',
			themes: n.themes,
			names: n.names,
		})),
	};
}

/** Создать простой POSIX tar-архив без внешних зависимостей (надёжно работает на Windows/Linux). */
function writeTarArchive(entries, outPath) {
	const fd = fs.openSync(outPath, 'w');
	const zeroBlock = Buffer.alloc(512, 0);

	try {
		for (const { arcName, filePath } of entries) {
			const data = fs.readFileSync(filePath);
			const nameBuf = Buffer.from(arcName, 'utf8');
			if (nameBuf.length > 99) {
				throw new Error(`Слишком длинное имя в tar: ${arcName}`);
			}

			const header = Buffer.alloc(512, 0);
			nameBuf.copy(header, 0);
			header.write('0000644\0', 100, 'ascii');
			header.write('0000000\0', 108, 'ascii');
			header.write('0000000\0', 116, 'ascii');
			header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
			header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'ascii');
			header.fill(0x20, 148, 156);
			header.write('0', 156, 'ascii');
			header.write('ustar\0', 257, 'ascii');
			header.write('00', 263, 'ascii');

			let sum = 0;
			for (let i = 0; i < 512; i++) sum += header[i];
			header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');

			fs.writeSync(fd, header);
			fs.writeSync(fd, data);
			const pad = (512 - (data.length % 512)) % 512;
			if (pad > 0) fs.writeSync(fd, zeroBlock.subarray(0, pad));
		}
		// Два нулевых блока — конец tar-архива
		fs.writeSync(fd, zeroBlock);
		fs.writeSync(fd, zeroBlock);
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Собрать кадры + свежий базовый прогон Tesseract для A/B-теста.
 */
export async function runCollectAb({
	total = 50,
	framesPerVod = 18,
	jobs = 6,
	outDir = DEFAULT_AB_DIR,
	dbPath = path.resolve('data', 'sibase.db'),
	log = console.log,
} = {}) {
	const started = Date.now();
	const tools = detectHlsTools();
	if (tools.tesseract !== 'tesseract') {
		const dir = path.dirname(tools.tesseract);
		if (!String(process.env.PATH || '').toLowerCase().includes(dir.toLowerCase())) {
			process.env.PATH = `${dir}${path.delimiter}${process.env.PATH || ''}`;
		}
	}

	const framesDir = path.join(outDir, 'frames');
	const tmpDir = path.join(outDir, 'tmp');
	fs.mkdirSync(framesDir, { recursive: true });
	fs.mkdirSync(tmpDir, { recursive: true });

	log(`[stream-ab] загружаю словарь тем из ${dbPath}…`);
	const index = await buildIndexAuto(dbPath);
	log(`[stream-ab] словарь готов: ${index.packs.size} паков, ${index.themes.length} тем (${index.ms} мс)`);

	log(`[stream-ab] выбираю проблемные записи из D1 (цель=${total}, кадров/видео=${framesPerVod})…`);
	const { quotas, candidates } = await selectProblematicVods({ total });
	log(`[stream-ab] квоты: Twitch=${quotas.twitch} (канд. ${candidates.twitch.length}), VK Live=${quotas.vklive} (канд. ${candidates.vklive.length}), VK Видео=${quotas.vkvideo} (канд. ${candidates.vkvideo.length})`);

	// Для Twitch сразу подгрузим главы (чтобы снимать кадры строго внутри SIGame-глав, если они есть)
	const twitchMeta = new Map();
	if (candidates.twitch.length > 0) {
		try {
			const metaList = await twitchVideosById(candidates.twitch.map(v => v.vodId));
			for (const m of metaList) {
				if (m?.id) twitchMeta.set(String(m.id), m);
			}
		} catch (e) {
			log(`[stream-ab] предупреждение: не удалось загрузить главы Twitch (${e.message})`);
		}
	}

	// Для VK Видео пачкой получим свежие HLS URL
	const vkVideoMeta = new Map();
	if (candidates.vkvideo.length > 0) {
		try {
			const res = await vkVideosByIds(candidates.vkvideo.map(v => v.vodId));
			for (const [id, v] of res.videos) {
				vkVideoMeta.set(`vk:${id}`, v);
			}
		} catch (e) {
			log(`[stream-ab] предупреждение: не удалось загрузить HLS VK Видео (${e.message})`);
		}
	}

	const recognize = ocrPool(Math.max(2, Math.min(8, Number(jobs) || 6)));
	const collectedVods = [];
	const allFrames = [];
	const skipped = [];

	async function collectOne(vod) {
		const token = safeToken(vod.vodId);
		let grabber = null;
		let duration = vod.lengthS;
		let windows = null;
		let variant = '';

		if (vod.platform === 'twitch') {
			const meta = twitchMeta.get(vod.vodId);
			if (meta) {
				duration = meta.length || duration;
				const plan = windowsOf(meta);
				if (plan.mode === 'chapters' && plan.windows?.length) {
					windows = plan.windows;
				}
			}
			const media = await openMedia(vod.vodId);
			duration = Math.max(60, Math.floor(media.length || duration));
			variant = media.variant || '';
			grabber = async (t, pngPath) => grabFrame(media, t, pngPath);
		} else if (vod.platform === 'vklive') {
			const ref = parseVkliveRecordRef(vod.vodId);
			if (!ref) throw new Error('неверный ID VK Live');
			const det = await getRecordDetails(ref.blogUrl, ref.recordId);
			if (det.gone || det.restricted || !det.hlsUrl) {
				throw new Error(det.gone ? 'удалено' : (det.restricted ? 'ограничено' : 'нет HLS'));
			}
			const media = await parseHlsPlaylist(det.hlsUrl, { headers: VKLIVE_HEADERS });
			duration = Math.max(60, Math.floor(media.length || det.record?.length || duration));
			variant = media.variant || '';
			grabber = async (t, pngPath) => grabHlsFrame(media, t, pngPath, { headers: VKLIVE_HEADERS, ffmpeg: tools.ffmpeg });
		} else if (vod.platform === 'vkvideo') {
			const det = vkVideoMeta.get(vod.vodId);
			if (!det?.hlsUrl) throw new Error('нет свежего HLS у VK Видео');
			const media = await parseHlsPlaylist(det.hlsUrl, { headers: VKVIDEO_HEADERS });
			duration = Math.max(60, Math.floor(media.length || det.length || duration));
			variant = media.variant || '';
			grabber = async (t, pngPath) => grabHlsFrame(media, t, pngPath, { headers: VKVIDEO_HEADERS, ffmpeg: tools.ffmpeg });
		}

		// Если глав нет, а запись длинная, сначала снимаем 10 опорных точек, потом добираем ещё
		const times = sampleTimesInWindows(windows, duration, framesPerVod);
		const vodFrames = [];
		let frameErrors = 0;

		let cursor = 0;
		const worker = async () => {
			while (cursor < times.length) {
				const t = times[cursor++];
				const key = `${token}_${t}`;
				const pngPath = path.join(tmpDir, `${key}.png`);
				const jpgName = `${key}.jpg`;
				const jpgPath = path.join(framesDir, jpgName);
				try {
					const f = await grabber(t, pngPath);
					const rawTsv = await recognize(pngPath);
					await pngToJpeg(tools.ffmpeg, pngPath, jpgPath);
					const lines = linesOf(rawTsv);
					vodFrames.push({
						key,
						vodId: vod.vodId,
						platform: vod.platform,
						t,
						at: f.at,
						file: `frames/${jpgName}`,
						tessLines: lines,
					});
				} catch {
					frameErrors++;
				} finally {
					fs.rmSync(pngPath, { force: true });
				}
			}
		};

		await Promise.all(Array.from({ length: Math.min(4, times.length) }, worker));

		if (vodFrames.length < Math.max(5, Math.floor(framesPerVod * 0.4))) {
			// Удалим битые кадры, если запись не отдалась
			for (const f of vodFrames) fs.rmSync(path.join(outDir, f.file), { force: true });
			throw new Error(`снято слишком мало кадров (${vodFrames.length}/${times.length}, ошибок ${frameErrors})`);
		}

		vodFrames.sort((a, b) => a.at - b.at);
		const baseline = evaluateFrameLines(
			vodFrames.map(f => ({ at: f.at, lines: f.tessLines })),
			index,
		);

		return {
			vod: {
				...vod,
				variant,
				durationS: duration,
				usedChapters: Boolean(windows),
				sampledFrames: vodFrames.length,
				frameErrors,
				baseline,
			},
			frames: vodFrames,
		};
	}

	for (const platform of ['twitch', 'vklive', 'vkvideo']) {
		const target = quotas[platform];
		let done = 0;
		for (const cand of candidates[platform]) {
			if (done >= target) break;
			try {
				const res = await collectOne(cand);
				collectedVods.push(res.vod);
				allFrames.push(...res.frames);
				done++;
				const b = res.vod.baseline;
				log(`  [${platform} ${done}/${target}] ${cand.vodId} (${cand.channelName}, ${res.vod.variant || '?'}) · кадр ${res.frames.length} · tess: signs=${b.signs}, hits=${b.distinctiveHits}, packs=${b.packs.length}, near=${b.near[0]?.themes || 0}`);
			} catch (e) {
				skipped.push({ platform, vodId: cand.vodId, reason: String(e?.message || e).slice(0, 120) });
				log(`  [${platform} skip] ${cand.vodId}: ${String(e?.message || e).slice(0, 100)}`);
			}
		}
	}

	fs.rmSync(tmpDir, { recursive: true, force: true });

	// Сохраняем манифест (включая базовые строки Tesseract для честного гибрида и side-by-side отчёта)
	const manifest = {
		createdAt: new Date().toISOString(),
		totalVods: collectedVods.length,
		totalFrames: allFrames.length,
		framesPerVod,
		skipped,
		vods: collectedVods,
		frames: allFrames.map(f => ({
			key: f.key,
			vodId: f.vodId,
			platform: f.platform,
			t: f.t,
			at: f.at,
			file: f.file,
			tessLines: f.tessLines,
		})),
	};
	const manifestPath = path.join(outDir, 'manifest.json');
	fs.writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');

	// Компактный список кадров для Colab-скрипта
	const listPath = path.join(outDir, 'frames-list.jsonl');
	fs.writeFileSync(
		listPath,
		allFrames.map(f => JSON.stringify({ key: f.key, vodId: f.vodId, t: f.t, at: f.at, file: f.file })).join('\n') + '\n',
		'utf8',
	);

	// Собираем .tar с frames-list.jsonl и всеми JPEG-кадрами
	const tarPath = path.join(outDir, 'frames.tar');
	const tarEntries = [
		{ arcName: 'frames-list.jsonl', filePath: listPath },
		...allFrames.map(f => ({ arcName: f.file, filePath: path.join(outDir, f.file) })),
	];
	writeTarArchive(tarEntries, tarPath);
	const tarMb = (fs.statSync(tarPath).size / 1e6).toFixed(1);
	const sec = ((Date.now() - started) / 1000).toFixed(1);

	log(`[stream-ab] сбор завершён за ${sec}с: видео=${collectedVods.length}, кадров=${allFrames.length}, архив=${tarPath} (${tarMb} МБ)`);
	return { manifestPath, tarPath, totalVods: collectedVods.length, totalFrames: allFrames.length, tarMb };
}

/** Нормализовать сырой вывод VLM/OCR-модели (строки, markdown-таблицы, HTML-ячейки) в строки для analyzeFrame. */
export function normalizeVlmLines(rawText, rawLines = null) {
	const out = [];
	const seen = new Set();

	const pushLine = s => {
		const clean = String(s || '')
			.replace(/<[^>]+>/g, ' ')
			.replace(/[*_`~#]+/g, ' ')
			.replace(/\s+/g, ' ')
			.trim();
		if (!clean || clean.length < 2) return;
		if (/^[-|:=\s]+$/.test(clean)) return;
		const key = clean.toLowerCase();
		if (seen.has(key)) return;
		seen.add(key);
		out.push({ text: clean });
	};

	if (Array.isArray(rawLines) && rawLines.length > 0) {
		const withBox = [];
		for (const item of rawLines) {
			if (typeof item === 'string') {
				pushLine(item);
			} else if (item && typeof item.text === 'string') {
				const clean = item.text.replace(/\s+/g, ' ').trim();
				if (clean) {
					const entry = item.bbox ? { text: clean, bbox: item.bbox } : { text: clean };
					out.push(entry);
					if (entry.bbox) withBox.push(entry);
				}
			}
		}
		// Склеиваем боксы на одной горизонтальной строке (нужно для строк табло «Тема 100 200 300» у RapidOCR)
		if (withBox.length > 1) {
			const rows = [];
			for (const l of withBox) {
				const yc = (l.bbox.y0 + l.bbox.y1) / 2;
				const h = Math.max(8, l.bbox.y1 - l.bbox.y0);
				let row = rows.find(r => Math.abs(r.yc - yc) <= Math.max(r.h, h) * 0.55);
				if (!row) rows.push(row = { yc, h, items: [l] });
				else {
					row.items.push(l);
					row.yc = (row.yc * (row.items.length - 1) + yc) / row.items.length;
				}
			}
			for (const r of rows) {
				if (r.items.length < 2) continue;
				r.items.sort((a, b) => a.bbox.x0 - b.bbox.x0);
				out.push({
					text: r.items.map(i => i.text).join(' '),
					bbox: {
						x0: Math.min(...r.items.map(i => i.bbox.x0)),
						y0: Math.min(...r.items.map(i => i.bbox.y0)),
						x1: Math.max(...r.items.map(i => i.bbox.x1)),
						y1: Math.max(...r.items.map(i => i.bbox.y1)),
					},
				});
			}
		}
		if (out.length > 0) return out;
	}

	const text = String(rawText || '');
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line) continue;
		// Markdown-таблица или HTML-ячейки: добавляем и всю строку (для «Тема 100 200 300»), и отдельные ячейки
		if (line.includes('|')) {
			const cells = line.split('|').map(c => c.trim()).filter(Boolean);
			if (cells.length >= 2) {
				pushLine(cells.join(' '));
				for (const c of cells) pushLine(c);
				continue;
			}
		}
		if (/<td\b/i.test(line)) {
			const rowText = line.replace(/<\/t[dh]>\s*<t[dh][^>]*>/gi, ' ').replace(/<[^>]+>/g, ' ');
			pushLine(rowText);
			for (const m of line.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)) {
				pushLine(m[1]);
			}
			continue;
		}
		pushLine(line);
	}
	return out;
}

function readJsonlAuto(filePath) {
	const raw = fs.readFileSync(filePath);
	const text = filePath.endsWith('.gz') ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8');
	const rows = [];
	for (const line of text.split(/\r?\n/)) {
		const s = line.trim();
		if (!s) continue;
		rows.push(JSON.parse(s));
	}
	return rows;
}

/**
 * Прогнать результаты GPU-OCR через родной матчер FirePacks, сравнить с Tesseract и построить A/B-отчёт.
 */
export async function runEvalAb({
	manifestPath = path.join(DEFAULT_AB_DIR, 'manifest.json'),
	gpuOcrPath = path.join(DEFAULT_AB_DIR, 'gpu-ocr.jsonl.gz'),
	dbPath = path.resolve('data', 'sibase.db'),
	reportPath = path.resolve('stream-ocr-ab-report-2026-12-26.md'),
	apply = false,
	log = console.log,
} = {}) {
	const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
	const gpuRows = readJsonlAuto(gpuOcrPath);
	const gpuByKey = new Map(gpuRows.map(r => [String(r.key), r]));
	const modelName = gpuRows.find(r => r.model)?.model || 'GPU-OCR';

	log(`[stream-ab] загружаю словарь тем из ${dbPath}…`);
	const index = await buildIndexAuto(dbPath);

	const framesByVod = new Map();
	for (const f of manifest.frames) {
		const list = framesByVod.get(f.vodId) || [];
		list.push(f);
		framesByVod.set(f.vodId, list);
	}

	const stats = {
		vods: 0,
		byPlatform: {},
		tessVodsWithPack: 0,
		gpuVodsWithPack: 0,
		hybridVodsWithPack: 0,
		tessPacks: 0,
		gpuPacks: 0,
		hybridPacks: 0,
		netNewGpuVods: 0,
		netNewGpuPacks: 0,
		netNewHybridVods: 0,
		netNewHybridPacks: 0,
		tessOnlyVods: 0,
		tessHits: 0,
		gpuHits: 0,
		hybridHits: 0,
	};

	const perVod = [];

	for (const vod of manifest.vods) {
		const vFrames = (framesByVod.get(vod.vodId) || []).sort((a, b) => a.at - b.at);
		if (!vFrames.length) continue;

		const tessEval = evaluateFrameLines(
			vFrames.map(f => ({ at: f.at, lines: f.tessLines || [] })),
			index,
		);

		const gpuEval = evaluateFrameLines(
			vFrames.map(f => {
				const g = gpuByKey.get(f.key);
				const lines = g ? normalizeVlmLines(g.text, g.lines) : [];
				return { at: f.at, lines };
			}),
			index,
		);

		const hybridEval = evaluateFrameLines(
			vFrames.map(f => {
				const g = gpuByKey.get(f.key);
				const gLines = g ? normalizeVlmLines(g.text, g.lines) : [];
				const merged = [...(f.tessLines || []), ...gLines];
				return { at: f.at, lines: merged };
			}),
			index,
		);

		const tessKeys = new Set(tessEval.packs.map(p => p.key));
		const gpuKeys = new Set(gpuEval.packs.map(p => p.key));
		const netGpuPacks = gpuEval.packs.filter(p => !tessKeys.has(p.key));
		const netHybridPacks = hybridEval.packs.filter(p => !tessKeys.has(p.key));
		const tessOnlyPacks = tessEval.packs.filter(p => !gpuKeys.has(p.key));

		stats.vods++;
		const ps = (stats.byPlatform[vod.platform] ||= {
			vods: 0, tessVods: 0, gpuVods: 0, hybridVods: 0, netNewGpuVods: 0, netNewHybridVods: 0,
			tessPacks: 0, gpuPacks: 0, hybridPacks: 0, netNewGpuPacks: 0, netNewHybridPacks: 0,
		});
		ps.vods++;

		if (tessEval.packs.length) { stats.tessVodsWithPack++; ps.tessVods++; }
		if (gpuEval.packs.length) { stats.gpuVodsWithPack++; ps.gpuVods++; }
		if (hybridEval.packs.length) { stats.hybridVodsWithPack++; ps.hybridVods++; }
		if (netGpuPacks.length && !tessEval.packs.length) { stats.netNewGpuVods++; ps.netNewGpuVods++; }
		if (netHybridPacks.length && !tessEval.packs.length) { stats.netNewHybridVods++; ps.netNewHybridVods++; }
		if (tessOnlyPacks.length && !gpuEval.packs.length) stats.tessOnlyVods++;

		stats.tessPacks += tessEval.packs.length; ps.tessPacks += tessEval.packs.length;
		stats.gpuPacks += gpuEval.packs.length; ps.gpuPacks += gpuEval.packs.length;
		stats.hybridPacks += hybridEval.packs.length; ps.hybridPacks += hybridEval.packs.length;
		stats.netNewGpuPacks += netGpuPacks.length; ps.netNewGpuPacks += netGpuPacks.length;
		stats.netNewHybridPacks += netHybridPacks.length; ps.netNewHybridPacks += netHybridPacks.length;

		stats.tessHits += tessEval.distinctiveHits;
		stats.gpuHits += gpuEval.distinctiveHits;
		stats.hybridHits += hybridEval.distinctiveHits;

		perVod.push({
			vod,
			tessEval,
			gpuEval,
			hybridEval,
			netGpuPacks,
			netHybridPacks,
			tessOnlyPacks,
		});
	}

	const pct = (n, d) => (d > 0 ? `${((100 * n) / d).toFixed(1)}%` : '0.0%');

	const lines = [
		`# A/B-тест GPU-OCR для проблемных записей стримов (Задача №2)`,
		'',
		`**Дата:** ${new Date().toISOString().slice(0, 10)}  `,
		`**GPU-модель:** \`${modelName}\`  `,
		`**Выборка:** ${stats.vods} проблемных записей («SIGame вне базы», \`signs >= 8\`, \`0\` паков в \`pack_streams\`), **${manifest.totalFrames}** кадров (~${manifest.framesPerVod}/видео)`,
		'',
		'## 1. Главный итог A/B-теста',
		'',
		'| Метрика | Свежий Tesseract (контроль) | GPU-OCR (соло) | Гибрид (Tesseract + GPU-OCR) | Чистый прирост сверх Tesseract |',
		'|---|---:|---:|---:|---:|',
		`| **Записей с опознанным паком** | ${stats.tessVodsWithPack} / ${stats.vods} (${pct(stats.tessVodsWithPack, stats.vods)}) | **${stats.gpuVodsWithPack} / ${stats.vods} (${pct(stats.gpuVodsWithPack, stats.vods)})** | **${stats.hybridVodsWithPack} / ${stats.vods} (${pct(stats.hybridVodsWithPack, stats.vods)})** | **+${stats.netNewGpuVods}** соло / **+${stats.netNewHybridVods}** гибрид (${pct(stats.netNewHybridVods, stats.vods)}) |`,
		`| **Всего опознанных паков** | ${stats.tessPacks} | **${stats.gpuPacks}** | **${stats.hybridPacks}** | **+${stats.netNewGpuPacks}** соло / **+${stats.netNewHybridPacks}** гибрид |`,
		`| **Опознающих тем (distinctive hits)** | ${stats.tessHits} | **${stats.gpuHits}** | **${stats.hybridHits}** | ${stats.gpuHits >= stats.tessHits ? '+' : ''}${stats.gpuHits - stats.tessHits} соло |`,
		'',
		'> **Примечание про контроль:** «Свежий Tesseract» прогнан на тех же самых кадрах по текущему словарю `sibase.db`, чтобы отделить паки, появившиеся в базе после первичного скана, от чистого прироста качества GPU-OCR.',
		'',
		'## 2. Разбивка по площадкам',
		'',
		'| Площадка | Видео | Свежий Tesseract (видео / паки) | GPU-OCR соло (видео / паки) | Гибрид (видео / паки) | Чистый прирост (новых видео / паков) |',
		'|---|---:|---:|---:|---:|---:|',
	];

	for (const plat of ['twitch', 'vklive', 'vkvideo']) {
		const ps = stats.byPlatform[plat];
		if (!ps) continue;
		lines.push(`| **${plat}** | ${ps.vods} | ${ps.tessVods} / ${ps.tessPacks} | ${ps.gpuVods} / ${ps.gpuPacks} | ${ps.hybridVods} / ${ps.hybridPacks} | **+${ps.netNewHybridVods}** (${pct(ps.netNewHybridVods, ps.vods)}) / **+${ps.netNewHybridPacks}** |`);
	}

	const wins = perVod.filter(x => x.netHybridPacks.length > 0);
	lines.push('', `## 3. Новые паки, найденные благодаря GPU-OCR (${wins.length} записей)`, '');

	if (wins.length === 0) {
		lines.push('_Новых паков сверх свежего Tesseract не найдено._');
	} else {
		lines.push('| Площадка | Запись | Канал | Качество | Найденный пак | Тем (GPU / Гибрид) | Лучшее у Tesseract | Примеры тем |');
		lines.push('|---|---|---|---|---|---:|---|---|');
		for (const w of wins) {
			const bestTess = w.tessEval.near[0]
				? `${w.tessEval.near[0].themes} тем (${w.tessEval.near[0].packName.slice(0, 28)})`
				: '0 тем';
			for (const p of w.netHybridPacks) {
				const gpuMatch = w.gpuEval.packs.find(gp => gp.key === p.key);
				const themesCell = `${gpuMatch ? gpuMatch.themes : 0} / ${p.themes}`;
				lines.push(
					`| ${w.vod.platform} | \`${w.vod.vodId}\` | ${w.vod.channelName.replace(/\|/g, '/')} | ${w.vod.variant || '?'} | #${p.packId ?? '?'} «${p.packName.replace(/\|/g, '/')}» | ${themesCell} | ${bestTess.replace(/\|/g, '/')} | ${p.names.slice(0, 4).join(', ').replace(/\|/g, '/')} |`,
				);
			}
		}
	}

	const regressions = perVod.filter(x => x.tessOnlyPacks.length > 0);
	if (regressions.length > 0) {
		lines.push('', `## 4. Паки, которые нашёл только Tesseract (${regressions.length} записей)`, '');
		lines.push('| Площадка | Запись | Канал | Пак (Tesseract) | Тем (Tesseract) | Лучшее у GPU-OCR |');
		lines.push('|---|---|---|---|---:|---|');
		for (const r of regressions) {
			for (const p of r.tessOnlyPacks) {
				const bestGpu = r.gpuEval.near[0]
					? `${r.gpuEval.near[0].themes} тем (${r.gpuEval.near[0].packName.slice(0, 28)})`
					: '0 тем';
				lines.push(`| ${r.vod.platform} | \`${r.vod.vodId}\` | ${r.vod.channelName.replace(/\|/g, '/')} | #${p.packId ?? '?'} «${p.packName.replace(/\|/g, '/')}» | ${p.themes} | ${bestGpu.replace(/\|/g, '/')} |`);
			}
		}
	}

	// Топ near-кандидатов у GPU-OCR (2 темы, не хватило 1 темы до порога)
	const nearOnly = perVod
		.filter(x => x.hybridEval.packs.length === 0 && (x.gpuEval.near[0]?.themes ?? 0) >= 2)
		.sort((a, b) => (b.gpuEval.near[0]?.themes ?? 0) - (a.gpuEval.near[0]?.themes ?? 0))
		.slice(0, 15);
	if (nearOnly.length > 0) {
		lines.push('', `## 5. Пограничные кандидаты (near ≥ 2 тем, до порога не хватило 1 темы)`, '');
		lines.push('| Площадка | Запись | Канал | Кандидат | Тем (GPU) | Тем (Tesseract) | Темы |');
		lines.push('|---|---|---|---|---:|---:|---|');
		for (const n of nearOnly) {
			const top = n.gpuEval.near[0];
			const tessSame = n.tessEval.near.find(t => t.key === top.key)?.themes ?? 0;
			lines.push(`| ${n.vod.platform} | \`${n.vod.vodId}\` | ${n.vod.channelName.replace(/\|/g, '/')} | #${top.packId ?? '?'} «${top.packName.replace(/\|/g, '/')}» | ${top.themes} | ${tessSame} | ${top.names.slice(0, 4).join(', ').replace(/\|/g, '/')} |`);
		}
	}

	const md = `${lines.join('\n')}\n`;
	fs.writeFileSync(reportPath, md, 'utf8');
	log(`[stream-ab] отчёт сохранён: ${reportPath}`);
	log(`[stream-ab] ИТОГО: видео=${stats.vods}, Tesseract=${stats.tessVodsWithPack} (${stats.tessPacks} паков), GPU=${stats.gpuVodsWithPack} (${stats.gpuPacks} паков), Гибрид=${stats.hybridVodsWithPack} (${stats.hybridPacks} паков), чистый прирост гибрида=+${stats.netNewHybridVods} видео (+${stats.netNewHybridPacks} паков, ${pct(stats.netNewHybridVods, stats.vods)})`);

	if (apply && wins.length > 0) {
		let savedVods = 0;
		let savedPacks = 0;
		for (const w of wins) {
			const videoObj = {
				id: w.vod.vodId,
				channel: w.vod.channel,
				channelName: w.vod.channelName,
				createdAt: w.vod.createdAt,
			};
			const added = await savePackStreams(videoObj, w.hybridEval.packs);
			if (added.length > 0) {
				await linkGames(videoObj, w.hybridEval.packs);
				savedVods++;
				savedPacks += added.length;
			}
		}
		log(`[stream-ab] --apply: записано в D1 pack_streams: ${savedPacks} новых связок из ${savedVods} записей.`);
	}

	return { stats, reportPath };
}
