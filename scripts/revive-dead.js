// Проверка и воскрешение живых паков ВК, ошибочно попавших в status = 'dead'.
//
// Зачем это нужно. Когда ВК временно отвечает 200 text/html (антибот, лимит,
// сбой хранилища), старый buryDeadLink успевал похоронить до сотни живых паков
// за ночь. Если документ на самом деле жив, запрос без следования редиректам
// (redirect: 'manual') мгновенно возвращает 302 на userapi.com, не скачивая
// сам файл.
//
// Разобранные паки (name IS NOT NULL) возвращаются сразу в status = 'ok',
// ни разу не разобранные (name IS NULL) — в status = 'new', чтобы их подхватил
// шаг parse. После воскрешения стоит прогнать copies, authors, plagiarism, recalc.
//
// Ключи: --dry       — только проверить, базу не трогать;
//        --jobs=N    — сколько потоков (по умолчанию 8);
//        --parsed    — проверять только ранее разобранные паки (name IS NOT NULL).

import { config } from '../src/config.js';
import { db } from '../src/db.js';

const args = process.argv.slice(2);
const dry = args.includes('--dry');
const onlyParsed = args.includes('--parsed');
const jobsArg = args.find(arg => arg.startsWith('--jobs='))?.split('=')[1];
const jobs = Math.max(1, Math.min(20, Number(jobsArg) || 8));

const PROBE_TIMEOUT_MS = 10_000;
const PROBE_ATTEMPTS = 2;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Проверяет, жива ли ссылка ВК на документ.
 *
 * Живой документ отвечает 302 с Location на userapi.com; удалённый — 200 text/html.
 * Тело ответа не скачивается.
 */
async function probeVkUrl(url) {
	let lastError = null;

	for (let attempt = 1; attempt <= PROBE_ATTEMPTS; attempt++) {
		try {
			const response = await fetch(url, {
				headers: { 'User-Agent': config.userAgent },
				redirect: 'manual',
				signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
			});
			const location = response.headers.get('location') || '';
			response.body?.cancel();

			if (response.status >= 300 && response.status < 400 && /userapi\.com/i.test(location)) {
				return { state: 'alive' };
			}

			if (response.status >= 500 || response.status === 429) {
				lastError = `HTTP ${response.status}`;

				if (attempt < PROBE_ATTEMPTS) {
					await sleep(1000 * attempt);
					continue;
				}

				return { state: 'error', reason: lastError };
			}

			return { state: 'dead', status: response.status };
		} catch (error) {
			lastError = error.message;

			if (attempt < PROBE_ATTEMPTS) {
				await sleep(1000 * attempt);
			}
		}
	}

	return { state: 'error', reason: lastError };
}

async function main() {
	const lastIndexed = Number(db.prepare('SELECT MAX(indexed_at) AS m FROM packages').get()?.m ?? 0);
	const ageDays = lastIndexed > 0 ? (Date.now() - lastIndexed) / 86_400_000 : Infinity;

	if (ageDays > 7) {
		console.warn(`Внимание: база не обновлялась ${Math.round(ageDays)} дн. — подписи ?hash= у ссылок ВК протухли и живые паки будут выглядеть мёртвыми. Сначала прогоните: node src/indexer.js --steps=vk`);
	}

	const rows = db.prepare(`
		SELECT id, name, file_name, url, vk_topic, vk_comment
		FROM packages
		WHERE status = 'dead' AND source_key LIKE 'doc%'
			${onlyParsed ? 'AND name IS NOT NULL' : ''}
		ORDER BY CASE WHEN name IS NOT NULL THEN 0 ELSE 1 END, id
	`).all();

	console.log(`Проверяю ${rows.length} мёртвых ВК-паков (потоков: ${jobs}${dry ? ', без записи' : ''})…`);

	const reviveOk = [];
	const reviveNew = [];
	let stillDead = 0;
	let errors = 0;
	let next = 0;
	let done = 0;

	const worker = async () => {
		while (next < rows.length) {
			const row = rows[next++];
			const result = await probeVkUrl(row.url);

			if (result.state === 'alive') {
				if (row.name) {
					reviveOk.push(row.id);
				} else {
					reviveNew.push(row.id);
				}
			} else if (result.state === 'dead') {
				stillDead++;
			} else {
				errors++;
			}

			done++;

			if (done % 200 === 0 || done === rows.length) {
				console.log(`[${done}/${rows.length}] живых: ${reviveOk.length} разобранных + ${reviveNew.length} неразобранных, `
					+ `удалённых: ${stillDead}, ошибок сети: ${errors}`);
			}
		}
	};

	await Promise.all(Array.from({ length: Math.min(jobs, rows.length) }, worker));

	console.log(`\nИтого: живых разобранных — ${reviveOk.length}, живых неразобранных — ${reviveNew.length}, `
		+ `подтверждённо удалённых — ${stillDead}, ошибок сети — ${errors}.`);

	if (dry || (reviveOk.length === 0 && reviveNew.length === 0)) {
		return;
	}

	const toOk = db.prepare("UPDATE packages SET status = 'ok', error = NULL WHERE id = ? AND status = 'dead'");
	const toNew = db.prepare("UPDATE packages SET status = 'new', error = NULL WHERE id = ? AND status = 'dead'");

	db.exec('BEGIN');

	try {
		for (const id of reviveOk) {
			toOk.run(id);
		}

		for (const id of reviveNew) {
			toNew.run(id);
		}

		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}

	console.log(`Воскрешено в базе: ${reviveOk.length} -> ok, ${reviveNew.length} -> new.`);
}

await main();
