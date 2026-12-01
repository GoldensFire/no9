// Мост ссылок Telegram (https://t.me/s/<slug>):
// собирает Telegram-каналы подтверждённых SIGame-стримеров Twitch, читает их
// публичные веб-превью (без MTProto и ключей) и подкидывает найденные ссылки
// на YouTube (включая unlisted!), VK Видео, VK Видео Live и Rutube в очереди
// соответствующих сканеров.
//
//   node scripts/telegram-bridge.js                          обход каналов и запись очередей в D1
//   node scripts/telegram-bridge.js --channels=slug1 --dry   проверка одного канала без D1
//   node scripts/telegram-bridge.js --sync-channels          принудительно обновить список TG-каналов из Twitch

import { run } from '../src/video/telegram-bridge.js';

run().catch(error => {
	console.error(error);
	process.exit(1);
});
