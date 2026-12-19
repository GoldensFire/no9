// Общий мост Twitch → внешняя площадка: вытаскивает ссылки из socialMedias,
// панелей и описания подтверждённых SIGame-стримеров Twitch через gqlBatch.
//
// Учитывает IntegrityCheckFailed на облачных IP через кэш checkedCache
// ({ full: { login: ts }, partial: { login: ts } }) в twitch_kv: с домашнего ПК
// socialMedias открыты и partial-логины допроверяются автоматически.

import { gqlBatch } from '../twitch/twitch.js';

const BRIDGE_FULL_TTL_MS = 60 * 864e5;
const BRIDGE_PARTIAL_TTL_MS = 30 * 864e5;

const RESERVED_TG_SLUGS = new Set([
	's', 'c', 'iv', 'share', 'joinchat', 'addstickers', 'addtheme', 'addemoji',
	'proxy', 'socks', 'setlanguage', 'bg', 'login', 'contact', 'boost', 'nft',
	'giftcode', 'invoice', 'addlist', 'telegram', 'durov',
]);

/** Разобрать публичную ссылку Telegram-канала (t.me/<slug> или t.me/s/<slug>). */
export function parseTelegramChannelUrl(rawUrl) {
	if (!rawUrl) return null;
	let s = String(rawUrl).trim();
	if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
	let u;
	try {
		u = new URL(s);
	} catch {
		return null;
	}
	const host = u.hostname.toLowerCase().replace(/^www\./, '');
	if (host !== 't.me' && host !== 'telegram.me' && host !== 'telegram.dog') return null;
	const parts = u.pathname.split('/').filter(Boolean);
	if (!parts.length) return null;
	const rawSlug = parts[0].toLowerCase() === 's' ? (parts[1] || '') : parts[0];
	const slug = rawSlug.trim().replace(/^@/, '');
	if (!slug || slug.startsWith('+')) return null;
	const lower = slug.toLowerCase();
	if (RESERVED_TG_SLUGS.has(lower) || lower.endsWith('bot')) return null;
	if (!/^[a-zA-Z][a-zA-Z0-9_]{3,31}$/.test(slug)) return null;
	return { slug, key: lower };
}

function extractFreeUrls(text, hostPattern) {
	if (!text) return [];
	const re = new RegExp(`(?:https?:\\/\\/|${hostPattern})[^\\s<>"')\\]]+`, 'gi');
	const matches = String(text).match(re) || [];
	return matches.map(u => u.replace(/[.,;:!?]+$/, ''));
}

/**
 * Собрать ссылки на внешнюю площадку из профилей Twitch-стримеров.
 *
 * @template T
 * @param {string[]} twitchLogins
 * @param {Set<string>} knownLogins уже привязанные twitch_login
 * @param {{
 *   checkedCache?: { full?: Record<string, number>, partial?: Record<string, number> } | null,
 *   force?: boolean,
 *   hostPattern: string,
 *   parseUrl: (url: string) => (T & { key: string }) | null,
 * }} opts
 */
export async function collectTwitchExternalRefs(twitchLogins, knownLogins, {
	checkedCache = null,
	force = false,
	hostPattern,
	parseUrl,
}) {
	const now = Date.now();
	const fullMap = { ...(checkedCache?.full || {}) };
	const partialMap = { ...(checkedCache?.partial || {}) };

	const unlinked = twitchLogins
		.map(l => String(l || '').toLowerCase())
		.filter(l => l && !knownLogins.has(l));

	const dueAlways = [];
	const partialOnly = [];
	for (const l of unlinked) {
		if (!force && fullMap[l] && now - fullMap[l] < BRIDGE_FULL_TTL_MS) continue;
		if (!force && partialMap[l] && now - partialMap[l] < BRIDGE_PARTIAL_TTL_MS) {
			partialOnly.push(l);
		} else {
			dueAlways.push(l);
		}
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
		return {
			refs: [],
			checked: 0,
			skippedCached: partialOnly.length,
			integrityBlocked: probedIntegrityBlocked,
			checkedCache: { full: fullMap, partial: partialMap },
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

	const res = await gqlBatch(freshLogins.map(queryOf));
	const refs = [];
	const seenRef = new Set();
	let usersWithChannel = 0;
	let nullSocialMedias = 0;

	const pushUrl = (rawUrl, login) => {
		const parsed = parseUrl(rawUrl);
		if (!parsed || !parsed.key) return;
		const k = String(parsed.key).toLowerCase();
		if (seenRef.has(k)) return;
		seenRef.add(k);
		refs.push({ ...parsed, twitchLogin: login });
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
				for (const url of extractFreeUrls(p?.description, hostPattern)) pushUrl(url, login);
			}
			for (const url of extractFreeUrls(u?.description, hostPattern)) pushUrl(url, login);
		}
	};

	consume(res, freshLogins);
	let integrityBlocked = usersWithChannel > 0 && nullSocialMedias >= Math.ceil(usersWithChannel * 0.8);

	const allChecked = [...freshLogins];
	if (!integrityBlocked && !force && partialOnly.length > 0 && freshLogins !== partialOnly) {
		const extraRes = await gqlBatch(partialOnly.map(queryOf));
		consume(extraRes, partialOnly);
		allChecked.push(...partialOnly);
		integrityBlocked = usersWithChannel > 0 && nullSocialMedias >= Math.ceil(usersWithChannel * 0.8);
	}

	for (const l of allChecked) {
		if (integrityBlocked) {
			partialMap[l] = now;
		} else {
			fullMap[l] = now;
			delete partialMap[l];
		}
	}

	return {
		refs,
		checked: allChecked.length,
		skippedCached: integrityBlocked ? partialOnly.length : 0,
		integrityBlocked,
		checkedCache: { full: fullMap, partial: partialMap },
	};
}
