// 64-битный DCT перцептивный хеш (pHash64) и расстояние Хемминга.
//
// Используется в двух местах единого конвейера (nsfw-moderation.md, разделы 6 и 17.4):
//   1. Отсев одинаковых соседних кадров видео (Хемминг <= 5).
//   2. Локальные медиа-отпечатки `media_fingerprints.phash64` для антиплагиата
//      пережатых/переименованных картинок и видеокадров (Хемминг <= 6..8).
//
// Принимает сырой 32×32 буфер оттенков серого (1024 байта, которые ffmpeg отдаёт
// тем же проходом, что и уменьшенный JPEG). Без внешних зависимостей и без node:*.

const SIZE = 32;
const LOW = 8;

/** Предвычисленная матрица косинусов DCT-II: COS[u * 32 + x] = cos((2x + 1) * u * pi / 64). */
const COS = new Float64Array(LOW * SIZE);

for (let u = 0; u < LOW; u++) {
	for (let x = 0; x < SIZE; x++) {
		COS[u * SIZE + x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * SIZE));
	}
}

/**
 * Вычислить 64-битный DCT pHash по 32×32 grayscale буферу (1024 байта).
 * Возвращает знаковый 64-битный BigInt (`BigInt.asIntN(64, ...)`),
 * который без потерь ложится в SQLite INTEGER.
 *
 * @param {Uint8Array|Buffer} gray32 1024 байта яркости (32×32)
 * @returns {bigint}
 */
export function computePhash64(gray32) {
	if (!gray32 || gray32.length < SIZE * SIZE) {
		throw new Error(`ожидался буфер 32×32 (1024 байта), получено ${gray32?.length ?? 0}`);
	}

	// Проход по строкам: 32 строки × 8 низких частот
	const rowDct = new Float64Array(SIZE * LOW);

	for (let y = 0; y < SIZE; y++) {
		const rowOffset = y * SIZE;

		for (let u = 0; u < LOW; u++) {
			const cosOffset = u * SIZE;
			let sum = 0;

			for (let x = 0; x < SIZE; x++) {
				sum += gray32[rowOffset + x] * COS[cosOffset + x];
			}

			rowDct[y * LOW + u] = sum;
		}
	}

	// Проход по столбцам: 8 × 8 низкочастотных коэффициентов DCT
	const dct = new Float64Array(LOW * LOW);

	for (let v = 0; v < LOW; v++) {
		const cosOffset = v * SIZE;

		for (let u = 0; u < LOW; u++) {
			let sum = 0;

			for (let y = 0; y < SIZE; y++) {
				sum += rowDct[y * LOW + u] * COS[cosOffset + y];
			}

			dct[v * LOW + u] = sum;
		}
	}

	// Медиана по 63 AC-коэффициентам (исключаем DC [0,0], отвечающий за среднюю яркость)
	const ac = Array.from(dct.subarray(1)).sort((a, b) => a - b);
	const median = ac[31];

	let bits = 0n;

	for (let i = 0; i < 64; i++) {
		// Бит 0 (DC) не сравниваем с AC-медианой: фиксируем по средней яркости > 127
		const on = i === 0 ? (dct[0] / (SIZE * SIZE) > 127.5) : (dct[i] > median);

		if (on) {
			bits |= (1n << BigInt(i));
		}
	}

	return BigInt.asIntN(64, bits);
}

/** Расстояние Хемминга между двумя 64-битными хешами (0..64). */
export function hamming64(a, b) {
	let diff = BigInt.asUintN(64, BigInt(a) ^ BigInt(b));
	let count = 0;

	while (diff !== 0n) {
		diff &= diff - 1n;
		count++;
	}

	return count;
}

/**
 * Тёмный/почти однородный кадр (чёрная перебивка в начале или конце видео).
 * Возвращает true, если стандартное отклонение яркости 32×32 ниже порога.
 */
export function isBlankFrame(gray32, minStd = 8) {
	if (!gray32 || gray32.length < SIZE * SIZE) {
		return true;
	}

	let sum = 0;
	let sumSq = 0;

	for (let i = 0; i < SIZE * SIZE; i++) {
		const v = gray32[i];
		sum += v;
		sumSq += v * v;
	}

	const mean = sum / (SIZE * SIZE);
	const variance = sumSq / (SIZE * SIZE) - mean * mean;
	return Math.sqrt(Math.max(0, variance)) < minStd;
}
