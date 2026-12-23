// Быстрый текстовый прогон мемности по `packages.rounds` (nsfw-moderation.md, шаг М4).
//
//   node --no-warnings scripts/memes-text.js --packs=2654,2906,2993,3188,385 --dry
//   node --no-warnings scripts/memes-text.js --limit=200 --dry
//   node --no-warnings scripts/memes-text.js --minutes=120
//   node --no-warnings scripts/memes-text.js --status
//
// Ключи: --packs=, --limit=, --minutes=, --dry (без записи в D1/VPS),
// --force (пересчитать, переиспользуя кэш вердиктов), --key=main|mod, --status.
//
// Вся логика — в src/moderation/memes-text.js.

import { runMemesText } from '../src/moderation/memes-text.js';

runMemesText().catch(error => {
	console.error(error);
	process.exit(1);
});
