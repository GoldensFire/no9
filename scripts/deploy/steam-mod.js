// Модерация Мастерской Steam: забрать из D1 ручные связки авторов (ВК ↔ Steam)
// для шага plagiarism и список отмеченных «Забанил в Steam» для ежечасной сверки
// через GetPublishedFileDetails в шаге steam-scan.
//
// Устроено так же, как scripts/deploy/immunity.js: перед шагом забираем свежее
// состояние в файл в .wrangler/, а если D1 недоступен — опираемся на последнюю
// привезённую копию (для связок) или тихо пропускаем (для сверки банов).
//
// Файл отслеживается в git и ездит в Actions: ничего из cf/src/ сюда тащить нельзя.

import fs from 'node:fs';
import path from 'node:path';
import { root } from './options.js';
import { askRows } from './d1.js';

/** Где лежит последняя привезённая копия ручных связок авторов ВК ↔ Steam. */
export const STEAM_LINKS_FILE = path.join(root, '.wrangler', 'steam-author-links.json');

/**
 * Прочитать последнюю сохранённую копию ручных связок авторов.
 * @returns {Array<{creatorId: string, targetKind: string, targetValue: string}>}
 */
export function readSteamAuthorLinks() {
	try {
		const parsed = JSON.parse(fs.readFileSync(STEAM_LINKS_FILE, 'utf8'));

		if (!Array.isArray(parsed)) {
			return [];
		}

		return parsed
			.filter(row => row?.creatorId && row?.targetKind && row?.targetValue)
			.map(row => ({
				creatorId: String(row.creatorId).trim(),
				targetKind: String(row.targetKind).trim(),
				targetValue: String(row.targetValue).trim(),
			}));
	} catch {
		return [];
	}
}

function saveSteamAuthorLinks(links) {
	fs.mkdirSync(path.dirname(STEAM_LINKS_FILE), { recursive: true });
	fs.writeFileSync(STEAM_LINKS_FILE, JSON.stringify(links), 'utf8');
}

/**
 * Привезти из D1 связки «SteamID64 ↔ ВК/автор» для шага plagiarism:
 *   1. Ручные связки админа из steam_author_links;
 *   2. Подтверждённые связки авторизованных пользователей (user_vk ↔ user_steam / users.steam_id);
 *   3. Назначенные подписи пользователей со Steam (author_badges ↔ user_steam / users.steam_id).
 * Не вышло дотянуться до D1 — берётся прежняя сохранённая копия.
 *
 * @returns {Promise<Array<{creatorId: string, targetKind: string, targetValue: string}>>}
 */
export async function pullSteamAuthorLinks() {
	try {
		const isMissingTable = error => /no such table/i.test(String(error?.message ?? ''));
		const askOptional = sql => askRows(sql).catch(error => {
			if (isMissingTable(error)) {
				return [];
			}

			throw error;
		});

		const [manualRows, userVkRows, userBadgeRows] = await Promise.all([
			askOptional(`
				SELECT creator_id, target_kind, target_value
				FROM steam_author_links
			`),
			askOptional(`
				SELECT s.steam_id AS creator_id, 'vk_url' AS target_kind, 'https://vk.com/id' || v.vk_id AS target_value
				FROM user_vk v
				JOIN (
					SELECT user_id, steam_id FROM user_steam
					UNION
					SELECT id AS user_id, steam_id FROM users WHERE steam_id IS NOT NULL AND steam_id <> ''
				) s ON s.user_id = v.user_id
				WHERE v.vk_id IS NOT NULL AND v.vk_id <> ''
			`),
			askOptional(`
				SELECT s.steam_id AS creator_id, 'author_key' AS target_kind, b.author_key AS target_value
				FROM author_badges b
				JOIN (
					SELECT user_id, steam_id FROM user_steam
					UNION
					SELECT id AS user_id, steam_id FROM users WHERE steam_id IS NOT NULL AND steam_id <> ''
				) s ON s.user_id = b.user_id
				WHERE b.author_key IS NOT NULL AND b.author_key <> ''
			`),
		]);

		const seen = new Set();
		const links = [];

		for (const row of [...(manualRows ?? []), ...(userVkRows ?? []), ...(userBadgeRows ?? [])]) {
			const creatorId = String(row?.creator_id ?? '').trim();
			const targetKind = String(row?.target_kind ?? '').trim();
			const targetValue = String(row?.target_value ?? '').trim();

			if (!creatorId || !targetKind || !targetValue) {
				continue;
			}

			const dedupKey = `${creatorId}\0${targetKind}\0${targetValue}`;

			if (seen.has(dedupKey)) {
				continue;
			}

			seen.add(dedupKey);
			links.push({ creatorId, targetKind, targetValue });
		}

		saveSteamAuthorLinks(links);
		return links;
	} catch (error) {
		console.log(`Связки авторов Steam наверху прочитать не вышло (${error.message}). Беру прежнее состояние.`);
		return readSteamAuthorLinks();
	}
}

/**
 * Привезти из D1 список steam_id, отмеченных админом как «Забанил в Steam»,
 * чтобы ежечасный steam-scan проверил их через бесплатный GetPublishedFileDetails
 * и окончательно похоронил в sibase.db, как только Steam API подтвердит бан/удаление.
 *
 * @returns {Promise<Array<{steamId: string, markedAt: number}>>}
 */
export async function pullBannedSteamIds() {
	try {
		const rows = await askRows(`
			SELECT steam_id, marked_at
			FROM steam_mod_marks
			WHERE status = 'banned_steam'
		`);

		return (rows ?? [])
			.filter(row => row?.steam_id)
			.map(row => ({
				steamId: String(row.steam_id).trim(),
				markedAt: Number(row.marked_at) || 0,
			}));
	} catch (error) {
		if (!/no such table/i.test(error?.message ?? '')) {
			console.log(`Список забаненных в Steam наверху прочитать не вышло (${error.message}). Пропускаю сверку.`);
		}

		return [];
	}
}
