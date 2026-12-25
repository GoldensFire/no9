// Восстановление отзывов, комментариев, оценок и отметок при склейке копий
// и перезаливе паков авторизованными авторами.
//
// Работает только в Node (SQLite на VPS или дома). На VPS пользовательские
// таблицы (comments, ratings, played, planned, user_vk, user_steam, pack_texts,
// pack_streams, notifications, blacklist) лежат в той же базе, что и packages;
// дома части таблиц нет — каждая таблица проверяется перед обращением.

import { db, buildAuthorKey } from '../db.js';
import { say } from './progress.js';

const TEMPLATE_NAMES = new Set([
	'',
	'вопросы sigame',
	'свояк',
	'мой пак',
	'своя игра',
	'sigame',
	'пак',
	'новый пак',
	'без названия',
]);

function vkAccountNumber(url) {
	const match = /vk\.(?:com|ru)\/id(\d+)/i.exec(String(url ?? ''));
	return match ? match[1] : null;
}

function existingTables(database) {
	return new Set(
		database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name),
	);
}

/**
 * Карты авторизованных пользователей (user_vk, user_steam, users.steam_id, author_badges).
 * Используются и здесь, и в copies.js для связывания ВК ↔ Steam одного человека.
 */
export function readVerifiedAccountLinks(database = db) {
	const tables = existingTables(database);
	const vkToUsers = new Map();
	const steamToUsers = new Map();
	const badgeKeyToUsers = new Map();

	const add = (map, key, userId) => {
		if (!key || !userId) return;
		const k = String(key);
		let set = map.get(k);
		if (!set) {
			set = new Set();
			map.set(k, set);
		}
		set.add(Number(userId));
	};

	if (tables.has('user_vk')) {
		for (const row of database.prepare('SELECT vk_id, user_id FROM user_vk').all()) {
			add(vkToUsers, row.vk_id, row.user_id);
		}
	}

	if (tables.has('user_steam')) {
		for (const row of database.prepare('SELECT steam_id, user_id FROM user_steam').all()) {
			add(steamToUsers, row.steam_id, row.user_id);
		}
	}

	if (tables.has('users')) {
		const cols = new Set(database.prepare('PRAGMA table_info(users)').all().map(c => c.name));
		if (cols.has('vk_id')) {
			for (const row of database.prepare('SELECT id, vk_id FROM users WHERE vk_id IS NOT NULL').all()) {
				add(vkToUsers, row.vk_id, row.id);
			}
		}
		if (cols.has('steam_id')) {
			for (const row of database.prepare('SELECT id, steam_id FROM users WHERE steam_id IS NOT NULL').all()) {
				add(steamToUsers, row.steam_id, row.id);
			}
		}
	}

	if (tables.has('author_badges')) {
		for (const row of database.prepare('SELECT author_key, user_id FROM author_badges').all()) {
			add(badgeKeyToUsers, row.author_key, row.user_id);
		}
	}

	return { vkToUsers, steamToUsers, badgeKeyToUsers };
}

/** Возвращает true, если два пака принадлежат одному авторизованному пользователю. */
export function sameVerifiedOwner(a, b, links) {
	if (!links) return false;

	const ownersOf = entry => {
		const out = new Set();
		const vkNum = vkAccountNumber(entry.vkAuthorUrl);
		if (vkNum) {
			for (const uid of links.vkToUsers.get(vkNum) ?? []) out.add(uid);
		}
		if (entry.steamCreatorId) {
			for (const uid of links.steamToUsers.get(String(entry.steamCreatorId)) ?? []) out.add(uid);
		}
		for (const acc of entry.canonAccounts ?? []) {
			for (const uid of links.vkToUsers.get(String(acc)) ?? []) out.add(uid);
		}
		for (const st of entry.canonSteams ?? []) {
			for (const uid of links.steamToUsers.get(String(st)) ?? []) out.add(uid);
		}
		return out;
	};

	const left = ownersOf(a);
	if (left.size === 0) return false;

	const right = ownersOf(b);
	for (const uid of left) {
		if (right.has(uid)) return true;
	}

	return false;
}

/** Переносит все пользовательские данные с oldKey на newKey. */
function movePackKey(database, tables, fromKey, toKey) {
	if (!fromKey || !toKey || fromKey === toKey) return 0;

	let moved = 0;

	if (tables.has('comments')) {
		moved += database.prepare('UPDATE comments SET pack_key = ? WHERE pack_key = ?').run(toKey, fromKey).changes;
	}

	if (tables.has('ratings')) {
		const has = database.prepare('SELECT 1 FROM ratings WHERE pack_key = ? LIMIT 1').get(fromKey);
		if (has) {
			moved += database.prepare(`
				INSERT OR IGNORE INTO ratings (pack_key, user_id, score, rated_at)
				SELECT ?, user_id, score, rated_at FROM ratings WHERE pack_key = ?
			`).run(toKey, fromKey).changes;
			database.prepare('DELETE FROM ratings WHERE pack_key = ?').run(fromKey);
		}
	}

	if (tables.has('played')) {
		const has = database.prepare('SELECT 1 FROM played WHERE pack_key = ? LIMIT 1').get(fromKey);
		if (has) {
			moved += database.prepare(`
				INSERT OR IGNORE INTO played (user_id, pack_key, marked_at)
				SELECT user_id, ?, marked_at FROM played WHERE pack_key = ?
			`).run(toKey, fromKey).changes;
			database.prepare('DELETE FROM played WHERE pack_key = ?').run(fromKey);
		}
	}

	if (tables.has('planned')) {
		const has = database.prepare('SELECT 1 FROM planned WHERE pack_key = ? LIMIT 1').get(fromKey);
		if (has) {
			moved += database.prepare(`
				INSERT OR IGNORE INTO planned (user_id, pack_key, marked_at)
				SELECT user_id, ?, marked_at FROM planned WHERE pack_key = ?
			`).run(toKey, fromKey).changes;
			database.prepare('DELETE FROM planned WHERE pack_key = ?').run(fromKey);
		}
	}

	if (tables.has('blacklist')) {
		const cols = new Set(database.prepare('PRAGMA table_info(blacklist)').all().map(c => c.name));
		const has = database.prepare("SELECT 1 FROM blacklist WHERE kind = 'pack' AND value = ? LIMIT 1").get(fromKey);
		if (has) {
			if (cols.has('label') && cols.has('added_at')) {
				moved += database.prepare(`
					INSERT OR IGNORE INTO blacklist (user_id, kind, value, label, added_at)
					SELECT user_id, kind, ?, label, added_at FROM blacklist WHERE kind = 'pack' AND value = ?
				`).run(toKey, fromKey).changes;
			} else {
				moved += database.prepare(`
					INSERT OR IGNORE INTO blacklist (user_id, kind, value)
					SELECT user_id, kind, ? FROM blacklist WHERE kind = 'pack' AND value = ?
				`).run(toKey, fromKey).changes;
			}
			database.prepare("DELETE FROM blacklist WHERE kind = 'pack' AND value = ?").run(fromKey);
		}
	}

	if (tables.has('pack_texts')) {
		const has = database.prepare('SELECT 1 FROM pack_texts WHERE pack_key = ? LIMIT 1').get(fromKey);
		if (has) {
			moved += database.prepare(`
				INSERT OR IGNORE INTO pack_texts (pack_key, body, user_id, updated_at)
				SELECT ?, body, user_id, updated_at FROM pack_texts WHERE pack_key = ?
			`).run(toKey, fromKey).changes;
			database.prepare('DELETE FROM pack_texts WHERE pack_key = ?').run(fromKey);
		}
	}

	if (tables.has('pack_streams')) {
		const has = database.prepare('SELECT 1 FROM pack_streams WHERE pack_key = ? LIMIT 1').get(fromKey);
		if (has) {
			moved += database.prepare(`
				INSERT OR IGNORE INTO pack_streams
					(vod_id, pack_key, channel, channel_name, played_at, t_from, t_to, themes, alive, checked_at, marks, game, host_bot)
				SELECT vod_id, ?, channel, channel_name, played_at, t_from, t_to, themes, alive, checked_at, marks, game, host_bot
				FROM pack_streams WHERE pack_key = ?
			`).run(toKey, fromKey).changes;
			database.prepare('DELETE FROM pack_streams WHERE pack_key = ?').run(fromKey);
		}
	}

	if (tables.has('notifications')) {
		moved += database.prepare('UPDATE notifications SET pack_key = ? WHERE pack_key = ?').run(toKey, fromKey).changes;
	}

	const fromId = Number(fromKey);
	const toId = Number(toKey);
	const numericIds = Number.isInteger(fromId) && fromId > 0 && Number.isInteger(toId) && toId > 0;

	if (numericIds && tables.has('contest_pack_scores')) {
		const has = database.prepare('SELECT 1 FROM contest_pack_scores WHERE package_id = ? LIMIT 1').get(fromId);
		if (has) {
			const cols = new Set(database.prepare('PRAGMA table_info(contest_pack_scores)').all().map(c => c.name));
			if (cols.has('note') && cols.has('pros') && cols.has('cons')) {
				moved += database.prepare(`
					INSERT OR IGNORE INTO contest_pack_scores
						(contest_id, package_id, jury_id, played, score, note, pros, cons, updated_at)
					SELECT contest_id, ?, jury_id, played, score, note, pros, cons, updated_at
					FROM contest_pack_scores WHERE package_id = ?
				`).run(toId, fromId).changes;
			} else {
				moved += database.prepare(`
					INSERT OR IGNORE INTO contest_pack_scores
						(contest_id, package_id, jury_id, played, score, updated_at)
					SELECT contest_id, ?, jury_id, played, score, updated_at
					FROM contest_pack_scores WHERE package_id = ?
				`).run(toId, fromId).changes;
			}
			database.prepare('DELETE FROM contest_pack_scores WHERE package_id = ?').run(fromId);
		}
	}

	if (numericIds && tables.has('contest_excluded')) {
		const has = database.prepare('SELECT 1 FROM contest_excluded WHERE package_id = ? LIMIT 1').get(fromId);
		if (has) {
			moved += database.prepare(`
				INSERT OR IGNORE INTO contest_excluded (contest_id, package_id, excluded_at)
				SELECT contest_id, ?, excluded_at FROM contest_excluded WHERE package_id = ?
			`).run(toId, fromId).changes;
			database.prepare('DELETE FROM contest_excluded WHERE package_id = ?').run(fromId);
		}
	}

	if (numericIds && tables.has('contest_rejected')) {
		const has = database.prepare('SELECT 1 FROM contest_rejected WHERE package_id = ? LIMIT 1').get(fromId);
		if (has) {
			moved += database.prepare(`
				INSERT OR IGNORE INTO contest_rejected (contest_id, package_id, rejected_by, rejected_at)
				SELECT contest_id, ?, rejected_by, rejected_at FROM contest_rejected WHERE package_id = ?
			`).run(toId, fromId).changes;
			database.prepare('DELETE FROM contest_rejected WHERE package_id = ?').run(fromId);
		}
	}

	return moved;
}

/**
 * 1. Переносит отзывы/оценки/отметки с паков, признанных копиями (status = 'copy', copy_of = target),
 *    на выживший пак target.
 * 2. Для осиротевших отзывов/оценок/отметок на старых (gone/dead/hidden/copy) паках
 *    авторизованных авторов находит перезалитый живой пак с тем же названием и автором
 *    и восстанавливает их на него.
 */
export function restorePackEngagement(database = db) {
	const tables = existingTables(database);
	const engagementTables = ['comments', 'ratings', 'played', 'planned', 'pack_texts', 'pack_streams']
		.filter(t => tables.has(t));
	const contestTables = ['contest_pack_scores', 'contest_excluded', 'contest_rejected']
		.filter(t => tables.has(t));

	if (engagementTables.length === 0 && contestTables.length === 0) {
		return { fromCopies: 0, fromReuploads: 0, rowsMoved: 0 };
	}

	// Собираем все числовые pack_key / package_id, на которых реально есть пользовательские или конкурсные данные
	const activeKeys = new Set();
	for (const tbl of engagementTables) {
		for (const row of database.prepare(`SELECT DISTINCT pack_key FROM ${tbl}`).all()) {
			if (/^\d+$/.test(String(row.pack_key ?? ''))) {
				activeKeys.add(Number(row.pack_key));
			}
		}
	}
	for (const tbl of contestTables) {
		for (const row of database.prepare(`SELECT DISTINCT package_id FROM ${tbl}`).all()) {
			const id = Number(row.package_id);
			if (Number.isInteger(id) && id > 0) {
				activeKeys.add(id);
			}
		}
	}

	if (activeKeys.size === 0) {
		return { fromCopies: 0, fromReuploads: 0, rowsMoved: 0 };
	}

	let fromCopies = 0;
	let fromReuploads = 0;
	let rowsMoved = 0;

	// Проход 1: прямые копии (old.status = 'copy' -> target.status = 'ok')
	const copyRows = database.prepare(`
		SELECT p.id AS old_id, p.copy_of AS target_id
		FROM packages p
		JOIN packages t ON t.id = p.copy_of AND t.status = 'ok'
		WHERE p.status = 'copy' AND p.copy_of IS NOT NULL
	`).all();

	const copyMoves = [];
	for (const row of copyRows) {
		if (activeKeys.has(row.old_id) && row.old_id !== row.target_id) {
			copyMoves.push([String(row.old_id), String(row.target_id)]);
		}
	}

	if (copyMoves.length > 0) {
		database.exec('BEGIN');
		try {
			for (const [fromKey, toKey] of copyMoves) {
				const moved = movePackKey(database, tables, fromKey, toKey);
				if (moved > 0) {
					fromCopies++;
					rowsMoved += moved;
					activeKeys.delete(Number(fromKey));
					activeKeys.add(Number(toKey));
				}
			}
			database.exec('COMMIT');
		} catch (error) {
			database.exec('ROLLBACK');
			throw error;
		}
	}

	// Проход 2: перезаливы авторизованных авторов (old.status <> 'ok' -> живой ok-пак)
	const links = readVerifiedAccountLinks(database);
	const hasVerifiedUsers = links.vkToUsers.size > 0 || links.steamToUsers.size > 0 || links.badgeKeyToUsers.size > 0;

	if (!hasVerifiedUsers) {
		if (rowsMoved > 0) {
			say('copies', `перенесено оценок/отзывов с копий: ${fromCopies} паков (${rowsMoved} зап.)`);
		}
		return { fromCopies, fromReuploads, rowsMoved };
	}

	// Авторы и аккаунты всех паков, задействованных в переносе
	const paByPack = new Map();
	for (const row of database.prepare('SELECT package_id, author_key, canon_key, canon_account, canon_steam FROM pack_authors').all()) {
		let list = paByPack.get(row.package_id);
		if (!list) {
			list = [];
			paByPack.set(row.package_id, list);
		}
		list.push(row);
	}

	const steamCreatorByPack = new Map();
	if (tables.has('pack_steam')) {
		for (const row of database.prepare('SELECT package_id, target_package_id, creator_id FROM pack_steam WHERE creator_id IS NOT NULL').all()) {
			if (row.package_id) steamCreatorByPack.set(row.package_id, String(row.creator_id));
			if (row.target_package_id && !steamCreatorByPack.has(row.target_package_id)) {
				steamCreatorByPack.set(row.target_package_id, String(row.creator_id));
			}
		}
	}

	const ownersOfPack = pkg => {
		const out = new Set();
		const vkNum = vkAccountNumber(pkg.vk_author_url);
		if (vkNum) {
			for (const uid of links.vkToUsers.get(vkNum) ?? []) out.add(uid);
		}
		const creator = steamCreatorByPack.get(pkg.id);
		if (creator) {
			for (const uid of links.steamToUsers.get(creator) ?? []) out.add(uid);
		}
		for (const pa of paByPack.get(pkg.id) ?? []) {
			if (pa.canon_account) {
				for (const uid of links.vkToUsers.get(String(pa.canon_account)) ?? []) out.add(uid);
			}
			if (pa.canon_steam) {
				for (const uid of links.steamToUsers.get(String(pa.canon_steam)) ?? []) out.add(uid);
			}
			if (pa.canon_key) {
				for (const uid of links.badgeKeyToUsers.get(pa.canon_key) ?? []) out.add(uid);
			}
			if (pa.author_key) {
				for (const uid of links.badgeKeyToUsers.get(pa.author_key) ?? []) out.add(uid);
			}
		}
		return out;
	};

	const canonKeysOfPack = pkg => new Set((paByPack.get(pkg.id) ?? []).map(pa => pa.canon_key).filter(Boolean));

	// Индексируем живые паки по nameKey
	const liveByName = new Map();
	for (const row of database.prepare("SELECT id, name, authors_key, vk_author_url, vk_ts FROM packages WHERE status = 'ok'").all()) {
		const nk = buildAuthorKey(row.name ?? '');
		if (!nk || TEMPLATE_NAMES.has(nk)) continue;
		let list = liveByName.get(nk);
		if (!list) {
			list = [];
			liveByName.set(nk, list);
		}
		list.push(row);
	}

	// Ищем осиротевшие паки (status <> 'ok'), у которых есть engagement в activeKeys
	const orphanCandidates = database.prepare(`
		SELECT id, name, authors_key, vk_author_url, status
		FROM packages
		WHERE status <> 'ok'
	`).all().filter(row => activeKeys.has(row.id));

	const reuploadMoves = [];

	for (const old of orphanCandidates) {
		const nk = buildAuthorKey(old.name ?? '');
		if (!nk || TEMPLATE_NAMES.has(nk)) continue;

		const liveList = liveByName.get(nk);
		if (!liveList || liveList.length === 0) continue;

		const oldOwners = ownersOfPack(old);
		if (oldOwners.size === 0) continue;

		const oldAuthorsKey = buildAuthorKey(old.authors_key ?? '');
		const oldCanons = canonKeysOfPack(old);

		const matching = liveList.filter(target => {
			if (target.id === old.id) return false;

			const targetOwners = ownersOfPack(target);
			let sharedOwner = false;
			for (const uid of oldOwners) {
				if (targetOwners.has(uid)) {
					sharedOwner = true;
					break;
				}
			}
			if (!sharedOwner) return false;

			const targetAuthorsKey = buildAuthorKey(target.authors_key ?? '');
			if (oldAuthorsKey && targetAuthorsKey && oldAuthorsKey === targetAuthorsKey) {
				return true;
			}

			const targetCanons = canonKeysOfPack(target);
			for (const ck of oldCanons) {
				if (targetCanons.has(ck)) return true;
			}

			return false;
		});

		if (matching.length === 0) continue;

		// Берём самый свежий живой перезалив
		matching.sort((a, b) => (b.vk_ts ?? 0) - (a.vk_ts ?? 0) || b.id - a.id);
		reuploadMoves.push([String(old.id), String(matching[0].id), old.name]);
	}

	if (reuploadMoves.length > 0) {
		database.exec('BEGIN');
		try {
			for (const [fromKey, toKey, name] of reuploadMoves) {
				const moved = movePackKey(database, tables, fromKey, toKey);
				if (moved > 0) {
					fromReuploads++;
					rowsMoved += moved;
					say('copies', `восстановлены отзывы/оценки при перезаливе: #${fromKey} → #${toKey} («${name}», ${moved} зап.)`);
				}
			}
			database.exec('COMMIT');
		} catch (error) {
			database.exec('ROLLBACK');
			throw error;
		}
	}

	if (fromCopies > 0 || fromReuploads > 0) {
		say('copies', `перенос отзывов/оценок: с копий ${fromCopies}, с перезаливов ${fromReuploads} (всего ${rowsMoved} зап.)`);
	}

	return { fromCopies, fromReuploads, rowsMoved };
}
