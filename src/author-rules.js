// Ручные правила развязки авторов (Контур 3): таблица, проверка и нормализация.
//
// Три вида правил, закрывающих случаи, которые автоматика Контуров 0–2
// не может решить однозначно (друг выкладывает паки нескольких авторов с одного
// ВК, автор сменил страницу ВК, два тёзки или нужен явный ник/URL):
//
//   split_account — не сливать разные подписи одного аккаунта ВК/Steam в одного
//                   человека (source_key: 'vk:863765889' или 'steam:7656…');
//   merge         — свести профиль source_key в профиль target_key
//                   (например, 'lord_buba' → 'lord');
//   override      — задать ручное отображаемое имя (display_name) и/или
//                   фиксированный кусок адреса (custom_slug) для canon_key.
//
// Правила задаются в /admin и лежат в D1 (таблица author_rules, cf/schema.sql).
// Домой их забирает выкладка и шаг mergeAuthors (scripts/deploy/author-rules.js).
//
// Node-специфичного здесь нет и быть не может: файл читает Worker (см. AGENTS.md).

import { buildAuthorKey } from './keys.js';

/** Допустимые типы правил. */
export const AUTHOR_RULE_KINDS = ['split_account', 'merge', 'override'];

/**
 * Таблица ручных правил — домашняя копия (колонки совпадают с cf/schema.sql,
 * без внешнего ключа на users, которой дома нет).
 */
export const AUTHOR_RULES_TABLE_SQL = `
	CREATE TABLE IF NOT EXISTS author_rules (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		kind TEXT NOT NULL,
		source_key TEXT NOT NULL,
		target_key TEXT,
		display_name TEXT,
		custom_slug TEXT,
		note TEXT NOT NULL DEFAULT '',
		updated_at INTEGER NOT NULL,
		updated_by INTEGER
	);
	CREATE UNIQUE INDEX IF NOT EXISTS ux_author_rules_kind_source
		ON author_rules (kind, source_key);
`;

/** Привести ключ аккаунта (для split_account) к виду `vk:<id>` или `steam:<id>`. */
export function normalizeAccountSource(raw) {
	const text = String(raw ?? '').trim();

	if (!text) {
		return '';
	}

	const vkMatch = /^(?:https?:\/\/(?:m\.)?vk\.com\/id|vk:|id)(\d+)\/?$/i.exec(text)
		?? (/^\d{4,12}$/.test(text) ? [text, text] : null);

	if (vkMatch) {
		return `vk:${vkMatch[1]}`;
	}

	const steamMatch = /^(?:https?:\/\/steamcommunity\.com\/profiles\/|steam:)?(7656\d{13})\/?$/i.exec(text);

	if (steamMatch) {
		return `steam:${steamMatch[1]}`;
	}

	return '';
}

/**
 * Привести ключ автора (`canon_key` или `author_key`) к каноническому виду,
 * сохранив суффикс разделённой ветки (`#vk:…`, `#steam:…`) или префикс заглушки (`vk:…`, `steam:…`).
 */
export function normalizeAuthorRuleKey(raw) {
	const text = String(raw ?? '').trim();

	if (!text) {
		return '';
	}

	if (/^(?:vk|steam):/i.test(text)) {
		const colon = text.indexOf(':');
		const prefix = text.slice(0, colon).toLowerCase();
		const rest = text.slice(colon + 1).trim();
		return rest ? `${prefix}:${rest}` : '';
	}

	const splitMatch = /^(.+?)#(vk|steam):(.+)$/i.exec(text);

	if (splitMatch) {
		const base = buildAuthorKey(splitMatch[1]);
		const kind = splitMatch[2].toLowerCase();
		const id = splitMatch[3].trim();
		return base && id ? `${base}#${kind}:${id}` : '';
	}

	return buildAuthorKey(text);
}

/** Проверить и нормализовать ручной кусок адреса (`custom_slug`). */
export function normalizeCustomSlug(raw) {
	const slug = String(raw ?? '').trim().toLowerCase().replace(/^\/+|\/+$/g, '').replace(/^author\//, '');

	if (!slug) {
		return '';
	}

	if (slug.length > 60 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
		return null;
	}

	// Формат /author/id123 занят публичными страницами игроков
	if (/^id\d+$/.test(slug)) {
		return null;
	}

	return slug;
}

/**
 * Проверить входные поля правила из формы /admin и вернуть нормализованный объект
 * либо бросить ошибку с понятным текстом.
 */
export function normalizeAuthorRule(input = {}) {
	const kind = String(input.kind ?? '').trim();

	if (!AUTHOR_RULE_KINDS.includes(kind)) {
		throw new Error('Неизвестный тип правила: допустимы split_account, merge или override');
	}

	const note = String(input.note ?? '').trim().slice(0, 300);

	if (kind === 'split_account') {
		const sourceKey = normalizeAccountSource(input.sourceKey ?? input.source_key);

		if (!sourceKey) {
			throw new Error('Укажите аккаунт ВК (id863765889, vk:863765889 или ссылка vk.com/id…) или SteamID64');
		}

		return {
			kind,
			sourceKey,
			targetKey: null,
			displayName: null,
			customSlug: null,
			note,
		};
	}

	if (kind === 'merge') {
		const sourceKey = normalizeAuthorRuleKey(input.sourceKey ?? input.source_key);
		const targetKey = normalizeAuthorRuleKey(input.targetKey ?? input.target_key);

		if (!sourceKey || !targetKey) {
			throw new Error('Для слияния нужны оба ключа: исходный (source_key) и целевой (target_key)');
		}

		if (sourceKey === targetKey) {
			throw new Error('Исходный и целевой ключи совпадают');
		}

		return {
			kind,
			sourceKey,
			targetKey,
			displayName: null,
			customSlug: null,
			note,
		};
	}

	// override
	const sourceKey = normalizeAuthorRuleKey(input.sourceKey ?? input.source_key);

	if (!sourceKey) {
		throw new Error('Укажите ключ автора (canon_key) для переопределения');
	}

	const displayName = String(input.displayName ?? input.display_name ?? '').trim().replace(/[\t\r\n]+/g, ' ').slice(0, 80);
	const rawSlug = String(input.customSlug ?? input.custom_slug ?? '').trim();
	const customSlug = rawSlug ? normalizeCustomSlug(rawSlug) : '';

	if (rawSlug && customSlug === null) {
		throw new Error('URL-слаг может содержать только латиницу, цифры и дефис (не вида id123)');
	}

	if (!displayName && !customSlug) {
		throw new Error('Для override задайте отображаемое имя или URL-слаг');
	}

	return {
		kind,
		sourceKey,
		targetKey: null,
		displayName: displayName || null,
		customSlug: customSlug || null,
		note,
	};
}

/** Извлечь URL ВК (`https://vk.com/id…`) из `source_key` правила `split_account`, или null. */
export function splitAccountVkUrl(sourceKey) {
	const match = /^vk:(\d+)$/.exec(String(sourceKey ?? '').trim());
	return match ? `https://vk.com/id${match[1]}` : null;
}

/** Извлечь SteamID64 из `source_key` правила `split_account`, или null. */
export function splitAccountSteamId(sourceKey) {
	const match = /^steam:(7656\d{13})$/.exec(String(sourceKey ?? '').trim());
	return match ? match[1] : null;
}
