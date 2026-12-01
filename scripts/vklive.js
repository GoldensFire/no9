// Записи «Своей игры» на VK Видео Live (live.vkvideo.ru):
// найти VOD категории SIGame и известных каналов, снять кадры напрямую из HLS
// (без yt-dlp и без Gemini), сверить темы с библиотекой и положить вердикты в D1.
//
//   node scripts/vklive.js                                     обычный проход (за 14 дней)
//   node scripts/vklive.js --backfill                          полный бэклог категории SIGame и каналов
//   node scripts/vklive.js --discover --dry                    только показать кандидатов
//   node scripts/vklive.js --vods=peacedenis/<uuid> --dry      проверить конкретные записи без D1
//
// Остальные ключи — в src/vklive/run.js; анализ — stream-platforms-analysis.md.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../src/vklive/run.js';

const errorLog = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'vklive.log');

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
