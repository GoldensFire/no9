// Обратный поиск видео по уникальным названиям Топ-500 популярных паков (YouTube InnerTube + VK Видео).
//
//   node scripts/pack-discovery.js --platforms=vkvideo --limit=25
//   node scripts/pack-discovery.js --platforms=youtube --limit=20
//   node scripts/pack-discovery.js --platforms=all --limit=20 --dry

import { runPackDiscovery } from '../src/video/pack-discovery.js';

const a = Object.fromEntries(process.argv.slice(2).map(s => {
	const m = /^--([^=]+)(?:=(.*))?$/.exec(s);
	return m ? [m[1], m[2] ?? true] : [s, true];
}));

const rawPlats = String(a.platforms || 'all').toLowerCase();
const platforms = rawPlats === 'all'
	? ['youtube', 'vkvideo']
	: rawPlats.split(/[\s,]+/).filter(p => p === 'youtube' || p === 'vkvideo');

runPackDiscovery({
	platforms,
	top: a.top !== undefined ? Number(a.top) : 500,
	limit: a.limit !== undefined ? Number(a.limit) : 20,
	force: Boolean(a.force),
	dry: Boolean(a.dry),
}).catch(err => {
	console.error(err);
	process.exit(1);
});
