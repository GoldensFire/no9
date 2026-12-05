// Определение «своих» паков хозяина сайта для live-автозаписи (Вариант B).
//
// Повторяет логику resolveImmunePackIds() из src/indexer/plagiarism.js:
// берёт привязанные ВК-страницы, Steam-аккаунты и подписи хозяина из
// .wrangler/plagiarism-immunity.json (или подтягивает свежие из D1 при
// pullRemote = true) и находит все живые паки (status = 'ok') в data/sibase.db.
//
// При желании список можно переопределить руками через --packs=... или --author=...
// Только для Node (тянет node:sqlite).

import { DatabaseSync } from 'node:sqlite';
import { buildAuthorKey, packKey } from '../keys.js';
import { pullPlagiarismImmunity, readPlagiarismImmunity } from '../../scripts/deploy/immunity.js';

/**
 * Собрать ключи (packKey) и метаданные целевых паков из локальной SQLite-базы.
 *
 * @param {string} dbPath путь к data/sibase.db
 * @param {{ pullRemote?: boolean, packs?: string[]|null, authors?: string[]|null }} [opts]
 * @returns {Promise<{ keys: Set<string>, packs: Array<{ key: string, id: number, name: string }>, source: string }>}
 */
export async function resolveTargetPacks(dbPath, { pullRemote = false, packs = null, authors = null } = {}) {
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
			const immunity = pullRemote ? await pullPlagiarismImmunity() : readPlagiarismImmunity();
			const vkIds = immunity.vkIds ?? [];
			const steamIds = immunity.steamIds ?? [];
			const authorKeys = immunity.authorKeys ?? [];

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
			return { keys: new Set(), packs: [], source };
		}

		const idList = [...ids];
		const places = idList.map(() => '?').join(', ');
		const rows = db.prepare(`
			SELECT id, name, copy_of FROM packages
			WHERE status = 'ok' AND id IN (${places})
			ORDER BY id
		`).all(...idList);

		const byKey = new Map();
		for (const row of rows) {
			const key = packKey(row);
			if (!byKey.has(key)) {
				byKey.set(key, { key, id: row.id, name: row.name || `#${row.id}` });
			}
		}

		return {
			keys: new Set(byKey.keys()),
			packs: [...byKey.values()],
			source,
		};
	} finally {
		db.close();
	}
}
