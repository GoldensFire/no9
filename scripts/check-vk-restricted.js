// Быстрая проверка прямых ссылок ВК на «скрытость» (200 HTML «Файл недоступен
// или удалён» вместо 302 на userapi.com, хотя сам пост и .siq в обсуждении живы).
//
// Работает с redirect: 'manual' — .siq не скачивается (0 трафика медиафайлов).
// Записывает найденные pack_key в таблицу pack_vk_restricted и очищает те, у кого
// прямая ссылка снова начала отдавать 302.
//
// Использование:
//   node --no-warnings scripts/check-vk-restricted.js
//   node --no-warnings scripts/check-vk-restricted.js --packs=2120,100
//   node --no-warnings scripts/check-vk-restricted.js --concurrency=12 --dry

import { DatabaseSync } from 'node:sqlite';
import { config } from '../src/config.js';
import { packKey } from '../src/keys.js';

function parseArgs(argv) {
	const opts = {
		dbPath: config.dbPath,
		packs: null,
		concurrency: 10,
		limit: 0,
		dry: false,
	};

	for (const arg of argv) {
		if (arg === '--dry') opts.dry = true;
		else if (arg.startsWith('--db=')) opts.dbPath = arg.slice(5).trim();
		else if (arg.startsWith('--packs=')) {
			opts.packs = arg.slice(8).split(/[,\s]+/).map(Number).filter(n => Number.isInteger(n) && n > 0);
		} else if (arg.startsWith('--concurrency=')) {
			opts.concurrency = Math.max(1, Math.min(25, Math.trunc(Number(arg.slice(14)) || 10)));
		} else if (arg.startsWith('--limit=')) {
			opts.limit = Math.max(0, Math.trunc(Number(arg.slice(8)) || 0));
		}
	}

	return opts;
}

async function probeVkDirect(url) {
	try {
		const res = await fetch(url, {
			method: 'GET',
			redirect: 'manual',
			headers: {
				'User-Agent': config.userAgent,
				'Accept-Language': 'ru-RU,ru;q=0.9',
			},
			signal: AbortSignal.timeout(12_000),
		});

		if (res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308) {
			const loc = String(res.headers.get('location') ?? '');
			if (/userapi\.com|vkuser|mycdn\.me/i.test(loc)) {
				return { state: 'ok' };
			}
			// Редирект на логин или ошибку ВК
			if (/login|error/i.test(loc)) {
				return { state: 'restricted', reason: `редирект ВК: ${loc.slice(0, 80)}` };
			}
			return { state: 'ok' };
		}

		const ct = String(res.headers.get('content-type') ?? '').toLowerCase();
		if (res.status === 200 && ct.includes('text/html')) {
			const buf = Buffer.from(await res.arrayBuffer());
			const charset = ct.includes('1251') ? 'windows-1251' : 'utf-8';
			const text = new TextDecoder(charset).decode(buf);
			if (/Файл недоступен или удалён|This file is unavailable|Ошибка\s*\|\s*ВКонтакте|Error\s*\|\s*VK/i.test(text)) {
				return { state: 'restricted', reason: 'ВК закрыл прямую ссылку — скачайте файл из поста' };
			}
			return { state: 'unknown', reason: 'HTML без явной ошибки' };
		}

		if (res.status === 429 || res.status >= 500) {
			return { state: 'retry', reason: `HTTP ${res.status}` };
		}

		return { state: 'unknown', reason: `HTTP ${res.status}` };
	} catch (err) {
		return { state: 'retry', reason: err?.message || 'таймаут' };
	}
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	const db = new DatabaseSync(opts.dbPath);
	db.exec('PRAGMA busy_timeout = 15000');
	db.exec(`
		CREATE TABLE IF NOT EXISTS pack_vk_restricted (
			pack_key TEXT PRIMARY KEY,
			checked_at INTEGER NOT NULL,
			reason TEXT
		)
	`);

	let sql = `
		SELECT id, source_key, url, name, vk_topic, vk_comment, vk_author
		FROM packages
		WHERE status = 'ok'
			AND url LIKE 'https://vk.com/doc%'
			AND vk_topic IS NOT NULL AND vk_topic <> ''
			AND vk_comment IS NOT NULL
	`;
	const params = [];

	if (opts.packs && opts.packs.length > 0) {
		sql += ` AND id IN (${opts.packs.map(() => '?').join(', ')})`;
		params.push(...opts.packs);
	}

	sql += ' ORDER BY id DESC';
	if (opts.limit > 0) {
		sql += ` LIMIT ${opts.limit}`;
	}

	const rows = db.prepare(sql).all(...params);
	const existingKeys = new Set(
		db.prepare('SELECT pack_key FROM pack_vk_restricted').all().map(r => String(r.pack_key)),
	);

	console.log(`[vk-restricted] Проверка ${rows.length} живых ВК-паков (потоков: ${opts.concurrency}, уже помечено: ${existingKeys.size})…`);

	const started = Date.now();
	const upsert = db.prepare(`
		INSERT INTO pack_vk_restricted (pack_key, checked_at, reason)
		VALUES (?, ?, ?)
		ON CONFLICT(pack_key) DO UPDATE SET
			checked_at = excluded.checked_at,
			reason = excluded.reason
	`);
	const remove = db.prepare('DELETE FROM pack_vk_restricted WHERE pack_key = ?');

	let idx = 0;
	let checked = 0;
	let okCount = 0;
	let restrictedCount = 0;
	let added = 0;
	let cleared = 0;
	let skipped = 0;
	const restrictedSamples = [];

	async function worker() {
		while (true) {
			const i = idx++;
			if (i >= rows.length) return;
			const row = rows[i];
			const key = packKey(row);

			let res = await probeVkDirect(row.url);
			if (res.state === 'retry') {
				await new Promise(r => setTimeout(r, 1500));
				res = await probeVkDirect(row.url);
			}

			checked++;
			const now = Date.now();

			if (res.state === 'ok') {
				okCount++;
				if (existingKeys.has(key)) {
					cleared++;
					if (!opts.dry) remove.run(key);
				}
			} else if (res.state === 'restricted') {
				restrictedCount++;
				if (!existingKeys.has(key)) {
					added++;
					if (restrictedSamples.length < 30) {
						restrictedSamples.push(`#${row.id} ${row.name || row.source_key} (${row.vk_author || '?'})`);
					}
				}
				if (!opts.dry) upsert.run(key, now, res.reason);
			} else {
				skipped++;
			}

			if (checked % 1000 === 0 || checked === rows.length) {
				const sec = ((Date.now() - started) / 1000).toFixed(1);
				console.log(`[vk-restricted] ${checked}/${rows.length} (${sec}с): ok=${okCount}, restricted=${restrictedCount} (+${added}/-${cleared}), skip=${skipped}`);
			}
		}
	}

	await Promise.all(Array.from({ length: opts.concurrency }, () => worker()));

	const totalNow = opts.dry
		? existingKeys.size + added - cleared
		: db.prepare('SELECT COUNT(*) AS n FROM pack_vk_restricted').get().n;

	console.log(`[vk-restricted] Готово за ${((Date.now() - started) / 1000).toFixed(1)}с: проверено=${checked}, ok=${okCount}, restricted=${restrictedCount}, добавлено=${added}, снято=${cleared}, пропущено=${skipped}, всего в таблице=${totalNow}`);

	if (restrictedSamples.length > 0) {
		console.log('[vk-restricted] Новые помеченные (первые 30):');
		for (const s of restrictedSamples) {
			console.log(`  - ${s}`);
		}
	}
}

await main();
