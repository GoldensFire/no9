// Ручные правила развязки авторов (Контур 3): забрать из D1 в домашнюю базу.
//
// Устроено так же, как scripts/deploy/author-names.js: правила создаёт хозяин
// сайта в /admin (D1), а применяют их дома шаг mergeAuthors (src/indexer/authors.js)
// и сборка статики (custom_slug в scripts/build-web.js).
//
// Если D1 недоступен (или таблицы наверху ещё нет — до первой выкладки схемы),
// дома остаётся последняя сохранённая копия в data/sibase.db.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { root } from './options.js';
import { askRows, pour } from './d1.js';
import { AUTHOR_RULES_TABLE_SQL } from '../../src/author-rules.js';

const normalizeRow = row => ({
	id: Number(row.id) || 0,
	kind: String(row.kind ?? '').trim(),
	sourceKey: String(row.source_key ?? '').trim(),
	targetKey: row.target_key ? String(row.target_key).trim() : null,
	displayName: row.display_name ? String(row.display_name).trim() : null,
	customSlug: row.custom_slug ? String(row.custom_slug).trim() : null,
	note: String(row.note ?? ''),
	updatedAt: Number(row.updated_at) || 0,
	updatedBy: row.updated_by ?? null,
});

/**
 * Прочитать действующие ручные правила из локальной базы SQLite.
 * Если таблицы ещё нет — вернуть пустой список.
 */
export function readAuthorRules(database) {
	try {
		return database.prepare(`
			SELECT id, kind, source_key, target_key, display_name, custom_slug, note, updated_at, updated_by
			FROM author_rules
			ORDER BY id
		`).all().map(normalizeRow);
	} catch {
		return [];
	}
}

/**
 * Построить карту `canon_key -> custom_slug` из правил `override` в локальной базе.
 * Передаётся в `authorPages()` (src/meta/sections.js) при сборке статики и на домашнем сайте.
 */
export function readCustomAuthorSlugs(database) {
	const map = new Map();

	for (const rule of readAuthorRules(database)) {
		if (rule.kind === 'override' && rule.sourceKey && rule.customSlug) {
			map.set(rule.sourceKey, rule.customSlug);
		}
	}

	return map;
}

/**
 * Забрать ручные правила из D1 и положить их в локальную `data/sibase.db`.
 *
 * @param {object} [options]
 * @param {DatabaseSync} [options.database] уже открытая база (если не передана — открываем и закрываем сами)
 * @returns {Promise<{pulled: boolean, count: number, changed: boolean}>}
 */
export async function pullAuthorRules({ database = null } = {}) {
	let rows;

	try {
		rows = await askRows(`
			SELECT id, kind, source_key, target_key, display_name, custom_slug, note, updated_at, updated_by
			FROM author_rules
			ORDER BY id
		`);
	} catch (error) {
		console.log(`Правила авторов наверху прочитать не вышло (${error.message}). Беру прежние.`);
		return { pulled: false, count: 0, changed: false };
	}

	const own = !database;
	const db = database ?? new DatabaseSync(path.join(root, 'data', 'sibase.db'));

	try {
		db.exec(AUTHOR_RULES_TABLE_SQL);

		const before = JSON.stringify(readAuthorRules(db));
		const incoming = (rows ?? []).map(normalizeRow);

		db.exec('BEGIN');

		try {
			db.exec('DELETE FROM author_rules');

			const insert = db.prepare(`
				INSERT INTO author_rules (id, kind, source_key, target_key, display_name, custom_slug, note, updated_at, updated_by)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			`);

			for (const rule of incoming) {
				insert.run(
					rule.id || null,
					rule.kind,
					rule.sourceKey,
					rule.targetKey,
					rule.displayName,
					rule.customSlug,
					rule.note,
					rule.updatedAt,
					rule.updatedBy,
				);
			}

			db.exec('COMMIT');
		} catch (error) {
			db.exec('ROLLBACK');
			throw error;
		}

		const after = JSON.stringify(readAuthorRules(db));
		const changed = before !== after;

		console.log(`Ручные правила авторов: ${incoming.length}${changed ? ' (обновлены)' : ''}.`);
		return { pulled: true, count: incoming.length, changed };
	} finally {
		if (own) {
			db.close();
		}
	}
}

const sqlText = value => (value === null || value === undefined ? 'NULL' : `'${String(value).replace(/'/g, "''")}'`);

/**
 * Отправить локальные правила из `data/sibase.db` в D1 (одноразовая синхронизация
 * начальных правил после первой выкладки таблицы `author_rules`).
 */
export async function pushAuthorRules({ database = null } = {}) {
	const own = !database;
	const db = database ?? new DatabaseSync(path.join(root, 'data', 'sibase.db'));

	try {
		const rules = readAuthorRules(db);

		if (rules.length === 0) {
			console.log('Локальных правил авторов нет — отправлять нечего.');
			return 0;
		}

		const statements = rules.map(rule => `
INSERT INTO author_rules (kind, source_key, target_key, display_name, custom_slug, note, updated_at, updated_by)
VALUES (${sqlText(rule.kind)}, ${sqlText(rule.sourceKey)}, ${sqlText(rule.targetKey)}, ${sqlText(rule.displayName)}, ${sqlText(rule.customSlug)}, ${sqlText(rule.note)}, ${Number(rule.updatedAt) || Date.now()}, ${rule.updatedBy ?? 'NULL'})
ON CONFLICT (kind, source_key) DO UPDATE SET
	target_key = excluded.target_key,
	display_name = excluded.display_name,
	custom_slug = excluded.custom_slug,
	note = excluded.note,
	updated_at = excluded.updated_at;`.trim());

		const file = path.join(root, '.wrangler', 'author-rules-push.sql');
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, `${statements.join('\n')}\n`, 'utf8');

		try {
			await pour(file);
		} finally {
			fs.rmSync(file, { force: true });
		}

		console.log(`Отправлено правил авторов в D1: ${rules.length}.`);
		return rules.length;
	} finally {
		if (own) {
			db.close();
		}
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	if (process.argv.includes('--push')) {
		await pushAuthorRules();
	} else {
		await pullAuthorRules();
	}
}
