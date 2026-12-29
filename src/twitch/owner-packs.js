// Определение «своих» паков хозяина сайта для живого радара и live-автозаписи (Вариант B).
//
// Как находит паки хозяина:
//   1. На VPS (где в самой SQLite есть таблицы users / user_vk / user_steam / author_badges)
//      читает привязанные аккаунты хозяина (по ADMIN_DISCORD / ADMIN_VK / ADMIN_STEAM)
//      напрямую из локальной базы — без файла .wrangler/plagiarism-immunity.json.
//   2. На домашнем ПК (где в data/sibase.db нет таблицы users) берёт сохранённую
//      копию .wrangler/plagiarism-immunity.json (или подтягивает свежую при pullRemote=true).
//
// Также поддерживает --packs=..., --author=... и исключения --exclude-packs=...
// Возвращает primaryTopic каждого пака (для правил аниме / музыка).
// Только для Node (тянет node:sqlite).

import { DatabaseSync } from 'node:sqlite';
import { buildAuthorKey, packKey } from '../keys.js';
import { pullPlagiarismImmunity, readPlagiarismImmunity } from '../../scripts/deploy/immunity.js';

const splitEnvList = value => String(value ?? '')
	.split(',')
	.map(part => part.trim().toLowerCase())
	.filter(Boolean);

/**
 * Попытаться прочитать привязанные аккаунты хозяина прямо из локальной SQLite
 * (работает на VPS, где firepacks.db содержит таблицы users/user_vk/user_steam/author_badges).
 */
function readLocalAdminIdentity(db) {
	const hasUsers = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
	if (!hasUsers) return null;

	const discord = splitEnvList(process.env.ADMIN_DISCORD || 'goldensfire');
	const vk = splitEnvList(process.env.ADMIN_VK);
	const steam = splitEnvList(process.env.ADMIN_STEAM);
	if (!discord.length && !vk.length && !steam.length) return null;

	const conds = [];
	const params = [];
	if (discord.length) {
		const ph = discord.map(() => '?').join(', ');
		conds.push(`(discord_id IS NOT NULL AND (LOWER(discord_id) IN (${ph}) OR LOWER(username) IN (${ph})))`);
		params.push(...discord, ...discord);
	}
	if (vk.length) {
		const ph = vk.map(() => '?').join(', ');
		conds.push(`(vk_id IS NOT NULL AND LOWER(vk_id) IN (${ph}))`);
		params.push(...vk);
	}
	if (steam.length) {
		const ph = steam.map(() => '?').join(', ');
		conds.push(`(steam_id IS NOT NULL AND LOWER(steam_id) IN (${ph}))`);
		params.push(...steam);
	}

	const vkIds = new Set(vk);
	const steamIds = new Set(steam);
	const authorKeys = new Set();

	const admins = db.prepare(`SELECT id, vk_id, steam_id FROM users WHERE ${conds.join(' OR ')}`).all(...params);
	const adminIds = [];
	for (const row of admins) {
		if (row.id) adminIds.push(Number(row.id));
		if (row.vk_id) vkIds.add(String(row.vk_id).trim());
		if (row.steam_id) steamIds.add(String(row.steam_id).trim());
	}

	if (adminIds.length) {
		const ph = adminIds.map(() => '?').join(', ');
		try {
			for (const row of db.prepare(`SELECT DISTINCT vk_id FROM user_vk WHERE user_id IN (${ph})`).all(...adminIds)) {
				if (row.vk_id) vkIds.add(String(row.vk_id).trim());
			}
		} catch {}
		try {
			for (const row of db.prepare(`SELECT DISTINCT steam_id FROM user_steam WHERE user_id IN (${ph})`).all(...adminIds)) {
				if (row.steam_id) steamIds.add(String(row.steam_id).trim());
			}
		} catch {}
		try {
			for (const row of db.prepare(`SELECT DISTINCT author_key FROM author_badges WHERE user_id IN (${ph})`).all(...adminIds)) {
				if (row.author_key) authorKeys.add(String(row.author_key).trim());
			}
		} catch {}
	}

	for (const d of discord) {
		const key = buildAuthorKey(d);
		if (key) authorKeys.add(key);
	}

	if (!vkIds.size && !steamIds.size && !authorKeys.size) return null;
	return {
		vkIds: [...vkIds],
		steamIds: [...steamIds],
		authorKeys: [...authorKeys],
	};
}

/**
 * Собрать ключи (packKey) и метаданные целевых паков из локальной SQLite-базы.
 *
 * @param {string} dbPath путь к базе паков (firepacks.db / sibase.db)
 * @param {{ pullRemote?: boolean, packs?: string[]|null, authors?: string[]|null, excludePacks?: string[]|null }} [opts]
 * @returns {Promise<{ keys: Set<string>, packs: Array<{ key: string, id: number, name: string, primaryTopic: string }>, byKey: Map<string, any>, excluded: Array<{ key: string, id: number, name: string }>, source: string }>}
 */
export async function resolveTargetPacks(dbPath, {
	pullRemote = false,
	packs = null,
	authors = null,
	excludePacks = null,
} = {}) {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const ids = new Set();
		let source = 'owner';

		if (Array.isArray(packs) && packs.length > 0) {
			source = `manual(${packs.join(',')})`;
			const wanted = new Set(packs.map(s => String(s).trim()).filter(Boolean));
			const rows = db.prepare("SELECT id, copy_of FROM packages WHERE status = 'ok'").all();
			for (const row of rows) {
				if (wanted.has(String(row.id)) || wanted.has(packKey(row))) {
					ids.add(row.id);
				}
			}
		} else if (Array.isArray(authors) && authors.length > 0) {
			source = `author(${authors.join(',')})`;
			const keys = authors.map(a => buildAuthorKey(a)).filter(Boolean);
			if (keys.length > 0) {
				const places = keys.map(() => '?').join(', ');
				for (const row of db.prepare(`
					SELECT DISTINCT package_id AS id FROM pack_authors
					WHERE author_key IN (${places})
						OR canon_key IN (SELECT canon_key FROM pack_authors WHERE author_key IN (${places}))
				`).all(...keys, ...keys)) {
					ids.add(row.id);
				}
			}
		} else {
			let identity = readLocalAdminIdentity(db);
			if (identity) {
				source = 'owner(db)';
			} else {
				identity = pullRemote ? await pullPlagiarismImmunity() : readPlagiarismImmunity();
				source = pullRemote ? 'owner(remote)' : 'owner(file)';
			}
			const vkIds = identity.vkIds ?? [];
			const steamIds = identity.steamIds ?? [];
			const authorKeys = identity.authorKeys ?? [];

			if (vkIds.length > 0) {
				const places = vkIds.map(() => '?').join(', ');
				const vkUrls = vkIds.map(id => `https://vk.com/id${id}`);
				for (const row of db.prepare(`SELECT DISTINCT package_id AS id FROM pack_authors WHERE canon_account IN (${places})`).all(...vkIds)) {
					ids.add(row.id);
				}
				for (const row of db.prepare(`SELECT id FROM packages WHERE status = 'ok' AND TRIM(vk_author_url) IN (${places})`).all(...vkUrls)) {
					ids.add(row.id);
				}
			}

			if (steamIds.length > 0) {
				const places = steamIds.map(() => '?').join(', ');
				for (const row of db.prepare(`SELECT DISTINCT package_id AS id FROM pack_authors WHERE canon_steam IN (${places})`).all(...steamIds)) {
					ids.add(row.id);
				}
				try {
					for (const row of db.prepare(`
						SELECT DISTINCT target_package_id AS id FROM pack_steam
						WHERE state = 'ok' AND creator_id IN (${places})
					`).all(...steamIds)) {
						ids.add(row.id);
					}
				} catch {
					// Таблицы pack_steam может не быть в старых копиях базы
				}
			}

			if (authorKeys.length > 0) {
				const places = authorKeys.map(() => '?').join(', ');
				for (const row of db.prepare(`
					SELECT DISTINCT package_id AS id FROM pack_authors
					WHERE author_key IN (${places})
						OR canon_key IN (SELECT canon_key FROM pack_authors WHERE author_key IN (${places}))
				`).all(...authorKeys, ...authorKeys)) {
					ids.add(row.id);
				}
			}
		}

		if (ids.size === 0) {
			return { keys: new Set(), packs: [], byKey: new Map(), excluded: [], source };
		}

		const idList = [...ids];
		const places = idList.map(() => '?').join(', ');
		const rows = db.prepare(`
			SELECT id, name, copy_of, primary_topic FROM packages
			WHERE status = 'ok' AND id IN (${places})
			ORDER BY id
		`).all(...idList);

		const excludeSet = new Set(
			(Array.isArray(excludePacks) ? excludePacks : [])
				.map(s => String(s).trim())
				.filter(Boolean),
		);

		const byKey = new Map();
		const excluded = [];
		for (const row of rows) {
			const key = packKey(row);
			const item = {
				key,
				id: row.id,
				name: row.name || `#${row.id}`,
				primaryTopic: String(row.primary_topic || '').trim().toLowerCase(),
			};
			if (excludeSet.has(String(row.id)) || excludeSet.has(key)) {
				if (!excluded.some(e => e.key === key)) excluded.push(item);
				continue;
			}
			if (!byKey.has(key)) {
				byKey.set(key, item);
			}
		}

		return {
			keys: new Set(byKey.keys()),
			packs: [...byKey.values()],
			byKey,
			excluded,
			source,
		};
	} finally {
		db.close();
	}
}
