// Автозапись прямых эфиров Twitch со своими паками на локальном ПК (Вариант B).
//
//   node scripts/live-record.js                     обычный запуск (запись в data/recordings)
//   node scripts/live-record.js --dry --once        тестовый проход без записи
//   node scripts/live-record.js --encode            сжатие в 720p30 CRF 28 после записи
//   node scripts/live-record.js --skip-bot          не сохранять игры с ботом Леонардо
//   node scripts/live-record.js --out=D:\Recordings своя папка сохранения
//
// Все ключи и логика — в src/twitch/live-record.js.

import { runLiveRecord } from '../src/twitch/live-record.js';

runLiveRecord().catch(error => {
	console.error(error);
	process.exit(1);
});
