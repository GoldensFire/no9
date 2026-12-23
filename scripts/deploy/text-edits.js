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

import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { askDatabase, askRows } from './d1.js';
import { root } from './options.js';
import { TEXT_EDITS_STATE_KEY, parseTextOverrides } from '../../src/text-edits.js';
import { applyCodeEdit } from '../../src/server/text-editor.js';

const sqlString = value => `'${String(value).replace(/'/g, "''")}'`;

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
			const where = res.modifiedFiles.map(f => `${f.file} (${f.count})`).join(', ');
			console.log(`  ✓ «${oldText.slice(0, 50)}» → «${entry.newText.slice(0, 50)}» [${where}]`);
		} catch (error) {
			skipped++;
			remaining[oldText] = entry;
			console.warn(`  ! Не удалось вписать «${oldText.slice(0, 50)}»: ${error.message}`);
		}
	}

	if (applied > 0) {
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
