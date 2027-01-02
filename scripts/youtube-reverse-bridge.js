// Обратный кросс-мост YouTube → Twitch / VK Live / VK Видео / Rutube / Telegram / вторые YT-каналы.
//
//   node scripts/youtube-reverse-bridge.js
//   node scripts/youtube-reverse-bridge.js --limit=400 --force
//   node scripts/youtube-reverse-bridge.js --only-if-due=7
//   node scripts/youtube-reverse-bridge.js --dry

import { syncYoutubeReverseBridge } from '../src/video/youtube-reverse-bridge.js';

const a = Object.fromEntries(process.argv.slice(2).map(s => {
	const m = /^--([^=]+)(?:=(.*))?$/.exec(s);
	return m ? [m[1], m[2] ?? true] : [s, true];
}));

syncYoutubeReverseBridge({
	limit: a.limit !== undefined ? Number(a.limit) : 250,
	videosPerChannel: a.videos !== undefined ? Number(a.videos) : 5,
	force: Boolean(a.force),
	dry: Boolean(a.dry),
	onlyIfDueDays: a['only-if-due'] !== undefined ? Number(a['only-if-due']) : 0,
}).catch(err => {
	console.error(err);
	process.exit(1);
});
