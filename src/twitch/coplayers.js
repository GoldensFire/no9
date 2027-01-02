// Граф со-игроков за столом из pack_streams.marks (вместо неработающих @упоминаний):
//
// В pack_streams.marks лежат слова, стабильно державшиеся на экране SIGame — это ники
// всех 3–6 игроков и ведущего. Поскольку frameWords() пропускает слова через skelOf(),
// латинские ники хранятся в скелете (a→а, b→в, c→с, ...), но уникальные латинские буквы
// [dfgijlqsvwz] в них остаются, а чисто кириллических [бджйлфцчшщъыьэюя] нет.
//
// Обратным отображением скелета восстанавливаем кандидатов в Twitch-логины,
// проверяем пачками по 30 через бесплатный Twitch GQL (user.videos), и если у игрока
// есть VOD в том же временном окне (±4 ч от played_at исходной игры), то он
// ГАРАНТИРОВАННО сидел за тем же столом SIGame — даже под Just Chatting или чужой игрой!
// Его логин кладётся в twitch_seen_channels, точное окно [played_at - 10м, end + 10м] —
// в twitch_seen_windows, а сам VOD — в tg_queue_twitch для немедленного сканирования.

import { askRows } from '../../scripts/deploy/d1.js';
import { enqueueTelegramVideos, getKvJson, setKvJson } from '../video/store.js';
import { commonWords } from './marks.js';
import { ensureSchema, knownVods, upsertSeenChannels } from './store.js';
import { gqlBatch } from './twitch.js';

const HORIZON_DAYS = 61;
const OVERLAP_MARGIN_MS = 4 * 3600e3;
const WINDOW_PAD_MS = 10 * 60e3;
const CHECKED_TTL_MS = 14 * 864e5;

const CYRILLIC_ONLY_RE = /[бджйлфцчшщъыьэюя]/;
const LATIN_ONLY_RE = /[dfgijlqsvwz]/;

// Обратное отображение SKELETON из src/twitch/text.js для восстановления латинского логина Twitch
const REV_SKELETON = {
	а: 'a', в: 'b', с: 'c', е: 'e', н: 'h', к: 'k', м: 'm', о: 'o',
	р: 'p', т: 't', х: 'x', у: 'y', и: 'u', п: 'n', г: 'r', з: '3',
};

const EN_STOP_WORDS = new Set([
	'live', 'play', 'game', 'games', 'stream', 'streams', 'video', 'videos', 'music', 'anime',
	'film', 'films', 'movie', 'movies', 'quiz', 'round', 'score', 'final', 'start', 'pause',
	'bonus', 'super', 'audio', 'image', 'voice', 'table', 'player', 'players', 'ready', 'lobby',
	'online', 'twitch', 'discord', 'youtube', 'steam', 'google', 'tiktok', 'shorts', 'boosty',
	'donat', 'donate', 'follow', 'winner', 'select', 'submit', 'cancel', 'change', 'screen',
	'window', 'volume', 'button', 'answer', 'themes', 'points', 'second', 'minute', 'normal',
	'simple', 'random', 'public', 'friend', 'friends', 'server', 'client', 'status', 'search',
	'filter', 'update', 'delete', 'create', 'remove', 'export', 'import', 'config', 'manual',
	'system', 'medium', 'strong', 'double', 'triple', 'secret', 'special', 'classic', 'default',
	'general', 'popular', 'history', 'profile', 'account', 'channel', 'episode', 'season',
	'series', 'sound', 'sounds', 'tracks', 'singer', 'artist', 'albums', 'lyrics', 'heroes',
	'villains', 'worlds', 'legends', 'modern', 'future', 'retro', 'school', 'family', 'animal',
	'nature', 'travel', 'cities', 'planet', 'health', 'sports', 'comedy', 'horror', 'action',
	'drama', 'fantasy', 'magic', 'space', 'cyber', 'pixel', 'world', 'quest', 'fight', 'battle',
	'arena', 'guild', 'party', 'squad', 'level', 'grade', 'class', 'style', 'color', 'light',
	'night', 'black', 'white', 'green', 'house', 'place', 'thing', 'stuff', 'about', 'after',
	'first', 'other', 'their', 'there', 'these', 'those', 'which', 'while', 'where', 'would',
	'could', 'should', 'think', 'right', 'still', 'never', 'under', 'every', 'great', 'small',
	'large', 'short', 'wrong', 'again', 'below', 'above', 'watch', 'check', 'click', 'press',
	'enter', 'close', 'leave', 'share', 'media', 'files', 'links', 'rules', 'notes', 'ideas',
	'facts', 'truth', 'false', 'mixed', 'extra', 'total', 'count', 'limit', 'speed', 'delay',
	'timer', 'clock', 'today', 'hello', 'sorry', 'thank', 'thanks', 'please', 'welcome', 'loading',
	'waiting', 'playing', 'winning', 'nothing', 'someone', 'sigame', 'siquester', 'firepacks',
]);

const str = v => `'${String(v).replace(/'/g, "''")}'`;
const num = v => String(Math.round(Number(v)));

/** Восстановить вероятный латинский логин Twitch из скелетного токена pack_streams.marks. */
export function decodeMarkLogin(skelToken) {
	const w = String(skelToken || '').trim().toLowerCase();
	if (w.length < 4 || w.length > 25) return null;
	if (CYRILLIC_ONLY_RE.test(w)) return null;
	if (!LATIN_ONLY_RE.test(w)) return null;
	const latin = w.replace(/[авсенкмортхуипгз]/g, ch => REV_SKELETON[ch] || ch);
	if (!/^[a-z][a-z0-9_]{3,24}$/.test(latin)) return null;
	if (EN_STOP_WORDS.has(latin)) return null;
	return latin;
}

/**
 * Построить граф со-игроков по свежим Twitch-строкам pack_streams.marks,
 * проверить кандидатов через Twitch GQL и сохранить подтверждённые POV-окна.
 *
 * @param {{ days?: number, limit?: number, force?: boolean, dry?: boolean }} [opts]
 */
export async function discoverCoplayers({
	days = HORIZON_DAYS,
	limit = 900,
	force = false,
	dry = false,
} = {}) {
	const now = Date.now();
	const since = now - Math.max(1, Number(days) || HORIZON_DAYS) * 864e5;
	if (!dry) await ensureSchema();

	const rows = await askRows(`SELECT vod_id, channel, played_at, t_from, t_to, marks
		FROM pack_streams
		WHERE vod_id NOT LIKE '%:%'
			AND marks IS NOT NULL AND marks <> ''
			AND played_at >= ${num(since)}`);

	if (!rows.length) {
		console.log('Граф со-игроков: нет свежих Twitch-записей с marks');
		return { candidates: 0, checked: 0, matchedChannels: 0, matchedVods: 0, windowsAdded: 0 };
	}

	const common = commonWords(rows);
	const checkedCacheRaw = await getKvJson('coplayers_checked', {});
	const checkedCache = checkedCacheRaw && typeof checkedCacheRaw === 'object' ? { ...checkedCacheRaw } : {};

	// login → { channels: Set<string>, games: Array<{ start: number, end: number, channel: string }> }
	const byLogin = new Map();
	for (const r of rows) {
		const srcCh = String(r.channel || '').toLowerCase();
		const playedAt = Number(r.played_at || 0);
		if (!playedAt) continue;
		const durMs = Math.max(600e3, Math.min(6 * 3600e3, (Number(r.t_to || 0) - Number(r.t_from || 0)) * 1000));
		const endAt = playedAt + durMs;

		for (const tok of String(r.marks || '').split(' ')) {
			if (!tok || common.has(tok)) continue;
			const login = decodeMarkLogin(tok);
			if (!login || login === srcCh) continue;
			let entry = byLogin.get(login);
			if (!entry) byLogin.set(login, entry = { channels: new Set(), games: [] });
			entry.channels.add(srcCh);
			entry.games.push({ start: playedAt, end: endAt, channel: srcCh });
		}
	}

	// Редкие кандидаты: встретились у 1–3 исходных каналов и не проверялись в последние 14 дней
	const due = [...byLogin.entries()]
		.filter(([, e]) => e.channels.size >= 1 && e.channels.size <= 3)
		.filter(([login]) => force || !checkedCache[login] || now - Number(checkedCache[login]) >= CHECKED_TTL_MS)
		.sort((a, b) => {
			const aMax = Math.max(...a[1].games.map(g => g.start));
			const bMax = Math.max(...b[1].games.map(g => g.start));
			return bMax - aMax;
		})
		.slice(0, Math.max(1, Number(limit) || 900));

	if (!due.length) {
		console.log(`Граф со-игроков: кандидатов к проверке нет (всего уникальных токенов ${byLogin.size})`);
		return { candidates: byLogin.size, checked: 0, matchedChannels: 0, matchedVods: 0, windowsAdded: 0 };
	}

	console.log(`Граф со-игроков: проверяю ${due.length} редких ников из ${rows.length} игр через Twitch GQL (${dry ? 'dry-run' : 'D1'})…`);

	const res = await gqlBatch(due.map(([login]) => ({
		query: `query($l:String!){
			user(login:$l){
				login
				videos(first:5, type:ARCHIVE, sort:TIME){
					edges{ node{ id createdAt lengthSeconds } }
				}
			}
		}`,
		variables: { l: login },
	})), { chunkSize: 30 });

	const known = await knownVods();
	const matchedChannels = new Set();
	const matchedVods = []; // { id, sigameHint, slug, postedAt, source }
	const windowsToSave = []; // { channel, streamId, firstSeen, lastSeen }

	for (let i = 0; i < due.length; i++) {
		const [login, info] = due[i];
		checkedCache[login] = now;
		const u = res[i]?.user;
		if (!u?.login) continue;
		const realLogin = String(u.login).toLowerCase();
		const vods = (u.videos?.edges || []).map(e => e?.node).filter(Boolean);
		if (!vods.length) continue;

		for (const vod of vods) {
			const vodId = String(vod.id || '').trim();
			const vodStart = Date.parse(vod.createdAt) || 0;
			const vodLenMs = Math.max(0, Number(vod.lengthSeconds || 0)) * 1000;
			if (!vodId || !vodStart || vodLenMs < 600e3) continue;
			const vodEnd = vodStart + vodLenMs;

			// Ищем исходную игру, идущую в тот же день (±4 ч) и реально пересекающуюся с VOD со-игрока
			const hitGame = info.games.find(g =>
				vodStart <= g.end + OVERLAP_MARGIN_MS
				&& vodEnd >= g.start - OVERLAP_MARGIN_MS
				&& Math.min(vodEnd, g.end) + 30 * 60e3 >= Math.max(vodStart, g.start),
			);
			if (!hitGame) continue;

			matchedChannels.add(realLogin);
			const firstSeen = Math.max(vodStart, hitGame.start - WINDOW_PAD_MS);
			const lastSeen = Math.min(vodEnd, hitGame.end + WINDOW_PAD_MS);
			if (lastSeen > firstSeen) {
				windowsToSave.push({
					channel: realLogin,
					streamId: `coplayer:${vodId}`,
					firstSeen,
					lastSeen,
				});
			}
			if (!known.has(vodId)) {
				matchedVods.push({
					id: vodId,
					sigameHint: true,
					slug: `coplayer:${hitGame.channel}`,
					postedAt: vodStart,
					source: `coplayer:${hitGame.channel}`,
				});
			}
		}
	}

	let enqueued = 0;
	if (!dry) {
		if (matchedChannels.size) {
			await upsertSeenChannels([...matchedChannels]);
		}
		for (let i = 0; i < windowsToSave.length; i += 40) {
			const vals = windowsToSave.slice(i, i + 40).map(w =>
				`(${str(w.channel)}, ${str(w.streamId)}, ${num(w.firstSeen)}, ${num(w.lastSeen)})`,
			).join(', ');
			await askRows(`INSERT INTO twitch_seen_windows (channel, stream_id, first_seen, last_seen)
				VALUES ${vals}
				ON CONFLICT (channel, stream_id) DO UPDATE SET
					first_seen = MIN(twitch_seen_windows.first_seen, excluded.first_seen),
					last_seen = MAX(twitch_seen_windows.last_seen, excluded.last_seen)`);
		}
		if (matchedVods.length) {
			enqueued = await enqueueTelegramVideos('twitch', matchedVods, new Set(known.keys()));
		}
		// Подчищаем кэш старше 60 дней, чтобы не разрастался бесконечно
		for (const [k, ts] of Object.entries(checkedCache)) {
			if (now - Number(ts) > 60 * 864e5) delete checkedCache[k];
		}
		await setKvJson('coplayers_checked', checkedCache);
	}

	console.log(
		`Итог графа со-игроков: проверено ${due.length} ников → совпало ${matchedChannels.size} каналов,`
		+ ` ${windowsToSave.length} точных окон, в очередь Twitch VOD +${dry ? matchedVods.length : enqueued}${dry ? ' [dry-run]' : ''}`,
	);
	return {
		candidates: byLogin.size,
		checked: due.length,
		matchedChannels: matchedChannels.size,
		matchedVods: dry ? matchedVods.length : enqueued,
		windowsAdded: windowsToSave.length,
	};
}
