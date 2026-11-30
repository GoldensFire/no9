// Кодирование сжатых AVIF-превью картинок и стоп-кадров видео для приватного R2.
//
// Повторяет проверенную дисциплину src/thumbs.js:
//   • на Ubuntu Actions AVIF пишет только ffmpeg (ImageMagick 6 только читает),
//     дома на Windows обычно умеют и magick, и ffmpeg;
//   • каждый результат проверяется по заголовку файла через isAvif().
//
// Картинки вписываются в 400×400 с сохранением пропорций (~10–14 КБ).
// Видео раскладывается в 1–3 стоп-кадра спрайтом через ffmpeg (~20–25 КБ).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { isAvif } from './thumbs.js';

const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const FFPROBE = process.env.FFPROBE || 'ffprobe';

const IMAGE_TOOLS = process.platform === 'win32' ? ['magick', FFMPEG] : ['magick', 'convert', FFMPEG];

/** Потолки размеров исходников, чтобы не гонять гигантские файлы впустую. */
export const MAX_IMAGE_SOURCE_BYTES = 25 * 1024 * 1024;
export const MAX_VIDEO_SOURCE_BYTES = 50 * 1024 * 1024;

/** Максимальная сторона превью картинки и высота кадра в видео-спрайте. */
const IMAGE_MAX_SIDE = 400;
const IMAGE_QUALITY = 50;
const VIDEO_TILE_HEIGHT = 220;
const VIDEO_SINGLE_WIDTH = 400;

/** Безопасные расширения, которые вообще пробуем кодировать. */
const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif']);
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'mkv', 'avi']);

/** Ограничение параллельности тяжёлых кодирований. */
const PARALLEL = 3;
let running = 0;
const waiting = [];

function schedule(task) {
	return new Promise((resolve, reject) => {
		const start = () => {
			running++;
			task().then(resolve, reject).finally(() => {
				running--;
				waiting.shift()?.();
			});
		};

		if (running < PARALLEL) {
			start();
		} else {
			waiting.push(start);
		}
	});
}

let availableImageTools;
let provenImageTool;
let hasFfmpegCache;

function probeCommand(cmd, flag = '-version') {
	try {
		execFileSync(cmd, [flag], { stdio: 'ignore', timeout: 10000 });
		return true;
	} catch {
		return false;
	}
}

function getImageTools() {
	if (availableImageTools !== undefined) {
		return availableImageTools;
	}

	availableImageTools = IMAGE_TOOLS.filter(cmd => probeCommand(cmd));
	return availableImageTools;
}

export function hasFfmpeg() {
	if (hasFfmpegCache === undefined) {
		hasFfmpegCache = probeCommand(FFMPEG);
	}

	return hasFfmpegCache;
}

export function hasPreviewEncoder() {
	return getImageTools().length > 0 || hasFfmpeg();
}

function runTool(file, args, timeout = 35000) {
	return new Promise((resolve, reject) => {
		execFile(file, args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
			if (error) {
				error.stderr = stderr;
				reject(error);
			} else {
				resolve(stdout);
			}
		});
	});
}

function extensionOf(name) {
	const dot = String(name ?? '').lastIndexOf('.');
	return dot >= 0 ? String(name).slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '') : '';
}

/** Определить, поддерживается ли кодирование превью для этого файла. */
export function previewKindFor(file) {
	if (!file || file.offsite || !file.crc || !file.bytes || file.bytes <= 0) {
		return null;
	}

	const ext = extensionOf(file.name || file.rawPath);

	if (file.kind === 'image' && IMAGE_EXTS.has(ext) && file.bytes <= MAX_IMAGE_SOURCE_BYTES) {
		return 'image';
	}

	if (file.kind === 'video' && VIDEO_EXTS.has(ext) && file.bytes <= MAX_VIDEO_SOURCE_BYTES) {
		return 'video';
	}

	return null;
}

/** Ключ превью в R2: дедупликация по CRC32 + точному размеру исходника. */
export function mediaPreviewKey(file) {
	return `${file.crc}_${file.bytes}.avif`;
}

function imageArgs(tool, source, target) {
	if (tool === 'magick' || tool === 'convert') {
		return [tool, [
			`${source}[0]`,
			'-auto-orient',
			'-resize', `${IMAGE_MAX_SIDE}x${IMAGE_MAX_SIDE}>`,
			'-quality', String(IMAGE_QUALITY),
			'-strip',
			target,
		]];
	}

	// Чётные размеры обязательны для yuv420p/AV1 в ffmpeg
	const vf = `scale='min(${IMAGE_MAX_SIDE},iw)':'min(${IMAGE_MAX_SIDE},ih)':force_original_aspect_ratio=decrease,scale='max(2,trunc(iw/2)*2)':'max(2,trunc(ih/2)*2)'`;

	return [FFMPEG, [
		'-hide_banner', '-loglevel', 'error', '-y',
		'-i', source,
		'-frames:v', '1',
		'-vf', vf,
		'-pix_fmt', 'yuv420p',
		target,
	]];
}

async function encodeImageAvif(sourcePath, targetPath) {
	const candidates = getImageTools();
	const order = provenImageTool
		? [provenImageTool, ...candidates.filter(t => t !== provenImageTool)]
		: candidates;

	for (const tool of order) {
		const [cmd, args] = imageArgs(tool, sourcePath, targetPath);

		try {
			await runTool(cmd, args, 30000);

			if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0 && isAvif(targetPath)) {
				provenImageTool = tool;
				return true;
			}
		} catch {
			// Пробуем следующий инструмент
		}

		fs.rmSync(targetPath, { force: true });
	}

	return false;
}

async function probeVideoDuration(sourcePath) {
	try {
		const out = await runTool(FFPROBE, [
			'-v', 'error',
			'-show_entries', 'format=duration',
			'-of', 'default=noprint_wrappers=1:nokey=1',
			sourcePath,
		], 10000);
		const sec = Number(String(out).trim());
		return Number.isFinite(sec) && sec > 0 ? sec : 0;
	} catch {
		return 0;
	}
}

async function encodeVideoSpriteAvif(sourcePath, targetPath, tmpDir) {
	if (!hasFfmpeg()) {
		return false;
	}

	const duration = await probeVideoDuration(sourcePath);

	// Для длинного видео берём 3 стоп-кадра (15%, 50%, 85%) и склеиваем в спрайт 3×1.
	// Если видео короткое (< 2 с) или длительность не определилась — 1 кадр с начала.
	if (duration >= 2) {
		const stamps = [duration * 0.15, duration * 0.5, duration * 0.85];
		const frames = [];

		for (let i = 0; i < stamps.length; i++) {
			const framePath = path.join(tmpDir, `f${i}.png`);

			try {
				await runTool(FFMPEG, [
					'-hide_banner', '-loglevel', 'error', '-y',
					'-ss', stamps[i].toFixed(2),
					'-i', sourcePath,
					'-frames:v', '1',
					'-vf', `scale=-2:${VIDEO_TILE_HEIGHT}`,
					framePath,
				], 25000);

				if (fs.existsSync(framePath) && fs.statSync(framePath).size > 0) {
					frames.push(framePath);
				}
			} catch {
				// Пропускаем неудачный кадр
			}
		}

		if (frames.length > 0) {
			const inputs = frames.flatMap(f => ['-i', f]);
			const filter = frames.length === 1
				? `scale='max(2,trunc(iw/2)*2)':'max(2,trunc(ih/2)*2)'`
				: `hstack=inputs=${frames.length},scale='max(2,trunc(iw/2)*2)':'max(2,trunc(ih/2)*2)'`;

			try {
				await runTool(FFMPEG, [
					'-hide_banner', '-loglevel', 'error', '-y',
					...inputs,
					...(frames.length > 1 ? ['-filter_complex', filter] : ['-vf', filter]),
					'-frames:v', '1',
					'-pix_fmt', 'yuv420p',
					targetPath,
				], 30000);

				if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0 && isAvif(targetPath)) {
					return true;
				}
			} catch {
				fs.rmSync(targetPath, { force: true });
			}
		}
	}

	// Фоллбэк: один кадр с начала ролика
	try {
		await runTool(FFMPEG, [
			'-hide_banner', '-loglevel', 'error', '-y',
			'-i', sourcePath,
			'-frames:v', '1',
			'-vf', `scale='min(${VIDEO_SINGLE_WIDTH},iw)':-2,scale='max(2,trunc(iw/2)*2)':'max(2,trunc(ih/2)*2)'`,
			'-pix_fmt', 'yuv420p',
			targetPath,
		], 30000);

		if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0 && isAvif(targetPath)) {
			return true;
		}
	} catch {
		fs.rmSync(targetPath, { force: true });
	}

	return false;
}

/**
 * Сжать буфер картинки или видео в компактный AVIF-буфер.
 * Возвращает Buffer или null, если файл повреждён / не удалось закодировать.
 *
 * @param {Buffer} buffer сырой медиафайл из .siq
 * @param {'image'|'video'} kind
 * @param {string} fileName исходное имя файла (для расширения временного файла)
 */
export function encodeMediaPreview(buffer, kind, fileName) {
	if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
		return Promise.resolve(null);
	}

	const ext = extensionOf(fileName) || (kind === 'video' ? 'mp4' : 'jpg');

	return schedule(async () => {
		const tmpDir = path.join(os.tmpdir(), `firepacks-plag-${crypto.randomBytes(6).toString('hex')}`);
		const sourcePath = path.join(tmpDir, `in.${ext}`);
		const targetPath = path.join(tmpDir, 'out.avif');

		try {
			fs.mkdirSync(tmpDir, { recursive: true });
			fs.writeFileSync(sourcePath, buffer);

			const ok = kind === 'video'
				? await encodeVideoSpriteAvif(sourcePath, targetPath, tmpDir)
				: await encodeImageAvif(sourcePath, targetPath);

			if (!ok) {
				return null;
			}

			return fs.readFileSync(targetPath);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
}
