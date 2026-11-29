// Определение бота-ведущего «Леонардо да Винчи» на кадрах SIGame / SIOnline.
//
// Работает поверх того же кадра 1280×720 без новых npm-зависимостей:
//   1. На декодировании кадра ffmpeg отдаёт второй выход — левую четверть
//      уменьшенного до 320×180 кадра (80×145 RGB24 = 34,8 КБ). Зона x: 0..25%,
//      y: 0..80% накрывает карточку ведущего в обоих клиентах SIGame
//      (современном SIOnline/Steam и классическом WPF).
//   2. Быстрый multi-scale шаблонный матчер (интегральное изображение для O(1)
//      цветового префильтра colDiff + нормализованная кросс-корреляция RGB NCC)
//      ищет стандартный портрет Леонардо да Винчи за ~5–20 мс/кадр.
//   3. Подтверждение подписи под аватаркой: сначала в уже распознанных строках
//      TSV, а если тёмно-синий фон спрятал белый текст от полнокадрового OCR —
//      точечный кроп полосы имени (2× апскейл, инверсия, tesseract --psm 7)
//      не более 3 раз на запись. Чужой ник под авой отклоняет человека с мем-авой.
//   4. Вердикт на отрезок пака [from, to] считается по 2-минутным корзинам
//      (чтобы густые кадры openings() не перевешивали остальную игру):
//      бот засчитывается, если он вёл строго > 50% игры (при ≥ 3 корзинах).
//
// Только для Node-сканеров (src/twitch/, src/youtube/); Worker этот файл не тянет.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const LEFT_W = 80;
export const LEFT_H = 145;
export const LEFT_BYTES = LEFT_W * LEFT_H * 3;

/** Dual-output фильтр ffmpeg: [full] → 1280×720 PNG, [left] → 80×145 RGB24 левой панели. */
export const MINI_FILTER = '[0:v]scale=1280:-2,split=2[full][mini];[mini]scale=320:180,crop=80:145:0:0[left]';

const BASE_W = 20;
const BASE_H = 32;
const SCALES = [0.75, 0.85, 0.93, 1.0, 1.08, 1.18, 1.30];

// Эталонный портрет Леонардо да Винчи (20×32 RGB24), снятый с чистого не затемнённого кадра SIOnline.
const TEMPLATE_B64 =
	'zotX0Jxnzpxp27SD3rqK37yM3baI4LyS376U4cGY4sOb4MGV3rqF4LeB5r+P5L2M5LR+2qFj04lE0HMm1Z9o0J5n'
	+ '27OB48GV3r2P3beH3bF84b2R5MWd58qk6cyq69Cu68+o3biD576J6b+P4rN93qpx3qVpzYQ+2LB/376Q4cKc4b+Z'
	+ '2bF82a554LaF5sOW5saa6Muh6s2n686p58mg68aV3rSA47iF4bJ73apw3KVp0otC27aK4cSe5Mio4L6U1apz3rV/'
	+ '58WV58me6syj7c+n7tCq686p58ea6seY68ye3riJ5baA5LJ436hs2pxX4b2T58qp272Y1a1637eD5L+L58eY7M2j'
	+ '6cec79Go8dOw7tSu68yg6cqb8tWs7Mue4rh75bl96Ll/251W376W48ut37yU27J+3bWB4LmG5sWW3rSD36tu6ciY'
	+ '8Ni07dex7dCr782f7cmc7cWZ7sWQ5b+I5LuD2Z9d48Ka4syr27iM4ryN4byN5cOW5MGRzpBL36pu7s2g7NOq7tGl'
	+ '7Mmc6cOT8tKn48CT5bqE6cGK7cWR3Jxh38OX38ql3ruN58ab5saa5MGT3rWD05ld3qhz4rGC3q15159h7b6L0pJj'
	+ '1pRl3J9p7L2C7MWP8MmZ5LN3276Q38ij48OW6Mqg58Wa4LeK3a97z5FWvWs3sUsquVYtxHBA5KxxvnFLpzgYx3JF'
	+ '46dp78iW8Myd5bd+3L2L38Sf4MSY5cic3b6Q37eF3ax2zZFay3xG3qRo3qJd5rJx9cqY6MSR3aZi9MyX47eB8syi'
	+ '8s6n7cSU4MGP5cih48ea5sib3baE5LqE4LB41JVZ7buE7cWT88uc6ciW9c+g89Wp9M6g78eY36xz7sSS8MqZ7cGN'
	+ '4sGR5cSa4b6S5cGT3rWC5biF4LWApEUf2YlU9NKh9dex0qFs6LBv99Wi5Lh+7cCB5Kto6Lp47sOL7LqA4L+P3rOC'
	+ '1qp048CR6siX5MOS3q57p0Qd0oNC8L+K7cSR2ZxosD4X4p1g88qQ36pp1ZJJ5apo7r6F7buB4L+P0qd026xy48GP'
	+ '58eY5MCR1aFpxHUy2ZVV251i5LJ7zoRNzno015RVz4hK3JhX25tU4ahn7r2E57Z82bZ/0qpy3bJ34r+L48OS6MOU'
	+ '1qFo36hr5raC5bN8zIhE3Z1d2JNSyHw6xG0k0H4/6Klk569w7b2D7L2D2q95x5BU2alw472J4cCO4byI3axx6L6K'
	+ '68SY7sWT6rqB4rFw6Lt24q5r36Jg4J1X5aZl565v67uB5rd905hcyIhM3alx2LF+37eB1J1i26Bm6sCP5ryL57yK'
	+ '6sGL682c7MiP5Ll56LV06LNw36Rg25JM57F36Ld90ZFUy49W3a5437+L16910p1ew39D2qJo2alt572I6L+F7s2b'
	+ '6saO68KG6rt+6LR04atp0o5G565w4q5v1KFs2KJt2Kdu4r2O37uJ1qlvyo1QzI1Q1ptZ5LB07b+C8MuX6cOL7cWN'
	+ '78WP6bp95bJ057d72qFh5Khl1adx2ap41KNr3rB94beB1p1o1J1mzY5P15hV3KRk3axu68OO6sKL68WP882b6L6D'
	+ '5rV37MOL3qlr5Kdkv38/yo5WzpJc1aRtzJVZ0YtQ2pxk5ax13qZt5bN46sGM7siZ68eV9tKi8c2e7cWO67+E8MWQ'
	+ '47B05qxruW40y4xUyo1S26Zw2KNuy4VF3qdx5LJ83qx15ruH7s+j89Gj7M2g7s+k8tKk7sqY6buE6rd54ahp5qts'
	+ 'xIFA0JVX26lv4bqP4LiK0JFX36dw4rF+4a9457WA7cSV7MeW8Mue99Kn89Gi68SR5rZ836hk4aRg5KNgv35B3Jxi'
	+ '0JRb5sKY58Sc4LGB2aNo47V92KVt36dr7LqE5ruH7sWQ7saS8cmX6b6H5rV45bBu36Vh2p5V1Jpb2q1336994rqN'
	+ '5r6U27KC6r+J3bF73Ktx57N068GI78qZ8MiY6sKJ4bl65bp84bJ267l+5rJx3KFY1pVQ261+37aL4reH68OU5L6N'
	+ '5L6O5b+Q6sCP7MON7syb6smY7MWR68KL7cGJ7L6F67qB6rV95bFv3Z9a1JdS27CB4LyP3LmK37iL5L2N4buJ6MSU'
	+ '5sKQ4LyH7cqa6sqb68aU7sWR7sSO7L+G4q1z5Kx057R52ZxY151b3bOF4LyU58ak38CZ5MSd5cWc5MOZ5sOV5cGP'
	+ '7Mue7cyi7cma7seT7sWP6Lt/26do5K1u4K5t1ZlL0ZhY3LV/3sGa48il4smj48mm58yr6Mun58eg6cWd68ie68if'
	+ '6sib5LuD47h63q5t36to4Khj3qFczoovyYtB16dw4LuS3sOf38ei4smm4smp5cqn58mj3rOA3rB36cWW5L2J47mA'
	+ '4LBv4axt46pr4adn36dkzog50Ik50qFo2LCD3L6Q3cGZ5Mii5sml5cik6Mmk5L2P47WA4riA4LF03atq36xr36hr'
	+ '2qFf2qBg15JG1489xHMo05pf0KBp166A2riL372S372U4L+V37uO37WD3q5026Zl2qFa26Re15lQ1ZRI3Z1a2JxY'
	+ '3JtTz3cj';

const NCC_THRESHOLD = 0.84;
const COLDIFF_THRESHOLD = 115;
const CHROM_THRESHOLD = 0.10;
const MIN_STD = 18;
const BUCKET_S = 120;
const MIN_BUCKETS = 3;

const LEONARDO_NAME_RE = /[лпд]еонард|да\s*винч|винчи|бинчи|leonard|vinci/i;
const LEONARDO_WORDS = ['леонардо', 'винчи', 'leonardo', 'vinci'];
const UI_NOISE_WORDS = new Set([
	'выбираете', 'выбирает', 'ведущий', 'игрок', 'игроки', 'вопрос', 'ответ', 'ответить',
	'пас', 'очки', 'раунд', 'тема', 'темы', 'апелляция', 'пауза', 'старт', 'ready',
	'showman', 'player', 'pass', 'answer', 'round', 'theme', 'score', 'select',
]);

function resampleRgb(src, sw, sh, dw, dh) {
	const out = new Uint8Array(dw * dh * 3);
	const rx = (sw - 1) / Math.max(1, dw - 1);
	const ry = (sh - 1) / Math.max(1, dh - 1);
	for (let y = 0; y < dh; y++) {
		const sy = y * ry;
		const y0 = Math.floor(sy);
		const y1 = Math.min(sh - 1, y0 + 1);
		const fy = sy - y0;
		for (let x = 0; x < dw; x++) {
			const sx = x * rx;
			const x0 = Math.floor(sx);
			const x1 = Math.min(sw - 1, x0 + 1);
			const fx = sx - x0;
			const i00 = (y0 * sw + x0) * 3;
			const i10 = (y0 * sw + x1) * 3;
			const i01 = (y1 * sw + x0) * 3;
			const i11 = (y1 * sw + x1) * 3;
			const o = (y * dw + x) * 3;
			for (let c = 0; c < 3; c++) {
				const top = src[i00 + c] * (1 - fx) + src[i10 + c] * fx;
				const bot = src[i01 + c] * (1 - fx) + src[i11 + c] * fx;
				out[o + c] = Math.round(top * (1 - fy) + bot * fy);
			}
		}
	}
	return out;
}

function buildTemplates() {
	const base = Buffer.from(TEMPLATE_B64, 'base64');
	return SCALES.map(scale => {
		const w = Math.max(12, Math.round(BASE_W * scale));
		const h = Math.max(18, Math.round(BASE_H * scale));
		const rgb = scale === 1 ? new Uint8Array(base) : resampleRgb(base, BASE_W, BASE_H, w, h);
		const n = w * h;
		let sumR = 0, sumG = 0, sumB = 0;
		for (let i = 0; i < rgb.length; i += 3) {
			sumR += rgb[i];
			sumG += rgb[i + 1];
			sumB += rgb[i + 2];
		}
		const mR = sumR / n, mG = sumG / n, mB = sumB / n;
		const mSum = mR + mG + mB;
		const cR = mR / mSum, cG = mG / mSum, cB = mB / mSum;
		const meanAll = mSum / 3;
		const zero = new Float32Array(rgb.length);
		let sq = 0;
		for (let i = 0; i < rgb.length; i++) {
			const d = rgb[i] - meanAll;
			zero[i] = d;
			sq += d * d;
		}
		return { scale, w, h, n, mR, mG, mB, cR, cG, cB, zero, norm: Math.sqrt(sq) };
	});
}

const TEMPLATES = buildTemplates();

function evalWindow(rgb, tpl, x, y, meanAll) {
	const { w, h, n, zero, norm } = tpl;
	let dot = 0;
	let varSum = 0;
	let ti = 0;
	for (let dy = 0; dy < h; dy++) {
		let si = ((y + dy) * LEFT_W + x) * 3;
		for (let dx = 0; dx < w; dx++, si += 3, ti += 3) {
			const dr = rgb[si] - meanAll;
			const dg = rgb[si + 1] - meanAll;
			const db = rgb[si + 2] - meanAll;
			dot += dr * zero[ti] + dg * zero[ti + 1] + db * zero[ti + 2];
			varSum += dr * dr + dg * dg + db * db;
		}
	}
	const std = Math.sqrt(varSum / (n * 3));
	if (std < MIN_STD || varSum <= 0 || norm <= 0) return -1;
	return dot / (norm * Math.sqrt(varSum));
}

/**
 * Найти портрет Леонардо да Винчи в левой панели (80×145 RGB24 из кадра 320×180).
 *
 * @param {Buffer|Uint8Array} rgbBuf
 * @returns {{ matched: boolean, ncc: number, colDiff: number, box: { x: number, y: number, w: number, h: number } | null }}
 */
export function matchLeonardoAvatar(rgbBuf) {
	if (!rgbBuf || rgbBuf.length < LEFT_BYTES) {
		return { matched: false, ncc: -1, colDiff: 999, box: null };
	}

	// Интегральные изображения R, G, B для O(1) среднего цвета окна
	const stride = LEFT_W + 1;
	const sz = stride * (LEFT_H + 1);
	const intR = new Int32Array(sz);
	const intG = new Int32Array(sz);
	const intB = new Int32Array(sz);

	for (let y = 0; y < LEFT_H; y++) {
		let rR = 0, rG = 0, rB = 0;
		const rowOff = (y + 1) * stride;
		const prevOff = y * stride;
		let si = y * LEFT_W * 3;
		for (let x = 0; x < LEFT_W; x++, si += 3) {
			rR += rgbBuf[si];
			rG += rgbBuf[si + 1];
			rB += rgbBuf[si + 2];
			intR[rowOff + x + 1] = intR[prevOff + x + 1] + rR;
			intG[rowOff + x + 1] = intG[prevOff + x + 1] + rG;
			intB[rowOff + x + 1] = intB[prevOff + x + 1] + rB;
		}
	}

	let best = { ncc: -1, colDiff: 999, chromDiff: 1, x: 0, y: 0, tpl: null };

	for (const tpl of TEMPLATES) {
		const { w, h, n, mR: tR, mG: tG, mB: tB, cR, cG, cB } = tpl;
		const maxX = LEFT_W - w;
		const maxY = LEFT_H - h;
		for (let y = 0; y <= maxY; y++) {
			const rowA = y * stride;
			const rowC = (y + h) * stride;
			for (let x = 0; x <= maxX; x++) {
				const a = rowA + x;
				const b = a + w;
				const c = rowC + x;
				const d = c + w;
				const mR = (intR[d] - intR[b] - intR[c] + intR[a]) / n;
				const mG = (intG[d] - intG[b] - intG[c] + intG[a]) / n;
				const mB = (intB[d] - intB[b] - intB[c] + intB[a]) / n;
				if (mR <= mG || mG <= mB || (mR - mB) < 28) continue;
				const colDiff = Math.abs(mR - tR) + Math.abs(mG - tG) + Math.abs(mB - tB);
				if (colDiff > COLDIFF_THRESHOLD) continue;
				const mSum = mR + mG + mB;
				const chromDiff = Math.abs(mR / mSum - cR) + Math.abs(mG / mSum - cG) + Math.abs(mB / mSum - cB);
				if (chromDiff > CHROM_THRESHOLD) continue;
				const ncc = evalWindow(rgbBuf, tpl, x, y, mSum / 3);
				if (ncc > best.ncc) {
					best = { ncc, colDiff, chromDiff, x, y, tpl };
				}
			}
		}
	}

	const matched = best.tpl !== null
		&& best.ncc >= NCC_THRESHOLD
		&& best.colDiff <= COLDIFF_THRESHOLD
		&& best.chromDiff <= CHROM_THRESHOLD;
	return {
		matched,
		ncc: Number(best.ncc.toFixed(4)),
		colDiff: Math.round(best.colDiff),
		box: best.tpl ? { x: best.x * 4, y: best.y * 4, w: best.tpl.w * 4, h: best.tpl.h * 4 } : null,
	};
}

function editDistance(a, b) {
	if (a === b) return 0;
	const la = a.length, lb = b.length;
	if (!la) return lb;
	if (!lb) return la;
	if (Math.abs(la - lb) > 3) return 99;
	let prev = Array.from({ length: lb + 1 }, (_, i) => i);
	let cur = new Array(lb + 1);
	for (let i = 1; i <= la; i++) {
		cur[0] = i;
		const ca = a[i - 1];
		for (let j = 1; j <= lb; j++) {
			const cost = ca === b[j - 1] ? 0 : 1;
			cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
		}
		[prev, cur] = [cur, prev];
	}
	return prev[lb];
}

function isLeonardoText(text) {
	const raw = String(text || '').trim();
	if (!raw) return false;
	if (LEONARDO_NAME_RE.test(raw)) return true;
	const words = raw.toLowerCase().replace(/ё/g, 'е').match(/[а-яa-z]{4,}/g) || [];
	for (const w of words) {
		for (const target of LEONARDO_WORDS) {
			if (editDistance(w, target) <= 2) return true;
		}
	}
	return false;
}

function classifyHostCaption(text) {
	const raw = String(text || '').trim();
	if (!raw) return 'empty';
	if (isLeonardoText(raw)) return 'confirmed';
	const words = (raw.toLowerCase().replace(/ё/g, 'е').match(/[а-яa-z]{4,}/g) || [])
		.filter(w => !UI_NOISE_WORDS.has(w));
	return words.length > 0 ? 'contradicted' : 'empty';
}

/**
 * Проверить подпись под найденной аватаркой среди уже распознанных TSV-строк кадра.
 *
 * @param {Array<{ text: string, bbox?: { x0: number, y0: number, x1: number, y1: number } }>} lines
 * @param {{ x: number, y: number, w: number, h: number }} box координаты в 1280×720
 * @returns {'confirmed'|'contradicted'|'empty'}
 */
export function checkHostNameInLines(lines, box) {
	if (!box || !Array.isArray(lines) || !lines.length) return 'empty';
	const yMin = box.y + box.h - 14;
	const yMax = box.y + box.h + 62;
	const xMin = Math.max(0, box.x - 95);
	const xMax = box.x + box.w + 95;
	const near = [];
	for (const l of lines) {
		const b = l.bbox;
		if (!b) continue;
		const cy = (b.y0 + b.y1) / 2;
		if (cy < yMin || cy > yMax) continue;
		if (b.x1 < xMin || b.x0 > xMax) continue;
		near.push(l.text);
	}
	return classifyHostCaption(near.join(' '));
}

/**
 * Точечная проверка подписи под аватаркой: вырезаем полосу имени, инвертируем
 * (чёрный текст на белом) и прогоняем через tesseract --psm 7 (~0,5–0,8 с).
 */
export async function verifyHostNameCrop(png, box, { ffmpeg = process.env.FFMPEG || 'ffmpeg', tmp } = {}) {
	if (!png || !box || !fs.existsSync(png)) return 'empty';
	const cx = Math.max(0, Math.round(box.x - 80));
	const cy = Math.max(0, Math.round(box.y + box.h - 4));
	const cw = Math.max(60, Math.min(1280 - cx, Math.round(box.w + 160)));
	const ch = Math.max(24, Math.min(720 - cy, 46));
	const cropPng = path.join(tmp || path.dirname(png), `${path.basename(png, '.png')}_host.png`);
	try {
		await execFileAsync(ffmpeg, [
			'-hide_banner', '-loglevel', 'error', '-y',
			'-i', png,
			'-vf', `crop=${cw}:${ch}:${cx}:${cy},scale=iw*2:ih*2,format=gray,negate`,
			cropPng,
		], { timeout: 15_000, windowsHide: true });
		if (!fs.existsSync(cropPng) || fs.statSync(cropPng).size === 0) return 'empty';
		const args = [cropPng, 'stdout', '-l', 'rus+eng', '--psm', '7'];
		if (process.env.TESSDATA_DIR) args.push('--tessdata-dir', process.env.TESSDATA_DIR);
		const { stdout } = await execFileAsync('tesseract', args, {
			env: { ...process.env, OMP_THREAD_LIMIT: '1' },
			timeout: 15_000,
			windowsHide: true,
		});
		return classifyHostCaption(stdout);
	} catch {
		return 'empty';
	} finally {
		fs.rmSync(cropPng, { force: true });
	}
}

/**
 * Полная проверка одного кадра (вызывать ДО удаления png).
 *
 * @param {Buffer|null} rgbBuf срез левой панели 80×145 RGB24
 * @param {Array} lines строки из linesOf(tsv)
 * @param {string|null} png путь к полному кадру 1280×720 (для точечного кропа имени)
 * @param {{ cropTries: number, maxCrops?: number, ffmpeg?: string, tmp?: string }} state
 */
export async function inspectShowman(rgbBuf, lines, png, state = { cropTries: 0 }) {
	const match = matchLeonardoAvatar(rgbBuf);
	if (!match.matched) {
		return { bot: false, ncc: match.ncc, colDiff: match.colDiff, name: 'none' };
	}
	let name = checkHostNameInLines(lines, match.box);
	const maxCrops = state.maxCrops ?? 3;
	if (name === 'empty' && png && state.cropTries < maxCrops) {
		state.cropTries++;
		name = await verifyHostNameCrop(png, match.box, state);
	}
	if (name === 'contradicted') {
		return { bot: false, ncc: match.ncc, colDiff: match.colDiff, name };
	}
	return { bot: true, ncc: match.ncc, colDiff: match.colDiff, name };
}

/**
 * Вердикт «большую часть игры вёл бот Леонардо да Винчи» по кадрам отрезка пака.
 * Кадры группируются в 2-минутные корзины, чтобы плотные кадры начала (openings)
 * не перевешивали остальную игру.
 *
 * @param {Array<{ t: number, sign: boolean, host?: { bot: boolean, ncc: number, name: string } }>} frames
 * @param {{ from: number, to: number }} pack
 * @returns {1 | 0 | null}
 */
export function judgeHostBot(frames, pack) {
	const buckets = new Map();
	let confirmed = 0;
	let contradicted = 0;
	let botNccSum = 0;
	let botNccCount = 0;

	for (const f of frames) {
		if (!f.sign || !f.host) continue;
		if (f.t < pack.from || f.t > pack.to) continue;
		const b = Math.floor(f.t / BUCKET_S);
		let entry = buckets.get(b);
		if (!entry) buckets.set(b, entry = { bot: 0, human: 0 });
		if (f.host.bot) {
			entry.bot++;
			botNccSum += f.host.ncc || 0;
			botNccCount++;
			if (f.host.name === 'confirmed') confirmed++;
		} else {
			entry.human++;
			if (f.host.name === 'contradicted') contradicted++;
		}
	}

	if (buckets.size < MIN_BUCKETS) return null;
	let botBuckets = 0;
	for (const entry of buckets.values()) {
		if (entry.bot > entry.human) botBuckets++;
	}
	const share = botBuckets / buckets.size;
	const avgNcc = botNccCount > 0 ? botNccSum / botNccCount : 0;
	if (share > 0.5 && (confirmed >= 1 || (avgNcc >= 0.92 && contradicted === 0))) {
		return 1;
	}
	return 0;
}

/**
 * Вердикт по ответам Gemini Video API (`hosts: [{ clip, host }]`).
 *
 * @param {Array<{ t: number, host: 'leonardo_bot'|'human'|'unknown' }>} hostClips
 * @param {{ from: number, to: number }} pack
 * @param {boolean} [singlePack]
 * @returns {1 | 0 | null}
 */
export function judgeHostBotGemini(hostClips, pack, singlePack = false) {
	if (!Array.isArray(hostClips) || !hostClips.length) return null;
	let known = hostClips.filter(c =>
		(c.host === 'leonardo_bot' || c.host === 'human')
		&& c.t >= pack.from - 180
		&& c.t <= pack.to + 180,
	);
	if (known.length < 2 && singlePack) {
		known = hostClips.filter(c => c.host === 'leonardo_bot' || c.host === 'human');
	}
	if (known.length < 2) return null;
	const bots = known.filter(c => c.host === 'leonardo_bot').length;
	return bots / known.length > 0.5 ? 1 : 0;
}
