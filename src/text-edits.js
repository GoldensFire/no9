// Общие правила редактирования надписей и всплывающих подсказок интерфейса.
//
// Файл общий для Cloudflare Worker (cf/src/**), домашнего сервера (src/server/**)
// и скриптов выкладки (scripts/deploy/**): ничего Node-специфичного здесь нет
// и быть не может (см. AGENTS.md).

/** Ключ строки в таблице site_state (D1) для отложенных правок с боевого сайта. */
export const TEXT_EDITS_STATE_KEY = 'ui_text_edits';

/** Максимальная длина одной редактируемой надписи или подсказки. */
export const MAX_TEXT_EDIT_LEN = 2000;

/** Максимальное число одновременных отложенных правок в D1 до выгрузки в код. */
export const MAX_TEXT_EDITS = 300;

/** Все метки подстановки {0}, {1}… в строке (отсортированы, без повторов). */
export function extractPlaceholders(text) {
	const found = new Set();

	for (const match of String(text ?? '').matchAll(/\{(\d+)\}/g)) {
		found.add(match[0]);
	}

	return [...found].sort((a, b) => Number(a.slice(1, -1)) - Number(b.slice(1, -1)));
}

/** Какие метки подстановки из исходной строки пропали в новой. */
export function missingPlaceholders(oldText, newText) {
	const kept = new Set(extractPlaceholders(newText));
	return extractPlaceholders(oldText).filter(token => !kept.has(token));
}

/**
 * Проверить и привести к единому виду входные данные правки текста.
 * При потере меток {0}, {1} без force=true бросает ошибку с кодом MISSING_PLACEHOLDERS.
 */
export function normalizeTextEditInput(input) {
	const oldText = String(input?.oldText ?? '').replace(/\r\n?/g, '\n');
	const rawNew = String(input?.newText ?? '').replace(/\r\n?/g, '\n');
	const allowEmpty = input?.allowEmpty !== false;
	const newText = allowEmpty && !rawNew.trim() ? '' : rawNew;
	const file = input?.file ? String(input.file).trim().replace(/\\/g, '/') : '';
	const force = input?.force === true;

	if (!oldText.trim()) {
		throw new Error('Исходная надпись не может быть пустой');
	}

	if (!allowEmpty && !newText.trim()) {
		throw new Error('Новая надпись не может быть пустой');
	}

	if (oldText.length > MAX_TEXT_EDIT_LEN || newText.length > MAX_TEXT_EDIT_LEN) {
		throw new Error(`Текст длиннее ${MAX_TEXT_EDIT_LEN} знаков`);
	}

	if (oldText === newText) {
		throw new Error('Новая надпись совпадает с текущей');
	}

	if (!force && newText !== '') {
		const lost = missingPlaceholders(oldText, newText);

		if (lost.length > 0) {
			const error = new Error(`В новом тексте пропали подстановки: ${lost.join(', ')}`);
			error.code = 'MISSING_PLACEHOLDERS';
			error.missing = lost;
			throw error;
		}
	}

	return { oldText, newText, file };
}

/**
 * Разобрать JSON из site_state['ui_text_edits'] в карту { [oldText]: { newText, file, updatedAt } }.
 */
export function parseTextOverrides(raw) {
	if (!raw) {
		return {};
	}

	let parsed = raw;

	if (typeof raw === 'string') {
		try {
			parsed = JSON.parse(raw);
		} catch {
			return {};
		}
	}

	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return {};
	}

	const result = {};

	for (const [key, entry] of Object.entries(parsed)) {
		if (!key || typeof key !== 'string') {
			continue;
		}

		if (typeof entry === 'string') {
			if (entry !== key) {
				result[key] = { newText: entry, file: '', updatedAt: 0 };
			}

			continue;
		}

		if (!entry || typeof entry !== 'object') {
			continue;
		}

		if (typeof entry.newText !== 'string') {
			continue;
		}

		const newText = entry.newText;

		if (newText === key) {
			continue;
		}

		result[key] = {
			newText,
			file: entry.file ? String(entry.file).trim() : '',
			updatedAt: Number(entry.updatedAt) || 0,
		};
	}

	return result;
}

/** Компактный словарь { oldText: newText } для передачи в браузер. */
export function overridesToMap(records) {
	const map = {};

	for (const [key, entry] of Object.entries(records ?? {})) {
		if (typeof entry?.newText === 'string' && entry.newText !== key) {
			map[key] = entry.newText;
		}
	}

	return map;
}

/**
 * Проверить, могла ли строка-шаблон с метками {0}, {1} породить показанную в DOM строку.
 * Например, шаблон «Заказов на доске: {0}» совпадёт с «Заказов на доске: 12».
 */
export function templateMatchesRendered(template, rendered) {
	const tpl = String(template ?? '');
	const text = String(rendered ?? '').trim();

	if (!tpl || !text || !/\{\d+\}/.test(tpl)) {
		return false;
	}

	// Шаблон из одних меток и знаков препинания (вроде «{0} {1}» или «{0}: {1}»)
	// совпал бы с чем угодно — требуем хотя бы 3 буквы постоянной части.
	const staticPart = tpl.replace(/\{\d+\}/g, '').replace(/[^A-Za-zА-Яа-яЁё0-9]+/g, '');

	if (staticPart.length < 3) {
		return false;
	}

	const escaped = tpl
		.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
		.replace(/\\\{\d+\\\}/g, '([\\s\\S]+?)');

	try {
		return new RegExp(`^${escaped}$`).test(text);
	} catch {
		return false;
	}
}
