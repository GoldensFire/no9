// Единый мост Twitch socialMedias → все 5 внешних площадок за один проход GQL:
//   YouTube, VK Видео Live, VK Видео, Rutube и Telegram.
//
// Зачем единый скрипт на VPS (вместо раздельных запусков с Azure IP в GitHub Actions):
//   - с облачных IP GitHub Actions Twitch закрывает поле socialMedias ошибкой
//     IntegrityCheckFailed (в кэше накапливаются 0 full / 399 partial);
//   - с российского VPS socialMedias отдаются целиком (full);
//   - вместо 5 отдельных пачек GQL по ~500 логинов делаем ОДИН запрос на логин
//     и сразу раскладываем найденные ссылки по всем 5 площадкам.

import { parseRutubeChannelUrl, resolveRutubeChannel } from '../rutube/api.js';
import { gqlBatch } from '../twitch/twitch.js';
import { channelRecords as vkliveChannelRecords, parseVkliveBlogUrl } from '../vklive/api.js';
import { parseVkChannelUrl, resolveVkChannel } from '../vkvideo/api.js';
import { parseYoutubeChannelRef, resolveChannels as resolveYoutubeChannels } from '../youtube/api.js';
import { ensureYoutubeSchema, knownYoutubeChannels, upsertYoutubeChannels } from '../youtube/store.js';
import { parseTelegramChannelUrl } from './bridge.js';
import {
	confirmedTwitchLogins, ensureExtSchema, getKvJson, knownExtChannels,
	setKvJson, setKvTime, upsertExtChannels,
} from './store.js';

const BRIDGE_FULL_TTL_MS = 60 * 864e5;
const BRIDGE_PARTIAL_TTL_MS = 30 * 864e5;
const sleep = ms => new Promise(res => setTimeout(res, ms));

const COMBINED_URL_RE = /(?:https?:\/\/|(?:(?:www\.|m\.)?youtube\.com|(?:live\.(?:vkvideo|vkplay)\.ru|vkplay\.live)|(?:www\.|m\.)?vk\.(?:com|ru)|(?:www\.)?vkvideo\.ru|(?:www\.)?rutube\.ru\/channel|(?:www\.)?(?:t|telegram)\.(?:me|dog))\/)[^\s<>"')\]]+/gi;

function extractAllFreeUrls(text) {
	if (!text) return [];
	const matches = String(text).match(COMBINED_URL_RE) || [];
	return matches.map(u => u.replace(/[.,;:!?]+$/, ''));
}

const PLATFORMS = [
	{ name: 'youtube', cacheKey: 'yt_bridge_checked', timeKey: 'yt_bridge_at' },
	{ name: 'vklive', cacheKey: 'vklive_bridge_checked', timeKey: 'vklive_bridge_at' },
	{ name: 'vkvideo', cacheKey: 'vkvideo_bridge_checked', timeKey: 'vkvideo_bridge_at' },
	{ name: 'rutube', cacheKey: 'rutube_bridge_checked', timeKey: 'rutube_bridge_at' },
	{ name: 'telegram', cacheKey: 'tg_bridge_checked', timeKey: 'tg_bridge_at' },
];

/**
 * Прогнать единый мост Twitch socialMedias для всех 5 площадок за один проход GQL.
 *
 * @param {{ force?: boolean, dry?: boolean }} [opts]
 */
export async function syncAllTwitchBridges({ force = false, dry = false } = {}) {
	const now = Date.now();
	if (!dry) {
		await ensureExtSchema();
		await ensureYoutubeSchema();
	}

	const logins = (await confirmedTwitchLogins())
		.map(l => String(l || '').toLowerCase())
		.filter(Boolean);

	const [ytCh, vklCh, vkCh, rtCh, tgCh] = await Promise.all([
		knownYoutubeChannels(),
		knownExtChannels('vklive'),
		knownExtChannels('vkvideo'),
		knownExtChannels('rutube'),
		knownExtChannels('telegram'),
	]);

	const caches = {};
	for (const p of PLATFORMS) {
		const c = await getKvJson(p.cacheKey, { full: {}, partial: {} });
		caches[p.name] = { full: { ...(c?.full || {}) }, partial: { ...(c?.partial || {}) } };
	}

	const knownByPlat = {
		youtube: {
			ids: new Set(ytCh.map(c => String(c.channel_id || '')).filter(Boolean)),
			logins: new Set(ytCh.map(c => String(c.twitch_login || '').toLowerCase()).filter(Boolean)),
		},
		vklive: {
			ids: new Set(vklCh.map(c => String(c.channel_id || '').toLowerCase()).filter(Boolean)),
			logins: new Set(vklCh.map(c => String(c.twitch_login || '').toLowerCase()).filter(Boolean)),
		},
		vkvideo: {
			ids: new Set(vkCh.map(c => String(c.channel_id || '')).filter(Boolean)),
			logins: new Set(vkCh.map(c => String(c.twitch_login || '').toLowerCase()).filter(Boolean)),
		},
		rutube: {
			ids: new Set(rtCh.map(c => String(c.channel_id || '')).filter(Boolean)),
			logins: new Set(rtCh.map(c => String(c.twitch_login || '').toLowerCase()).filter(Boolean)),
		},
		telegram: {
			ids: new Set(tgCh.map(c => String(c.channel_id || '').toLowerCase()).filter(Boolean)),
			logins: new Set(tgCh.map(c => String(c.twitch_login || '').toLowerCase()).filter(Boolean)),
		},
	};

	// Логин нужно проверить, если хотя бы на одной площадке он ещё не привязан и не имеет свежего full-кэша.
	const dueAlways = [];
	const partialOnly = [];
	for (const l of logins) {
		let needsDue = false;
		let needsPartialUpgrade = false;
		for (const p of PLATFORMS) {
			if (knownByPlat[p.name].logins.has(l)) continue;
			const c = caches[p.name];
			if (!force && c.full[l] && now - c.full[l] < BRIDGE_FULL_TTL_MS) continue;
			if (!force && c.partial[l] && now - c.partial[l] < BRIDGE_PARTIAL_TTL_MS) {
				needsPartialUpgrade = true;
			} else {
				needsDue = true;
			}
		}
		if (needsDue) dueAlways.push(l);
		else if (needsPartialUpgrade) partialOnly.push(l);
	}

	let freshLogins = dueAlways;
	let probedIntegrityBlocked = false;
	if (!force && partialOnly.length > 0 && dueAlways.length === 0) {
		const probe = await gqlBatch([{
			query: 'query($l:String!){ user(login:$l){ login channel{ socialMedias{ name url } } } }',
			variables: { l: partialOnly[0] },
		}]);
		if (probe[0]?.user?.channel && probe[0].user.channel.socialMedias !== null) {
			freshLogins = partialOnly;
		} else {
			probedIntegrityBlocked = true;
		}
	}

	if (!freshLogins.length) {
		if (!dry) {
			await setKvTime('unified_bridge_at', now);
			for (const p of PLATFORMS) await setKvTime(p.timeKey, now);
		}
		console.log(`Единый мост Twitch socialMedias: проверять нечего (в кэше partial=${partialOnly.length}${probedIntegrityBlocked ? ', socialMedias закрыты Integrity' : ''})`);
		return {
			checked: 0,
			skippedCached: partialOnly.length,
			integrityBlocked: probedIntegrityBlocked,
			added: { youtube: 0, vklive: 0, vkvideo: 0, rutube: 0, telegram: 0 },
		};
	}

	const queryOf = l => ({
		query: `query($l:String!){
			user(login:$l){
				login
				description
				panels{ __typename ... on DefaultPanel { linkURL description } }
				channel{ socialMedias{ name url } }
			}
		}`,
		variables: { l },
	});

	const refs = {
		youtube: new Map(),
		vklive: new Map(),
		vkvideo: new Map(),
		rutube: new Map(),
		telegram: new Map(),
	};
	let usersWithChannel = 0;
	let nullSocialMedias = 0;

	const pushUrl = (rawUrl, login) => {
		if (!rawUrl) return;

		const yt = parseYoutubeChannelRef(rawUrl);
		if (yt) {
			if (yt.kind !== 'id' || !knownByPlat.youtube.ids.has(yt.value)) {
				const k = `${yt.kind}:${yt.value.toLowerCase()}`;
				if (!refs.youtube.has(k)) refs.youtube.set(k, { ...yt, twitchLogin: login });
			}
			return;
		}

		const vkl = parseVkliveBlogUrl(rawUrl);
		if (vkl) {
			if (!knownByPlat.vklive.ids.has(vkl.key) && !refs.vklive.has(vkl.key)) {
				refs.vklive.set(vkl.key, { ...vkl, twitchLogin: login });
			}
			return;
		}

		const vk = parseVkChannelUrl(rawUrl);
		if (vk) {
			if ((vk.kind !== 'owner_id' || !knownByPlat.vkvideo.ids.has(String(vk.ownerId))) && !refs.vkvideo.has(vk.key)) {
				refs.vkvideo.set(vk.key, { ...vk, twitchLogin: login });
			}
			return;
		}

		const rt = parseRutubeChannelUrl(rawUrl);
		if (rt) {
			if (!knownByPlat.rutube.ids.has(rt.channelId) && !refs.rutube.has(rt.key)) {
				refs.rutube.set(rt.key, { ...rt, twitchLogin: login });
			}
			return;
		}

		const tg = parseTelegramChannelUrl(rawUrl);
		if (tg) {
			if (!knownByPlat.telegram.ids.has(tg.key) && !refs.telegram.has(tg.key)) {
				refs.telegram.set(tg.key, { ...tg, twitchLogin: login });
			}
		}
	};

	const consume = (rows, loginsList) => {
		for (let i = 0; i < rows.length; i++) {
			const u = rows[i]?.user;
			const login = (u?.login || loginsList[i] || '').toLowerCase();
			if (!login) continue;
			if (u?.channel) {
				usersWithChannel++;
				if (u.channel.socialMedias === null) nullSocialMedias++;
			}
			for (const s of u?.channel?.socialMedias || []) pushUrl(s?.url, login);
			for (const p of u?.panels || []) {
				if (p?.linkURL) pushUrl(p.linkURL, login);
				for (const url of extractAllFreeUrls(p?.description)) pushUrl(url, login);
			}
			for (const url of extractAllFreeUrls(u?.description)) pushUrl(url, login);
		}
	};

	const firstRes = await gqlBatch(freshLogins.map(queryOf));
	consume(firstRes, freshLogins);
	let integrityBlocked = usersWithChannel > 0 && nullSocialMedias >= Math.ceil(usersWithChannel * 0.8);

	const allChecked = [...freshLogins];
	if (!integrityBlocked && !force && partialOnly.length > 0 && freshLogins !== partialOnly) {
		const extraRes = await gqlBatch(partialOnly.map(queryOf));
		consume(extraRes, partialOnly);
		allChecked.push(...partialOnly);
		integrityBlocked = usersWithChannel > 0 && nullSocialMedias >= Math.ceil(usersWithChannel * 0.8);
	}

	const added = { youtube: 0, vklive: 0, vkvideo: 0, rutube: 0, telegram: 0 };

	// 1. YouTube
	if (refs.youtube.size) {
		const resolved = await resolveYoutubeChannels([...refs.youtube.values()]);
		const fresh = resolved.filter(c => c?.channelId && !knownByPlat.youtube.ids.has(c.channelId));
		if (fresh.length) {
			if (!dry) await upsertYoutubeChannels(fresh.map(c => ({ ...c, source: 'twitch', sigameDelta: 0 })));
			added.youtube = fresh.length;
		}
	}

	// 2. VK Видео Live
	if (refs.vklive.size) {
		const toAdd = [];
		const seenLower = new Set(knownByPlat.vklive.ids);
		for (const ref of refs.vklive.values()) {
			const lower = ref.blogUrl.toLowerCase();
			if (seenLower.has(lower)) continue;
			seenLower.add(lower);
			try {
				const recs = await vkliveChannelRecords(ref.blogUrl, { maxPages: 1 });
				toAdd.push({
					channelId: ref.blogUrl,
					title: recs[0]?.channelTitle || ref.blogUrl,
					twitchLogin: ref.twitchLogin,
					source: 'twitch',
					sigameDelta: 0,
				});
			} catch {
				// игнорируем 404/битые ссылки
			}
			await sleep(120);
		}
		if (toAdd.length) {
			if (!dry) await upsertExtChannels('vklive', toAdd);
			added.vklive = toAdd.length;
		}
	}

	// 3. VK Видео
	if (refs.vkvideo.size) {
		const toAdd = [];
		const seenIds = new Set(knownByPlat.vkvideo.ids);
		for (const ref of refs.vkvideo.values()) {
			if (ref.kind === 'owner_id' && seenIds.has(String(ref.ownerId))) continue;
			try {
				const resolved = await resolveVkChannel(ref);
				if (!resolved || seenIds.has(resolved.channelId)) continue;
				seenIds.add(resolved.channelId);
				toAdd.push({
					channelId: resolved.channelId,
					title: resolved.title,
					twitchLogin: ref.twitchLogin,
					source: 'twitch',
					sigameDelta: 0,
				});
			} catch {
				// игнорируем
			}
			await sleep(100);
		}
		if (toAdd.length) {
			if (!dry) await upsertExtChannels('vkvideo', toAdd);
			added.vkvideo = toAdd.length;
		}
	}

	// 4. Rutube
	if (refs.rutube.size) {
		const toAdd = [];
		const seenIds = new Set(knownByPlat.rutube.ids);
		for (const ref of refs.rutube.values()) {
			if (seenIds.has(ref.channelId)) continue;
			try {
				const resolved = await resolveRutubeChannel(ref);
				if (!resolved || seenIds.has(resolved.channelId)) continue;
				seenIds.add(resolved.channelId);
				toAdd.push({
					channelId: resolved.channelId,
					title: resolved.title,
					twitchLogin: ref.twitchLogin,
					source: 'twitch',
					sigameDelta: 0,
				});
			} catch {
				// игнорируем
			}
			await sleep(120);
		}
		if (toAdd.length) {
			if (!dry) await upsertExtChannels('rutube', toAdd);
			added.rutube = toAdd.length;
		}
	}

	// 5. Telegram
	if (refs.telegram.size) {
		const toAdd = [];
		const seenLower = new Set(knownByPlat.telegram.ids);
		for (const ref of refs.telegram.values()) {
			const lower = ref.slug.toLowerCase();
			if (seenLower.has(lower)) continue;
			seenLower.add(lower);
			toAdd.push({
				channelId: ref.slug,
				title: ref.slug,
				twitchLogin: ref.twitchLogin,
				source: 'twitch',
				sigameDelta: 0,
			});
		}
		if (toAdd.length) {
			if (!dry) await upsertExtChannels('telegram', toAdd);
			added.telegram = toAdd.length;
		}
	}

	// Обновляем кэши и метки времени сразу для всех 5 площадок
	for (const p of PLATFORMS) {
		const c = caches[p.name];
		for (const l of allChecked) {
			if (integrityBlocked) {
				c.partial[l] = now;
			} else {
				c.full[l] = now;
				delete c.partial[l];
			}
		}
		if (!dry) {
			await setKvJson(p.cacheKey, c);
			await setKvTime(p.timeKey, now);
		}
	}
	if (!dry) {
		await setKvTime('unified_bridge_at', now);
	}

	const modeNote = integrityBlocked ? 'partial (IntegrityCheckFailed)' : 'full';
	console.log(
		`Единый мост Twitch socialMedias (${modeNote}): проверено ${allChecked.length} логинов;`
		+ ` новые каналы: YT=+${added.youtube}, VKLive=+${added.vklive}, VK=+${added.vkvideo}, Rutube=+${added.rutube}, TG=+${added.telegram}`,
	);

	return {
		checked: allChecked.length,
		skippedCached: integrityBlocked ? partialOnly.length : 0,
		integrityBlocked,
		added,
	};
}
