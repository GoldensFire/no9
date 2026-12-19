// Единый мост Twitch socialMedias → все 5 внешних площадок (YouTube, VK Видео Live,
// VK Видео, Rutube, Telegram) за один проход GQL. Запускается с российского VPS,
// где Twitch отдаёт socialMedias целиком (full, без IntegrityCheckFailed).
//
//   node scripts/twitch-social-bridge.js          инкрементальное обновление (новые + partial)
//   node scripts/twitch-social-bridge.js --force  принудительно перепроверить все логины
//   node scripts/twitch-social-bridge.js --dry    только проверить без записи в БД

import { syncAllTwitchBridges } from '../src/video/twitch-social-bridge.js';

const args = new Set(process.argv.slice(2));
syncAllTwitchBridges({
	force: args.has('--force') || args.has('--sync-channels'),
	dry: args.has('--dry'),
}).catch(error => {
	console.error(error);
	process.exit(1);
});
