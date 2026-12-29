// Синхронизация правок надписей и всплывающих подсказок с боевого сайта (D1)
// обратно в исходный код проекта (web/*.html, web/*.js, src/*.js).
//
// Как работает:
//   - Админ правит надпись прямо на firepacks.net → правка сразу применяется на
//     живом сайте и кладётся в site_state['ui_text_edits'] в D1.
//   - При следующей выкладке (`npm run deploy`) или вручную (`npm run texts:pull`)
//     этот скрипт забирает очередь правок из D1, безопасно применяет каждую
//     к локальному исходному коду (с проверкой синтаксиса через esbuild) и удаляет
//     успешно применённые записи из D1.
//   - Если какую-то правку не удалось сопоставить с кодом (например, это был
//     динамический текст с числом), она остаётся в D1 и печатается предупреждением.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { askDatabase, askRows } from './d1.js';
import { root } from './options.js';
import { TEXT_EDIT_LANGS, TEXT_EDITS_STATE_KEY, parseTextOverrides } from '../../src/text-edits.js';
import { applyCodeEdit } from '../../src/server/text-editor.js';

const sqlString = value => `'${String(value).replace(/'/g, "''")}'`;

function readI18nModule(filePath) {
	if (!fs.existsSync(filePath)) {
		return null;
	}
	const source = fs.readFileSync(filePath, 'utf8');
	const start = source.indexOf('export default ');
	if (start < 0) {
		return null;
	}
	const json = source
		.slice(start + 'export default '.length)
		.trim()
		.replace(/;$/, '')
		.replace(/,\s*([}\]])/g, '$1');
	return JSON.parse(json);
}

function writeI18nModule(filePath, value) {
	const head = '// Словарь: русская строка → перевод. Собрано scripts/i18n.js;\n'
		+ '// править руками можно — сборщик трогает только те строки, которых здесь нет.\n\n';
	fs.writeFileSync(filePath, `${head}export default ${JSON.stringify(value, null, '\t')};\n`, 'utf8');
}

/**
 * Перенести ночные переводы ручных правок (entry.i18n) в локальные словари src/i18n/*.js,
 * чтобы после выгрузки правок в исходный код переводы сразу попадали в сборку.
 */
function mergeTextEditTranslations(appliedEntries) {
	const dictDir = path.join(root, 'src', 'i18n');
	if (!fs.existsSync(dictDir) || appliedEntries.length === 0) {
		return 0;
	}

	let merged = 0;

	for (const lang of TEXT_EDIT_LANGS) {
		const filePath = path.join(dictDir, `${lang}.js`);
		const dict = readI18nModule(filePath);
		if (!dict || typeof dict !== 'object') {
			continue;
		}

		let changed = false;

		for (const entry of appliedEntries) {
			const text = entry?.newText;
			const tr = entry?.i18n?.[lang];
			if (text && tr && dict[text] !== tr) {
				dict[text] = tr;
				changed = true;
				merged++;
			}
		}

		if (changed) {
			const sorted = {};
			for (const key of Object.keys(dict).sort((a, b) => a.localeCompare(b, 'ru'))) {
				sorted[key] = dict[key];
			}
			writeI18nModule(filePath, sorted);
		}
	}

	return merged;
}

/**
 * Забрать отложенные правки текстов из D1 и вписать их в исходники проекта.
 * Возвращает { applied, skipped }.
 */
export async function pullTextEdits() {
	let rows;

	try {
		rows = await askRows(`SELECT value FROM site_state WHERE key = ${sqlString(TEXT_EDITS_STATE_KEY)}`);
	} catch (error) {
		console.log(`Правки текстов наверху прочитать не вышло (${error.message}). Пропускаю.`);
		return { applied: 0, skipped: 0 };
	}

	const records = parseTextOverrides(rows?.[0]?.value);
	const entries = Object.entries(records);

	if (entries.length === 0) {
		return { applied: 0, skipped: 0 };
	}

	console.log(`Отложенных правок текстов в D1: ${entries.length}. Применяю к исходному коду…`);

	const remaining = {};
	const appliedEntries = [];
	let applied = 0;
	let skipped = 0;

	for (const [oldText, entry] of entries) {
		try {
			const res = applyCodeEdit(
				{
					oldText,
					newText: entry.newText,
					file: entry.file || '',
					force: true,
					allowEmpty: entry.newText === '',
				},
				{ root, recordUndo: false },
			);
			applied++;
			appliedEntries.push(entry);
			const where = res.modifiedFiles.map(f => `${f.file} (${f.count})`).join(', ');
			console.log(`  ✓ «${oldText.slice(0, 50)}» → «${entry.newText.slice(0, 50)}» [${where}]`);
		} catch (error) {
			skipped++;
			remaining[oldText] = entry;
			console.warn(`  ! Не удалось вписать «${oldText.slice(0, 50)}»: ${error.message}`);
		}
	}

	if (applied > 0) {
		const merged = mergeTextEditTranslations(appliedEntries);
		if (merged > 0) {
			console.log(`Перенесено ночных переводов в src/i18n/*.js: ${merged}.`);
		}

		const remainKeys = Object.keys(remaining);
		const sql = remainKeys.length === 0
			? `DELETE FROM site_state WHERE key = ${sqlString(TEXT_EDITS_STATE_KEY)}`
			: `INSERT OR REPLACE INTO site_state (key, value, updated_at) VALUES (${sqlString(TEXT_EDITS_STATE_KEY)}, ${sqlString(JSON.stringify(remaining))}, ${Date.now()})`;

		const err = await askDatabase(sql);

		if (err) {
			console.warn(`Не удалось очистить применённые правки в D1 (${err}) — они уже вписаны в код.`);
		} else {
			console.log(`Вписано в исходный код: ${applied}${skipped > 0 ? `, осталось в D1: ${skipped}` : ', очередь в D1 очищена'}.`);
		}
	}

	return { applied, skipped };
}

// Прямой запуск: `npm run texts:pull`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	await pullTextEdits();
}
