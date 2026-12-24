// Единый медиа-конвейер модерации 18+, оценки мемности и снятия локальных
// медиа-отпечатков (nsfw-moderation.md, шаги М3 и этап 4).
//
//   node --no-warnings scripts/moderation.js --packs=2993,3188,385 --dry
//   node --no-warnings scripts/moderation.js --limit=10 --dry
//   node --no-warnings scripts/moderation.js --minutes=180
//   node --no-warnings scripts/moderation.js --sync-only
//   node --no-warnings scripts/moderation.js --status
//
// Ключи: --packs=, --limit=, --minutes=, --fresh-days=N, --report=<file>,
// --memes-only (приостановить 18+, все мощности на визуал+аудио мемы и отпечатки),
// --order=popular|default (сортировка очереди по популярности),
// --dry (без записи в D1/VPS), --sync-only (выгрузить локальную moderation.db
// в БД сайта без новых запросов), --force (пересчитать пак из кэша вердиктов),
// --no-memes, --no-audio, --stop-on-first, --status.
//
// Вся логика — в src/moderation/run.js.

import { run } from '../src/moderation/run.js';

run().catch(error => {
	console.error(error);
	process.exit(1);
});
