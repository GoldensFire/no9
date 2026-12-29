// Ночной перевод ручных правок надписей интерфейса (site_state['ui_text_edits']).
//
// Когда хозяин сайта вручную меняет подпись через встроенный редактор текстов
// (web/admin-text-edit.js), правка сразу сохраняется на русском в таблице
// site_state под ключом ui_text_edits. Ночной обход (scripts/nightly.js) вызывает
// этот скрипт, чтобы перевести новые надписи на en / uk / kk через Gemini
// и положить переводы прямо в entry.i18n — тогда нерусские версии сайта начинают
// показывать переведённую правку сразу после ночи, а при ближайшем `npm run deploy`
// эти же переводы переносятся в словари src/i18n/{en,uk,kk}.js.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { config } from '../../src/config.js';
import { ask, hasGemini, useModel } from '../../src/gemini/api.js';
import {
	TEXT_EDIT_LANGS,
	TEXT_EDITS_STATE_KEY,
	extractPlaceholders,
	parseTextOverrides,
} from '../../src/text-edits.js';

const FOR_MODEL = {
	en: 'английский',
	uk: 'украинский',
	kk: 'казахский (кириллицей, как пишут в Казахстане)',
};

const TRANSLATE_SCHEMA = {
	type: 'OBJECT',
	properties: { r: { type: 'ARRAY', items: { type: 'STRING' } } },
	required: ['r'],
};

const BATCH = 30;

function keepEdges(source, translated) {
	const lead = /^\s*/.exec(source)[0];
	const tail = /\s*$/.exec(source)[0];
	const body = String(translated ?? '').trim();
	const needsSpace = lead === '' && /^[,;:]/.test(source) && !/^[,.;:!?)»"']/.test(body);
	return (needsSpace ? ' ' : lead) + body + tail;
}

const placeholderSig = text => extractPlaceholders(text).join(',');

async function askTranslateLines(lines, language) {
	const numbered = lines.map((line, index) => `${index + 1}. ${line}`).join('\n');

	const prompt = `Ты переводишь интерфейс сайта-библиотеки паков вопросов для игры `
		+ `«Своя игра» (SIGame) с русского на ${language}.\n\n`
		+ `Правила:\n`
		+ `1. Верни ровно ${lines.length} строк в поле r — по одной на каждую строку запроса, в том же порядке.\n`
		+ `2. Ничего не объясняй, не нумеруй ответ и не объединяй строки.\n`
		+ `3. Метки вида {0}, {1}, {2} — это места, куда сайт подставит числа и названия. `
		+ `Сохрани их все до единой; порядок меняй, если так требует язык перевода.\n`
		+ `4. Не переводи имена: SIGame, «Своя игра» (переводи как принятое в языке название игры-викторины `
		+ `или оставь Svoya Igra), FirePacks, Discord, Gemini, VK, .siq, имена файлов и адреса.\n`
		+ `5. Сохраняй знаки в начале и конце строки, включая пробелы, точки, тире и многоточия.\n`
		+ `6. Это подписи кнопок, заголовки и подсказки. Переводи коротко и по-человечески.\n`
		+ `7. Слово «пак» — это файл с вопросами для игры (pack / пак / пакет вопросов).\n\n`
		+ `Строки:\n${numbered}`;

	const { value } = await ask(prompt, TRANSLATE_SCHEMA);
	const result = value?.r;

	if (!Array.isArray(result) || result.length !== lines.length) {
		return null;
	}

	return result.map(line => String(line ?? '').trim());
}

async function translateBatch(lines, language, depth = 0) {
	const answer = await askTranslateLines(lines, language).catch(() => null);

	const good = answer && answer.every((line, index) =>
		line !== '' && placeholderSig(line) === placeholderSig(lines[index]));

	if (good) {
		return answer;
	}

	if (lines.length === 1 || depth > 5) {
		return lines.map(() => null);
	}

	const mid = Math.ceil(lines.length / 2);
	return [
		...await translateBatch(lines.slice(0, mid), language, depth + 1),
		...await translateBatch(lines.slice(mid), language, depth + 1),
	];
}

/**
 * Найти в site_state['ui_text_edits'] ручные правки без переводов и перевести их
 * на en, uk, kk через Gemini, сохраняя результат обратно в site_state.
 *
 * @param {string} [dbPath] путь к SQLite-базе (по умолчанию config.dbPath)
 * @returns {Promise<{pending: number, translated: number, skipped: boolean}>}
 */
export async function translatePendingTextEdits(dbPath = config.dbPath) {
	if (!dbPath || !fs.existsSync(dbPath)) {
		return { pending: 0, translated: 0, skipped: true };
	}

	const db = new DatabaseSync(dbPath);
	db.exec('PRAGMA busy_timeout = 10000');

	try {
		let row = null;
		try {
			row = db.prepare('SELECT value FROM site_state WHERE key = ?')
				.get(TEXT_EDITS_STATE_KEY);
		} catch {
			return { pending: 0, translated: 0, skipped: true };
		}

		const records = parseTextOverrides(row?.value);
		const entries = Object.entries(records);

		if (entries.length === 0) {
			return { pending: 0, translated: 0, skipped: false };
		}

		const missingByLang = new Map();
		let pendingTotal = 0;

		for (const lang of TEXT_EDIT_LANGS) {
			const todo = [];
			for (const [oldText, entry] of entries) {
				if (!entry.newText || !entry.newText.trim()) {
					continue;
				}
				if (entry.i18n?.[lang]) {
					continue;
				}
				todo.push([oldText, entry]);
			}
			if (todo.length > 0) {
				missingByLang.set(lang, todo);
				pendingTotal += todo.length;
			}
		}

		if (pendingTotal === 0) {
			return { pending: 0, translated: 0, skipped: false };
		}

		if (!hasGemini()) {
			return { pending: pendingTotal, translated: 0, skipped: true };
		}

		useModel(config.geminiModel);

		let translatedCount = 0;

		for (const [lang, todo] of missingByLang) {
			const uniqueTexts = [...new Set(todo.map(([, entry]) => entry.newText))];
			const translatedMap = new Map();

			for (let i = 0; i < uniqueTexts.length; i += BATCH) {
				const slice = uniqueTexts.slice(i, i + BATCH);
				const out = await translateBatch(slice, FOR_MODEL[lang]);
				slice.forEach((srcText, idx) => {
					if (out[idx]) {
						translatedMap.set(srcText, keepEdges(srcText, out[idx]));
					}
				});
			}

			for (const [, entry] of todo) {
				const translated = translatedMap.get(entry.newText);
				if (translated) {
					if (!entry.i18n) {
						entry.i18n = {};
					}
					entry.i18n[lang] = translated;
					translatedCount++;
				}
			}
		}

		if (translatedCount > 0) {
			db.prepare('INSERT OR REPLACE INTO site_state (key, value, updated_at) VALUES (?, ?, ?)')
				.run(TEXT_EDITS_STATE_KEY, JSON.stringify(records), Date.now());
		}

		return { pending: pendingTotal, translated: translatedCount, skipped: false };
	} finally {
		db.close();
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const res = await translatePendingTextEdits();
	console.log(`[text-edits-i18n] ожидало: ${res.pending}, переведено: ${res.translated}${res.skipped ? ' (пропущено)' : ''}`);
}
