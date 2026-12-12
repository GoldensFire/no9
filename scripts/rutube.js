// Записи «Своей игры» на Rutube (rutube.ru):
// открытый REST API (без ключей), прямой HLS OCR (без yt-dlp и Gemini),
// сверка тем с библиотекой и запись в D1.
//
//   node scripts/rutube.js                                                 обычный проход (за 30 дней)
//   node scripts/rutube.js --backfill                                      глубокий обход бэклога
//   node scripts/rutube.js --discover --dry                                только показать кандидатов
//   node scripts/rutube.js --videos=04c7571106a6d39428486583c04a4e1d --dry проверить одно видео без D1
//
// Остальные ключи — в src/rutube/run.js; анализ — stream-platforms-analysis.md.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../src/rutube/run.js';

const errorLog = process.env.VPS_LOGS_DIR
	? path.join(process.env.VPS_LOGS_DIR, 'rutube.log')
	: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'rutube.log');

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
