// Граф со-игроков за столом Twitch из pack_streams.marks:
// еженедельный GQL-резолв редких ников с экрана SIGame → добор POV-записей в чужих категориях.
//
//   node scripts/twitch-coplayers.js
//   node scripts/twitch-coplayers.js --limit=1000 --force
//   node scripts/twitch-coplayers.js --dry

import { discoverCoplayers } from '../src/twitch/coplayers.js';

const a = Object.fromEntries(process.argv.slice(2).map(s => {
	const m = /^--([^=]+)(?:=(.*))?$/.exec(s);
	return m ? [m[1], m[2] ?? true] : [s, true];
}));

discoverCoplayers({
	days: a.days !== undefined ? Number(a.days) : 61,
	limit: a.limit !== undefined ? Number(a.limit) : 900,
	force: Boolean(a.force),
	dry: Boolean(a.dry),
}).catch(err => {
	console.error(err);
	process.exit(1);
});
