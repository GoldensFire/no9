// Еженедельный (и ручной) 5-секундный оффлайн-пересчёт judge() по таблице video_ocr_hints
// против актуального словаря паков sibase.db (0 сети, 0 ffmpeg, 0 OCR, 0 Gemini).
//
//   node scripts/rejudge-hints.js
//   node scripts/rejudge-hints.js --platform=youtube --dry
//   node scripts/rejudge-hints.js --limit=500

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rejudgeOcrHints } from '../src/video/hints.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const a = Object.fromEntries(process.argv.slice(2).map(s => {
	const m = /^--([^=]+)(?:=(.*))?$/.exec(s);
	return m ? [m[1], m[2] ?? true] : [s, true];
}));

rejudgeOcrHints({
	db: a.db ? path.resolve(root, String(a.db)) : (process.env.VPS_DB_PATH || path.resolve(root, 'data', 'sibase.db')),
	platform: a.platform ? String(a.platform) : null,
	limit: a.limit !== undefined ? Number(a.limit) : Infinity,
	dry: Boolean(a.dry),
}).catch(err => {
	console.error(err);
	process.exit(1);
});
