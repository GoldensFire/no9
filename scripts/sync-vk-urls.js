// Быстрая синхронизация свежих ссылок ВК (?hash=...) с боевого VPS в локальную data/sibase.db.
//
// Зачем нужно:
//   Подпись `?hash=...` у ссылок ВК живёт 1–2 недели. Боевой VPS обновляет все 11+ тыс.
//   ссылок каждую ночь в 01:00 UTC, а старая полка GitHub (`state.tgz`) и локальная
//   `data/sibase.db` со временем протухают. Без этого шага GitHub Actions `moderation.yml`
//   получал сотни ложных `DeadLinkError` на каждом ВК-паке.
//
// Один запрос к `/_internal/db/query` занимает ~1–2 секунды и обновляет все живые ссылки ВК.

import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../src/config.js';
import { hasVpsConfig, VPS_ENV } from './deploy/wrangler.js';

async function main() {
	if (!fs.existsSync(config.dbPath)) {
		console.log(`[sync-vk-urls] база ${config.dbPath} не найдена — пропускаю.`);
		return;
	}

	if (!hasVpsConfig()) {
		console.log('[sync-vk-urls] нет VPS_URL / VPS_INTERNAL_TOKEN — пропускаю.');
		return;
	}

	const started = Date.now();
	const response = await fetch(`${VPS_ENV.VPS_URL}/_internal/db/query`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${VPS_ENV.VPS_INTERNAL_TOKEN}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			sql: "SELECT id, url, file_ts FROM packages WHERE status = 'ok' AND url LIKE 'https://vk.%'",
			params: [],
		}),
		signal: AbortSignal.timeout(60_000),
	});

	if (!response.ok) {
		throw new Error(`VPS ответил HTTP ${response.status}`);
	}

	const data = await response.json();
	const rows = data?.result?.[0]?.results ?? [];

	if (!Array.isArray(rows) || rows.length === 0) {
		console.log('[sync-vk-urls] VPS вернул 0 строк — база не менялась.');
		return;
	}

	const db = new DatabaseSync(config.dbPath);
	let updated = 0;

	try {
		const stmt = db.prepare(`
			UPDATE packages
			SET url = ?, file_ts = COALESCE(?, file_ts)
			WHERE id = ? AND url <> ?
		`);

		db.exec('BEGIN IMMEDIATE');
		try {
			for (const row of rows) {
				if (!row?.id || !row?.url) continue;
				const res = stmt.run(row.url, row.file_ts ?? null, row.id, row.url);
				if (res.changes > 0) updated++;
			}
			db.exec('COMMIT');
		} catch (error) {
			db.exec('ROLLBACK');
			throw error;
		}
	} finally {
		db.close();
	}

	const sec = ((Date.now() - started) / 1000).toFixed(1);
	console.log(`[sync-vk-urls] проверено ${rows.length} ссылок с VPS, обновлено ${updated} за ${sec}с.`);
}

main().catch(error => {
	console.error(`[sync-vk-urls] ошибка: ${error?.message ?? error}`);
	process.exit(1);
});
