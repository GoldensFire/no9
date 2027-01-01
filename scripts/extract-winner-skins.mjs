// Извлекает 22 бесшовных тайла (11 dark + 11 light) из прототипа
// firepacks-winner-variants-v17.html и пережимает их в AVIF в web/pack-skins/.
//
// Запуск: node scripts/extract-winner-skins.mjs [путь-к-html]

import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const root = path.resolve(import.meta.dirname, '..');
const srcPath = process.argv[2] || 'C:/Users/ConterStirk/Downloads/firepacks-winner-variants-v17.html';
const outDir = path.join(root, 'web', 'pack-skins');

const html = fs.readFileSync(srcPath, 'utf8');
const styleMatch = html.match(/<style id="fp-winner-styles">([\s\S]*?)<\/style>/);
if (!styleMatch) {
	throw new Error('Не найден <style id="fp-winner-styles"> в прототипе');
}

const css = styleMatch[1];
const tileRegex = /--fpw-tile-(p\d+(?:-light)?)\s*:\s*url\("data:image\/webp;base64,([A-Za-z0-9+/=]+)"\)/g;

fs.mkdirSync(outDir, { recursive: true });

let count = 0;
let totalWebp = 0;
let totalAvif = 0;

const matches = [...css.matchAll(tileRegex)];
if (matches.length !== 22) {
	throw new Error(`Ожидалось 22 тайла, найдено ${matches.length}`);
}

for (const [, rawName, b64] of matches) {
	const webpBuf = Buffer.from(b64, 'base64');
	if (webpBuf.subarray(0, 4).toString('ascii') !== 'RIFF' || webpBuf.subarray(8, 12).toString('ascii') !== 'WEBP') {
		throw new Error(`Повреждённый WebP-заголовок у ${rawName}`);
	}

	const fileName = `ny-${rawName}.avif`;
	const outPath = path.join(outDir, fileName);

	const avifBuf = await sharp(webpBuf)
		.avif({ quality: 64, effort: 6 })
		.toBuffer();

	// Проверка AVIF-заголовка (ftyp avif/avis/mif1)
	const ftyp = avifBuf.subarray(4, 8).toString('ascii');
	if (ftyp !== 'ftyp') {
		throw new Error(`Невалидный AVIF у ${fileName}`);
	}

	fs.writeFileSync(outPath, avifBuf);
	count += 1;
	totalWebp += webpBuf.length;
	totalAvif += avifBuf.length;

	const meta = await sharp(avifBuf).metadata();
	const kbWebp = (webpBuf.length / 1024).toFixed(1).padStart(5);
	const kbAvif = (avifBuf.length / 1024).toFixed(1).padStart(5);
	const saved = (100 - (avifBuf.length / webpBuf.length) * 100).toFixed(0).padStart(3);
	console.log(`${fileName.padEnd(20)} ${meta.width}x${meta.height}  WebP ${kbWebp} KB -> AVIF ${kbAvif} KB (${saved}% saved)`);
}

console.log(`\nГотово: ${count} файлов в web/pack-skins/`);
console.log(`Итого: WebP ${(totalWebp / 1024).toFixed(1)} KB -> AVIF ${(totalAvif / 1024).toFixed(1)} KB (${(100 - (totalAvif / totalWebp) * 100).toFixed(1)}% экономии)`);
