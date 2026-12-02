// Набор Microsoft Fluent Emoji для комментариев: картинки и каталог.
//
//   node scripts/emoji.js        — собрать web/emoji/ заново
//
// Запускается руками и редко — когда захочется обновить набор. Ни сборка
// сайта, ни выкладка его не зовут: они берут готовую папку web/emoji/ как есть
// (см. copyEntry в scripts/build-web.js). Поэтому и ImageMagick с сетью нужны
// только тут, а не в Actions.
//
// ————— откуда что берётся —————
//
// Картинки — из @lobehub/fluent-emoji-3d: это те же объёмные Fluent Emoji
// из github.com/microsoft/fluentui-emoji (MIT), только уже разложенные
// по кодовым точкам — «1f44d-1f3fd.webp», — с оттенками кожи и флагами.
// В исходном хранилище Microsoft файлы лежат под английскими названиями
// по папкам, и сводить их к кодовым точкам пришлось бы своим словарём.
//
// Названия, слова для поиска, порядок и разбивка по группам — из emojibase-data:
// это данные Unicode CLDR, и в них есть русский, украинский и английский.
//
// Версии прибиты нарочно: обновление набора должно быть решением, а не тем,
// что случилось само при очередном запуске.
//
// ————— что получается —————
//
// web/emoji/<ключ>.webp — по картинке на эмодзи, 72×72. Ключ — кодовые точки
//   через дефис, без FE0F (см. emojiKey в web/emoji.js — там тот же расчёт).
//   72 точки — это самый крупный показ (одинокие эмодзи в комментарии,
//   2.25rem) на экране двойной плотности; исходные 256 весят втрое больше.
// web/emoji/ru.json, en.json, uk.json — каталог для панели выбора
//   (см. web/emoji-picker.js). Казахского в CLDR-данных emojibase нет,
//   и казахская страница берёт русский.
// web/emoji/LICENSE.txt — условия MIT обоих наборов: их требуется держать
//   рядом с тем, что раздаётся.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'web', 'emoji');

const IMAGES = '@lobehub/fluent-emoji-3d@1.1.0';
const DATA = 'emojibase-data@18.0.0';

/** Сторона картинки в точках. Почему 72 — см. шапку. */
const SIZE = 72;

/** Языки каталога и откуда у каждого слова для поиска. */
const LANGS = ['ru', 'en', 'uk'];

/** Группа «компоненты» — сами оттенки кожи и причёски; выбирать их незачем. */
const COMPONENT_GROUP = 2;

const TONES = [0x1f3fb, 0x1f3fc, 0x1f3fd, 0x1f3fe, 0x1f3ff];

const isWindows = process.platform === 'win32';

/** Условия MIT — дословно, как их требуется держать рядом с картинками. */
const MIT = `MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/** Ключ файла: кодовые точки через дефис, без FE0F. Тот же, что в web/emoji.js. */
function emojiKey(glyph) {
	return [...glyph]
		.map(char => char.codePointAt(0))
		.filter(code => code !== 0xfe0f)
		.map(code => code.toString(16).padStart(4, '0'))
		.join('-');
}

/**
 * Эмодзи в нужном оттенке кожи — так же, как это делает панель выбора
 * (см. withTone в web/emoji-picker.js): оттенок встаёт сразу за первым знаком,
 * а FE0F, если он стоял там, уходит.
 *
 * Правило верно не для всех: у пар («двое держатся за руки») оттенков два,
 * и стоят они у каждого человека свой. Таким оттенки в каталоге не обещаются
 * вовсе — сверка ниже отсекает всё, где правило разошлось с CLDR.
 */
function withTone(glyph, tone) {
	const chars = [...glyph];
	const rest = chars.slice(1);

	if (rest[0] === '\uFE0F') {
		rest.shift();
	}

	return [chars[0], String.fromCodePoint(tone), ...rest].join('');
}

function npmPack(spec, into) {
	const out = execFileSync(isWindows ? 'npm.cmd' : 'npm', ['pack', spec, '--silent'], {
		cwd: into,
		encoding: 'utf8',
		shell: isWindows,
	});

	const tarball = path.join(into, out.trim().split(/\r?\n/).pop());
	const folder = path.join(into, path.basename(tarball, '.tgz'));
	fs.mkdirSync(folder, { recursive: true });
	execFileSync('tar', ['-xzf', tarball, '-C', folder]);
	return path.join(folder, 'package');
}

function clearTarget() {
	fs.mkdirSync(target, { recursive: true });

	for (const name of fs.readdirSync(target)) {
		fs.rmSync(path.join(target, name), { recursive: true, force: true });
	}
}

/**
 * Уменьшить все картинки разом: один вызов ImageMagick на три с лишним тысячи
 * файлов, а не три тысячи вызовов. Пишет под прежними именами в work/small.
 */
function shrink(from, into) {
	fs.mkdirSync(into, { recursive: true });

	execFileSync('magick', [
		'mogrify',
		'-path', into,
		'-resize', `${SIZE}x${SIZE}`,
		'-quality', '82',
		'-define', 'webp:method=6',
		'-define', 'webp:alpha-quality=90',
		path.join(from, '*.webp'),
	], { stdio: 'inherit' });
}

function main() {
	const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fluent-emoji-'));

	try {
		console.log(`Скачиваю ${IMAGES} и ${DATA}…`);
		const images = npmPack(IMAGES, work);
		const data = npmPack(DATA, work);

		console.log(`Уменьшаю картинки до ${SIZE}×${SIZE}…`);
		const small = path.join(work, 'small');
		shrink(path.join(images, 'assets'), small);

		clearTarget();

		const keys = new Set();
		let bytes = 0;

		for (const name of fs.readdirSync(small)) {
			const key = name.replace(/\.webp$/, '').split('-').filter(part => part !== 'fe0f').join('-');

			if (keys.has(key)) {
				console.warn(`  повтор ключа ${key} (${name}) — пропускаю`);
				continue;
			}

			keys.add(key);
			fs.copyFileSync(path.join(small, name), path.join(target, `${key}.webp`));
			bytes += fs.statSync(path.join(target, `${key}.webp`)).size;
		}

		console.log(`Картинок: ${keys.size}, ${(bytes / 1024 / 1024).toFixed(1)} МБ.`);

		const english = new Map(JSON.parse(fs.readFileSync(path.join(data, 'en', 'data.json'), 'utf8'))
			.map(entry => [entry.hexcode, entry]));

		for (const lang of LANGS) {
			const entries = JSON.parse(fs.readFileSync(path.join(data, lang, 'data.json'), 'utf8'))
				.filter(entry => entry.group !== undefined && entry.group !== COMPONENT_GROUP)
				.filter(entry => keys.has(emojiKey(entry.emoji)))
				.sort((a, b) => a.order - b.order);

			const groups = new Map();

			for (const entry of entries) {
				const en = english.get(entry.hexcode);

				// Слова для поиска: свои метки и английское название вдобавок —
				// «fire» и «ok» набирают и на русской странице
				const words = new Set([...(entry.tags ?? [])]);

				if (lang !== 'en' && en?.label) {
					words.add(en.label);
				}

				const item = [entry.emoji, entry.label, [...words].join(' ').toLowerCase()];

				const tones = entry.skins ?? [];
				const toned = TONES.every((tone, index) => {
					const skin = tones.find(one => one.tone === index + 1);
					const glyph = withTone(entry.emoji, tone);
					return skin && emojiKey(skin.emoji) === emojiKey(glyph) && keys.has(emojiKey(glyph));
				});

				if (toned) {
					item.push(1);
				}

				if (!groups.has(entry.group)) {
					groups.set(entry.group, []);
				}

				groups.get(entry.group).push(item);
			}

			const catalog = { groups: [...groups].map(([group, list]) => [group, list]) };
			const file = path.join(target, `${lang}.json`);
			fs.writeFileSync(file, JSON.stringify(catalog), 'utf8');
			console.log(`Каталог ${lang}: ${entries.length} эмодзи, ${Math.round(fs.statSync(file).size / 1024)} КБ.`);
		}

		fs.writeFileSync(path.join(target, 'LICENSE.txt'), [
			'Fluent Emoji — https://github.com/microsoft/fluentui-emoji',
			'Copyright (c) Microsoft Corporation.',
			'',
			'Packaged by LobeHub — https://github.com/lobehub/fluent-emoji',
			'Copyright (c) 2023 LobeHub.',
			'',
			MIT,
			'',
			'————————————————————————————————————————',
			'',
			'Emoji names and keywords — emojibase-data (Unicode CLDR)',
			'',
			fs.readFileSync(path.join(data, 'LICENSE'), 'utf8').trim(),
			'',
		].join('\n'), 'utf8');

		console.log(`Готово: ${path.relative(root, target)}`);
	} finally {
		fs.rmSync(work, { recursive: true, force: true });
	}
}

main();
