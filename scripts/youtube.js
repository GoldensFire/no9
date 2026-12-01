// Записи «Своей игры» на YouTube:
// найти ролики, посмотреть через Gemini Video API (в облаке) или локально на ПК
// через yt-dlp + ffmpeg + tesseract (--local / --hybrid), сверить темы с библиотекой
// и положить вердикты в D1 (pack_streams).
//
//   node scripts/youtube.js                             ежедневный проход (Gemini)
//   node scripts/youtube.js --local --backfill          локальный прогон на ПК (0 квоты Gemini)
//   node scripts/youtube.js --hybrid --backfill         локальный OCR + Gemini только на 18+
//   node scripts/youtube.js --discover --dry            только показать кандидатов
//   node scripts/youtube.js --videos=wfTsmf8n46k --dry  проверить ролики без D1
//
// Остальные ключи — в src/youtube/run.js; план — youtube-gemini-plan.md.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../src/youtube/run.js';

const errorLog = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'youtube.log');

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
