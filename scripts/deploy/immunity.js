// Подтверждённые страницы ВК, аккаунты Steam и подписи хозяина сайта.
//
// Используется для опознания своих паков (например, в src/twitch/owner-packs.js).
// Иммунитет от плагиата убран: `enabled` всегда `false`.
//
// Файл отслеживается в git и ездит в Actions: ничего из cf/src/ сюда тащить
// нельзя (см. .gitignore).

import fs from 'node:fs';
import path from 'node:path';
import { root, stateDir } from './options.js';
import { askRows } from './d1.js';

/** Где лежит последняя привезённая копия состояния иммунитета. */
export const IMMUNITY_FILE = path.join(stateDir, 'plagiarism-immunity.json');

const EMPTY = { enabled: false, vkIds: [], steamIds: [], authorKeys: [] };

const listOf = value => String(value ?? '')
	.split(',')
	.map(part => part.trim().toLowerCase())
	.filter(Boolean);

const sqlStr = value => `'${String(value).replace(/'/g, "''")}'`;

/**
 * Кто хозяин сайта — из wrangler.jsonc (та же тройка ADMIN_DISCORD / ADMIN_VK /
 * ADMIN_STEAM, которую читает isAdmin в cf/src/library/moderation.js).
 */
function readAdminConfig() {
	if (process.env.ADMIN_DISCORD || process.env.ADMIN_VK || process.env.ADMIN_STEAM) {
		return {
			discord: listOf(process.env.ADMIN_DISCORD),
			vk: listOf(process.env.ADMIN_VK),
			steam: listOf(process.env.ADMIN_STEAM),
		};
	}
	try {
		const raw = fs.readFileSync(path.join(root, 'wrangler.jsonc'), 'utf8');
		const discord = /^\s*"ADMIN_DISCORD"\s*:\s*"([^"]*)"/m.exec(raw)?.[1] ?? '';
		const vk = /^\s*"ADMIN_VK"\s*:\s*"([^"]*)"/m.exec(raw)?.[1] ?? '';
		const steam = /^\s*"ADMIN_STEAM"\s*:\s*"([^"]*)"/m.exec(raw)?.[1] ?? '';

		return { discord: listOf(discord), vk: listOf(vk), steam: listOf(steam) };
	} catch {
		return { discord: [], vk: [], steam: [] };
	}
}

/** Последняя привезённая копия привязанных аккаунтов хозяина сайта. */
export function readPlagiarismImmunity() {
	try {
		const parsed = JSON.parse(fs.readFileSync(IMMUNITY_FILE, 'utf8'));

		return {
			enabled: false,
			vkIds: Array.isArray(parsed?.vkIds) ? parsed.vkIds.map(String).filter(Boolean) : [],
			steamIds: Array.isArray(parsed?.steamIds) ? parsed.steamIds.map(String).filter(Boolean) : [],
			authorKeys: Array.isArray(parsed?.authorKeys) ? parsed.authorKeys.map(String).filter(Boolean) : [],
		};
	} catch {
		return { ...EMPTY };
	}
}

function saveImmunity(state) {
	fs.mkdirSync(path.dirname(IMMUNITY_FILE), { recursive: true });
	fs.writeFileSync(IMMUNITY_FILE, JSON.stringify(state), 'utf8');
}

/**
 * Привезти из D1 состояние иммунитета и опознанные страницы ВК, аккаунты Steam
 * и подписи хозяина сайта. Не вышло дотянуться до D1 — берётся прежняя копия.
 *
 * @returns {Promise<{enabled: boolean, vkIds: string[], steamIds: string[], authorKeys: string[]}>}
 */
export async function pullPlagiarismImmunity() {
	const { discord, vk, steam } = readAdminConfig();

	if (discord.length === 0 && vk.length === 0 && steam.length === 0) {
		return { ...EMPTY };
	}

	const buildWhere = withSteam => {
		const conditions = [];

		if (discord.length > 0) {
			const inList = discord.map(sqlStr).join(', ');
			conditions.push(`(u.discord_id IS NOT NULL AND (LOWER(u.discord_id) IN (${inList}) OR LOWER(u.username) IN (${inList})))`);
		}

		if (vk.length > 0) {
			const inList = vk.map(sqlStr).join(', ');
			conditions.push(`(u.vk_id IS NOT NULL AND LOWER(u.vk_id) IN (${inList}))`);
		}

		if (withSteam && steam.length > 0) {
			const inList = steam.map(sqlStr).join(', ');
			conditions.push(`(u.steam_id IS NOT NULL AND LOWER(u.steam_id) IN (${inList}))`);
		}

		return conditions.join(' OR ');
	};

	let admins;
	const fullWhere = buildWhere(true);

	try {
		admins = await askRows(`SELECT u.id, u.vk_id, u.steam_id FROM users u WHERE ${fullWhere}`);
	} catch (error) {
		if (/no such column/i.test(error?.message ?? '') && /steam_id/i.test(error?.message ?? '')) {
			const legacyWhere = buildWhere(false);
			try {
				admins = legacyWhere
					? await askRows(`SELECT u.id, u.vk_id, NULL AS steam_id FROM users u WHERE ${legacyWhere}`)
					: [];
			} catch (lastError) {
				console.log(`Привязки хозяина наверху прочитать не вышло (${lastError.message}). Беру прежнее состояние.`);
				return readPlagiarismImmunity();
			}
		} else {
			console.log(`Привязки хозяина наверху прочитать не вышло (${error.message}). Беру прежнее состояние.`);
			return readPlagiarismImmunity();
		}
	}

	const vkIds = new Set(vk);
	const steamIds = new Set(steam);
	const authorKeys = new Set();

	if (admins.length > 0) {
		const adminIds = admins
			.map(row => Math.trunc(Number(row.id)))
			.filter(id => Number.isFinite(id) && id > 0);

		for (const row of admins) {
			if (row.vk_id) {
				vkIds.add(String(row.vk_id).trim());
			}

			if (row.steam_id) {
				steamIds.add(String(row.steam_id).trim());
			}
		}

		if (adminIds.length > 0) {
			const idList = adminIds.join(', ');

			try {
				const vkRows = await askRows(`SELECT DISTINCT vk_id FROM user_vk WHERE user_id IN (${idList})`);

				for (const row of vkRows) {
					if (row.vk_id) {
						vkIds.add(String(row.vk_id).trim());
					}
				}

				const badgeRows = await askRows(`SELECT DISTINCT author_key FROM author_badges WHERE user_id IN (${idList})`);

				for (const row of badgeRows) {
					if (row.author_key) {
						authorKeys.add(String(row.author_key).trim());
					}
				}
			} catch (error) {
				console.log(`Привязанные страницы хозяина прочитать не вышло (${error.message}). Беру прежнее состояние.`);
				return readPlagiarismImmunity();
			}

			try {
				const steamRows = await askRows(`SELECT DISTINCT steam_id FROM user_steam WHERE user_id IN (${idList})`);

				for (const row of steamRows) {
					if (row.steam_id) {
						steamIds.add(String(row.steam_id).trim());
					}
				}
			} catch (error) {
				if (!/no such table/i.test(error?.message ?? '')) {
					console.log(`Привязанные аккаунты Steam хозяина прочитать не вышло (${error.message}).`);
				}
			}
		}
	}

	const state = {
		enabled: false,
		vkIds: [...vkIds],
		steamIds: [...steamIds],
		authorKeys: [...authorKeys],
	};

	saveImmunity(state);
	return state;
}
