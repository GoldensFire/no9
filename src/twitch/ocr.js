// Распознавание кадра:
//   • по умолчанию — Tesseract CLI, rus+eng (или TESS_LANG), режим 11 («разреженный
//     текст» — обычный не видит мелкую строку «Тема, цена»), по процессу на ядро;
//   • при OCR_ENGINE=rapidocr — постоянный пул Python-воркеров RapidOCR PP-OCRv5
//     (ch_PP-OCRv5_det_server + cyrillic_PP-OCRv5_rec_mobile, ONNX CPU, с авто-фоллбэком
//     на Tesseract, если Python/RapidOCR недоступны).
//
// Вывод:
//   • Tesseract: tsv (из него собираются строки с рамками bbox);
//   • RapidOCR: префикс RAPIDOCR_JSON\n + JSON-массив {text, bbox} (linesOf склеивает
//     боксы на одной горизонтальной строке табло, чтобы match.js видел «Тема 100 200 300»).

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RAPIDOCR_PREFIX = 'RAPIDOCR_JSON\n';

/** Строки из tsv Tesseract: текст и рамка. */
export function linesOfTsv(tsv) {
	const lines = new Map();
	for (const row of String(tsv).split('\n').slice(1)) {
		const c = row.split('\t');
		if (c.length < 12 || c[0] !== '5') continue;
		const text = c.slice(11).join('\t').trim();
		if (!text) continue;
		const key = `${c[1]}.${c[2]}.${c[3]}.${c[4]}`;
		const x0 = +c[6], y0 = +c[7], x1 = x0 + +c[8], y1 = y0 + +c[9];
		const l = lines.get(key);
		if (!l) lines.set(key, { words: [text], bbox: { x0, y0, x1, y1 } });
		else {
			l.words.push(text);
			l.bbox.x0 = Math.min(l.bbox.x0, x0); l.bbox.y0 = Math.min(l.bbox.y0, y0);
			l.bbox.x1 = Math.max(l.bbox.x1, x1); l.bbox.y1 = Math.max(l.bbox.y1, y1);
		}
	}
	return [...lines.values()].map(l => ({ text: l.words.join(' '), bbox: l.bbox }));
}

/**
 * Строки из RapidOCR JSON: отдельные боксы + склейка боксов на одной
 * горизонтальной строке (для строк табло «Тема 100 200 300 400 500»).
 */
export function linesOfRapidOcr(raw) {
	const body = raw.startsWith(RAPIDOCR_PREFIX) ? raw.slice(RAPIDOCR_PREFIX.length) : raw;
	let arr;
	try {
		arr = JSON.parse(body);
	} catch {
		return [];
	}
	if (!Array.isArray(arr)) return [];
	const out = [];
	const withBox = [];
	for (const item of arr) {
		if (!item || typeof item.text !== 'string') continue;
		const clean = item.text.replace(/\s+/g, ' ').trim();
		if (!clean) continue;
		const entry = item.bbox ? { text: clean, bbox: item.bbox } : { text: clean };
		out.push(entry);
		if (entry.bbox) withBox.push(entry);
	}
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
	return out;
}

/** Строки из простого текста (старый кэш без рамок). */
export function linesOfText(text) {
	return String(text).split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(text => ({ text }));
}

/** Строки из того, что лежит в кэше: RapidOCR JSON, tsv Tesseract или текст. */
export function linesOf(raw) {
	if (typeof raw !== 'string') return [];
	if (raw.startsWith(RAPIDOCR_PREFIX)) return linesOfRapidOcr(raw);
	return /^level\tpage_num/.test(raw) ? linesOfTsv(raw) : linesOfText(raw);
}

export function ocrWorkers() {
	if (/^rapidocr/i.test(String(process.env.OCR_ENGINE || ''))) {
		const envW = Number(process.env.RAPIDOCR_WORKERS || 0);
		if (envW >= 1) return Math.min(4, Math.trunc(envW));
		return Math.max(1, Math.min(2, Math.floor(os.cpus().length / 2) || 1));
	}
	return Math.max(1, Math.min(8, os.cpus().length));
}

/** Очередь распознавания Tesseract: не больше workers процессов разом. */
export function tesseractPool(workers = Math.max(1, Math.min(8, os.cpus().length))) {
	let active = 0;
	const waiting = [];
	const lang = process.env.TESS_LANG || 'rus+eng';
	const args = png => {
		const a = [png, 'stdout', '-l', lang, '--psm', '11'];
		if (process.env.TESSDATA_DIR) a.push('--tessdata-dir', process.env.TESSDATA_DIR);
		return [...a, 'tsv'];
	};
	async function recognize(png) {
		if (active >= workers) await new Promise(res => waiting.push(res));
		active++;
		try {
			const { stdout } = await run('tesseract', args(png), {
				env: { ...process.env, OMP_THREAD_LIMIT: '1' },
				maxBuffer: 1 << 24,
			});
			return stdout;
		} finally {
			active--;
			waiting.shift()?.();
		}
	}
	recognize.engine = `tesseract (${lang})`;
	recognize.workers = workers;
	recognize.close = () => {};
	return recognize;
}

/** Один постоянный Python-воркер RapidOCR PP-OCRv5. */
function createRapidWorker(pythonBin, scriptPath, threads) {
	let child = null;
	let rl = null;
	let readyPromise = null;
	let busy = false;
	let current = null;
	let dead = false;

	const failCurrent = err => {
		if (current) {
			const c = current;
			current = null;
			clearTimeout(c.timer);
			c.reject(err);
		}
		busy = false;
	};

	const start = () => {
		if (readyPromise) return readyPromise;
		readyPromise = new Promise((resolve, reject) => {
			let settled = false;
			let stderrTail = '';
			const proc = spawn(pythonBin, [scriptPath, '--threads', String(threads)], {
				stdio: ['pipe', 'pipe', 'pipe'],
				windowsHide: true,
			});
			child = proc;
			proc.unref();

			const startTimer = setTimeout(() => {
				if (!settled) {
					settled = true;
					try { proc.kill('SIGKILL'); } catch { /* ignore */ }
					reject(new Error(`RapidOCR worker startup timeout (${stderrTail.slice(-200)})`));
				}
			}, 120_000);
			startTimer.unref();

			proc.stderr.on('data', chunk => {
				stderrTail = (stderrTail + chunk.toString('utf8')).slice(-600);
			});

			rl = readline.createInterface({ input: proc.stdout });
			rl.on('line', line => {
				let msg;
				try {
					msg = JSON.parse(line);
				} catch {
					return;
				}
				if (!settled && msg.ready) {
					settled = true;
					clearTimeout(startTimer);
					resolve();
					return;
				}
				if (current) {
					const c = current;
					current = null;
					clearTimeout(c.timer);
					busy = false;
					if (msg.ok) c.resolve(RAPIDOCR_PREFIX + JSON.stringify(msg.lines || []));
					else c.reject(new Error(msg.error || 'RapidOCR error'));
				}
			});

			proc.on('error', err => {
				dead = true;
				clearTimeout(startTimer);
				if (!settled) {
					settled = true;
					reject(err);
				}
				failCurrent(err);
			});

			proc.on('exit', code => {
				dead = true;
				clearTimeout(startTimer);
				const err = new Error(`RapidOCR worker exited (${code}): ${stderrTail.slice(-160)}`);
				if (!settled) {
					settled = true;
					reject(err);
				}
				failCurrent(err);
			});
		});
		return readyPromise;
	};

	return {
		isIdle: () => !busy && !dead,
		isDead: () => dead,
		async run(png) {
			if (dead) throw new Error('RapidOCR worker dead');
			if (busy) throw new Error('RapidOCR worker busy');
			// Занимаем воркер СРАЗУ синхронно (до await start()), иначе при первом
			// параллельном пакете кадров pump() отдаст все кадры одному воркеру
			// и они перезапишут current, навсегда повесив Promise.all.
			busy = true;
			try {
				await start();
			} catch (err) {
				busy = false;
				throw err;
			}
			if (dead) {
				busy = false;
				throw new Error('RapidOCR worker dead');
			}
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					try { child?.kill('SIGKILL'); } catch { /* ignore */ }
					dead = true;
					failCurrent(new Error('RapidOCR frame timeout (60s)'));
				}, 60_000);
				timer.unref();
				current = { resolve, reject, timer };
				child.stdin.write(`${JSON.stringify({ path: png })}\n`);
			});
		},
		close() {
			dead = true;
			failCurrent(new Error('RapidOCR pool closed'));
			try { rl?.close(); } catch { /* ignore */ }
			try { child?.stdin?.end(); } catch { /* ignore */ }
			try { child?.kill('SIGTERM'); } catch { /* ignore */ }
		},
	};
}

/**
 * Пул постоянных воркеров RapidOCR PP-OCRv5 на CPU с автоматическим фоллбэком
 * на Tesseract при сбое запуска Python/ONNX.
 */
export function rapidOcrPool(workers = ocrWorkers()) {
	const scriptPath = path.join(root, 'scripts', 'rapidocr-worker.py');
	const pythonBin = process.env.RAPIDOCR_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
	const threads = Math.max(1, Number(process.env.RAPIDOCR_THREADS || 0) || Math.floor(os.cpus().length / Math.max(1, workers)) || 1);

	let fallback = null;
	let fallbackLogged = false;
	const pool = Array.from({ length: workers }, () => createRapidWorker(pythonBin, scriptPath, threads));
	const queue = [];
	let restarts = 0;

	const switchToFallback = reason => {
		if (!fallback) {
			fallback = tesseractPool();
			recognize.engine = `${fallback.engine} [fallback]`;
		}
		if (!fallbackLogged) {
			fallbackLogged = true;
			console.warn(`[ocr] RapidOCR недоступен (${String(reason).slice(0, 140)}) — переключаюсь на Tesseract`);
		}
		return fallback;
	};

	const pump = () => {
		if (fallback) {
			while (queue.length > 0) {
				const job = queue.shift();
				fallback(job.png).then(job.resolve, job.reject);
			}
			return;
		}
		while (queue.length > 0) {
			const idx = pool.findIndex(w => w.isIdle());
			if (idx === -1) break;
			const job = queue.shift();
			const worker = pool[idx];
			worker.run(job.png)
				.then(job.resolve)
				.catch(err => {
					if (worker.isDead() && restarts < workers * 2) {
						restarts++;
						pool[idx] = createRapidWorker(pythonBin, scriptPath, threads);
					}
					if (pool.every(w => w.isDead()) || /ENOENT|No module named|startup timeout/i.test(String(err?.message || ''))) {
						switchToFallback(err.message)(job.png).then(job.resolve, job.reject);
					} else {
						job.reject(err);
					}
				})
				.finally(() => pump());
		}
	};

	const close = () => {
		for (const w of pool) w.close();
		fallback?.close?.();
	};
	process.once('exit', close);

	async function recognize(png) {
		if (fallback) return fallback(png);
		if (!fs.existsSync(scriptPath)) {
			return switchToFallback('scripts/rapidocr-worker.py not found')(png);
		}
		return new Promise((resolve, reject) => {
			queue.push({ png, resolve, reject });
			pump();
		});
	}

	recognize.engine = `rapidocr-v5 (${workers}×${threads}t)`;
	recognize.workers = workers;
	recognize.close = close;
	return recognize;
}

/**
 * Очередь распознавания: Tesseract по умолчанию или RapidOCR PP-OCRv5 при OCR_ENGINE=rapidocr.
 * @returns {((png: string) => Promise<string>) & { engine: string, workers: number, close: () => void }}
 */
export function ocrPool(workers = ocrWorkers()) {
	if (/^rapidocr/i.test(String(process.env.OCR_ENGINE || ''))) {
		return rapidOcrPool(workers);
	}
	return tesseractPool(workers);
}
