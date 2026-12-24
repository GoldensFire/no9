// Подготовка медиа через ffmpeg: JPEG <= 768 px + pHash64 за один проход,
// извлечение и дедупликация кадров видео/GIF, опорные кадры для антиплагиата
// и склейка аудиодорожек рисковых тем для распознавания речи (transcribe).
//
// Только Node (в cf/src/** не импортируется).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MOD_CONFIG } from './config.js';
import { computePhash64, hamming64, isBlankFrame } from './phash.js';

const execFileAsync = promisify(execFile);
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const FFPROBE = process.env.FFPROBE || FFMPEG.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');

export function sha256Hex(buffer) {
	return crypto.createHash('sha256').update(buffer).digest('hex');
}

function cleanExt(fileName, fallback = '.bin') {
	const ext = path.extname(String(fileName ?? '')).toLowerCase();
	return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : fallback;
}

/**
 * Подготовить одиночную картинку за один запуск ffmpeg:
 *   — JPEG со стороной <= imageSide (768 px);
 *   — 32×32 grayscale буфер → 64-битный DCT pHash.
 *
 * @param {Buffer} rawBuffer
 * @param {string} fileName
 * @param {string} tempDir
 * @returns {Promise<{jpeg: Buffer, phash64: bigint, fileSha256: string, blank: boolean}>}
 */
export async function prepareImage(rawBuffer, fileName, tempDir) {
	const fileSha256 = sha256Hex(rawBuffer);
	const work = fs.mkdtempSync(path.join(tempDir, 'img-'));

	try {
		const src = path.join(work, `in${cleanExt(fileName, '.img')}`);
		const jpgPath = path.join(work, 'out.jpg');
		const grayPath = path.join(work, 'gray.raw');
		const side = MOD_CONFIG.imageSide;

		fs.writeFileSync(src, rawBuffer);

		await execFileAsync(FFMPEG, [
			'-hide_banner', '-loglevel', 'error', '-y', '-i', src,
			'-filter_complex',
			`[0:v]split=2[j][g];[j]scale='min(${side},iw)':'min(${side},ih)':force_original_aspect_ratio=decrease[outj];[g]scale=32:32:flags=area,format=gray[outg]`,
			'-map', '[outj]', '-frames:v', '1', '-q:v', '4', jpgPath,
			'-map', '[outg]', '-frames:v', '1', '-f', 'rawvideo', grayPath,
		], { timeout: 30_000 });

		const jpeg = fs.readFileSync(jpgPath);
		const gray = fs.readFileSync(grayPath);
		const phash64 = computePhash64(gray);

		return {
			jpeg,
			phash64,
			fileSha256,
			blank: isBlankFrame(gray),
		};
	} finally {
		fs.rmSync(work, { recursive: true, force: true });
	}
}

/**
 * Извлечь кадры из видео (или анимированного GIF) за один проход ffmpeg:
 *   — JPEG <= 768 px каждые `stepSec` секунд;
 *   — параллельный 32×32 grayscale поток для расчёта pHash64 каждого кадра;
 *   — отсев соседних одинаковых кадров по Хеммингу <= `dedupHamming`;
 *   — потолок `maxFrames` с равномерным прореживанием;
 *   — разметка до 3 опорных кадров (`anchorIdx: 0|1|2`, ~20%/50%/80%) для `media_fingerprints`
 *     и 1 представительного кадра (`isMemeRep: true`) для оценки мемности.
 */
export async function prepareVideoFrames(rawBuffer, fileName, tempDir, {
	stepSec = MOD_CONFIG.videoFrameStepSec,
	maxFrames = MOD_CONFIG.maxFramesPerVideo,
	dedupHamming = MOD_CONFIG.frameDedupHamming,
} = {}) {
	const fileSha256 = sha256Hex(rawBuffer);
	const work = fs.mkdtempSync(path.join(tempDir, 'vid-'));

	try {
		const src = path.join(work, `in${cleanExt(fileName, '.mp4')}`);
		const jpgPattern = path.join(work, 'f%04d.jpg');
		const grayPath = path.join(work, 'gray.raw');
		const side = MOD_CONFIG.imageSide;

		fs.writeFileSync(src, rawBuffer);

		await execFileAsync(FFMPEG, [
			'-hide_banner', '-loglevel', 'error', '-y', '-i', src,
			'-filter_complex',
			`[0:v]fps=1/${stepSec},split=2[j][g];[j]scale='min(${side},iw)':'min(${side},ih)':force_original_aspect_ratio=decrease[outj];[g]scale=32:32:flags=area,format=gray[outg]`,
			'-map', '[outj]', '-q:v', '4', jpgPattern,
			'-map', '[outg]', '-f', 'rawvideo', grayPath,
		], { timeout: 60_000 });

		const files = fs.readdirSync(work).filter(name => /^f\d+\.jpg$/.test(name)).sort();

		if (files.length === 0) {
			// Короткий клип < stepSec — вытаскиваем хотя бы первый кадр
			const single = await prepareImage(rawBuffer, fileName, tempDir);
			return {
				fileSha256,
				frames: [{
					t: 0,
					sha256: `${fileSha256}@0s`,
					jpeg: single.jpeg,
					phash64: single.phash64,
					blank: single.blank,
					anchorIdx: 0,
					isMemeRep: true,
				}],
			};
		}

		const grayAll = fs.existsSync(grayPath) ? fs.readFileSync(grayPath) : Buffer.alloc(0);
		const rawFrames = [];

		for (let i = 0; i < files.length; i++) {
			const grayOffset = i * 1024;

			if (grayOffset + 1024 > grayAll.length) {
				break;
			}

			const gray32 = grayAll.subarray(grayOffset, grayOffset + 1024);
			const phash64 = computePhash64(gray32);
			const blank = isBlankFrame(gray32);
			const fullPath = path.join(work, files[i]);

			rawFrames.push({
				index: i,
				t: i * stepSec,
				path: fullPath,
				size: fs.statSync(fullPath).size,
				phash64,
				blank,
			});
		}

		// Отсев одинаковых подряд кадров по pHash64 (раздел 6, шаг 4)
		const deduped = [];

		for (const frame of rawFrames) {
			const prev = deduped.at(-1);

			if (prev && hamming64(prev.phash64, frame.phash64) <= dedupHamming) {
				continue;
			}

			deduped.push(frame);
		}

		// Если всё отсеялось (статичный клип) — оставляем первый непустой кадр
		const kept = deduped.length > 0 ? deduped : rawFrames.slice(0, 1);

		// Потолок на ролик с равномерным прореживанием
		let selected = kept;

		if (kept.length > maxFrames) {
			selected = [];

			for (let i = 0; i < maxFrames; i++) {
				const idx = Math.floor((i * (kept.length - 1)) / Math.max(1, maxFrames - 1));
				selected.push(kept[idx]);
			}
		}

		// Выбираем до 3 опорных кадров (~20%, 50%, 80%) для media_fingerprints (раздел 17.4)
		const informative = selected.filter(frame => !frame.blank && frame.size > 4000);
		const pool = informative.length > 0 ? informative : selected;
		const anchorTargets = pool.length >= 3
			? [
				pool[Math.floor(pool.length * 0.2)],
				pool[Math.floor(pool.length * 0.5)],
				pool[Math.floor(pool.length * 0.8)],
			]
			: pool;
		const anchorMap = new Map();
		let anchorSeq = 0;

		for (const target of anchorTargets) {
			if (!anchorMap.has(target.index)) {
				anchorMap.set(target.index, anchorSeq++);
			}
		}

		// Один представительный непустой кадр из середины — для оценки мемности
		const memeRep = pool[Math.floor(pool.length / 2)];

		const frames = selected.map(frame => ({
			t: frame.t,
			sha256: `${fileSha256}@${frame.t}s`,
			jpeg: fs.readFileSync(frame.path),
			phash64: frame.phash64,
			blank: frame.blank,
			anchorIdx: anchorMap.has(frame.index) ? anchorMap.get(frame.index) : null,
			isMemeRep: memeRep ? frame.index === memeRep.index : false,
		}));

		return { fileSha256, frames };
	} finally {
		fs.rmSync(work, { recursive: true, force: true });
	}
}

/** Длительность медиафайла в секундах через ffprobe (или null при сбое). */
async function probeDuration(filePath) {
	try {
		const { stdout } = await execFileAsync(FFPROBE, [
			'-v', 'error', '-show_entries', 'format=duration',
			'-of', 'default=noprint_wrappers=1:nokey=1', filePath,
		], { timeout: 10_000 });
		const sec = Number.parseFloat(String(stdout).trim());
		return Number.isFinite(sec) && sec > 0 ? sec : null;
	} catch {
		return null;
	}
}

/**
 * Извлечь и склеить аудиодорожки одной рисковой темы (аудиофайлы + звук видео)
 * в один mono 16 kHz MP3 с 0,5 с паузой между клипами и таблицей таймкодов
 * (раздел 17.5, пункт 2).
 *
 * @param {Array<{buffer: Buffer, file: string, round: number, theme: number, question: number, side: string}>} clips
 * @param {string} tempDir
 * @param {{maxTotalSec?: number}} [options]
 * @returns {Promise<{buffer: Buffer, mimeType: string, durationSec: number, timeline: object[]}|null>}
 */
export async function stitchThemeAudio(clips, tempDir, {
	maxTotalSec = MOD_CONFIG.audioMaxThemeSec,
	maxClipSec = 0,
} = {}) {
	if (!Array.isArray(clips) || clips.length === 0) {
		return null;
	}

	const work = fs.mkdtempSync(path.join(tempDir, 'aud-'));

	try {
		const silencePath = path.join(work, 'silence.wav');
		await execFileAsync(FFMPEG, [
			'-hide_banner', '-loglevel', 'error', '-y',
			'-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono',
			'-t', '0.5', '-c:a', 'pcm_s16le', silencePath,
		], { timeout: 15_000 });

		const parts = [];
		const timeline = [];
		let totalSec = 0;

		for (let i = 0; i < clips.length && totalSec < maxTotalSec; i++) {
			const clip = clips[i];
			const src = clip.filePath || path.join(work, `src_${i}${cleanExt(clip.file, '.bin')}`);
			const wav = path.join(work, `clip_${i}.wav`);
			const rawRemain = Math.max(3, Math.floor(maxTotalSec - totalSec));
			const remain = maxClipSec > 0 ? Math.min(rawRemain, maxClipSec) : Math.max(5, rawRemain);

			if (!clip.filePath) {
				fs.writeFileSync(src, clip.buffer);
			}

			try {
				await execFileAsync(FFMPEG, [
					'-hide_banner', '-loglevel', 'error', '-y',
					'-i', src, '-vn', '-ac', '1', '-ar', '16000',
					'-t', String(remain), '-c:a', 'pcm_s16le', wav,
				], { timeout: 25_000 });
			} catch {
				// У видео может не быть аудиодорожки или битый кодек — просто пропускаем
				continue;
			}

			if (!fs.existsSync(wav) || fs.statSync(wav).size < 2000) {
				continue;
			}

			const dur = (await probeDuration(wav)) ?? (fs.statSync(wav).size / 32000);

			if (dur < 0.2) {
				continue;
			}

			if (parts.length > 0) {
				parts.push(silencePath);
				totalSec += 0.5;
			}

			const fromSec = Math.round(totalSec * 10) / 10;
			totalSec += dur;
			const toSec = Math.round(totalSec * 10) / 10;

			parts.push(wav);
			timeline.push({
				file: clip.file,
				round: clip.round,
				theme: clip.theme,
				question: clip.question,
				side: clip.side,
				fromSec,
				toSec,
			});
		}

		if (parts.length === 0) {
			return null;
		}

		const listPath = path.join(work, 'concat.txt');
		const listBody = parts
			.map(p => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
			.join('\n');
		fs.writeFileSync(listPath, listBody, 'utf8');

		const outMp3 = path.join(work, 'theme.mp3');
		await execFileAsync(FFMPEG, [
			'-hide_banner', '-loglevel', 'error', '-y',
			'-f', 'concat', '-safe', '0', '-i', listPath,
			'-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '32k', outMp3,
		], { timeout: 60_000 });

		return {
			buffer: fs.readFileSync(outMp3),
			mimeType: 'audio/mpeg',
			durationSec: Math.round(totalSec),
			timeline,
		};
	} finally {
		fs.rmSync(work, { recursive: true, force: true });
	}
}
