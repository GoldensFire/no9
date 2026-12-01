// Записи «Своей игры» на VK Видео (vkvideo.ru / api.vk.com):
// поиск и обход архивов каналов через анонимный токен (без VK_USER_TOKEN и cookies),
// прямой HLS OCR (без yt-dlp и без Gemini), сверка тем с библиотекой и запись в D1.
//
//   node scripts/vkvideo.js                                         обычный проход (за 14 дней)
//   node scripts/vkvideo.js --backfill                              глубокий обход поиска и каналов
//   node scripts/vkvideo.js --discover --dry                        только показать кандидатов
//   node scripts/vkvideo.js --videos=-195177506_456240037 --dry     проверить видео без D1
//
// Остальные ключи — в src/vkvideo/run.js; анализ — stream-platforms-analysis.md.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../src/vkvideo/run.js';

const errorLog = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'vkvideo.log');

run().catch(error => {
	console.error(error);
	try {
		fs.mkdirSync(path.dirname(errorLog), { recursive: true });
		fs.appendFileSync(errorLog, `[${new Date().toISOString()}] fatal: ${error?.stack || error}\n`, 'utf8');
	} catch {
		// игнорируем, если некуда писать
	}
	process.exit(1);
});
