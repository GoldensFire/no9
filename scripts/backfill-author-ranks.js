// Одноразовый бэкфилл и утилита снятия ежемесячных снимков рейтинга авторов
// (таблица author_rank_snapshots).
//
// Умеет:
//   - читать .db и сжатые бэкапы .db.zst (распаковывая во временный файл);
//   - автоматически определять дату снимка из имени файла (firepacks-YYYY-MM-DD.db.zst)
//     или по максимальной дате статистики/индексации внутри БД;
//   - оставлять по умолчанию один (самый ранний) снимок на календарный месяц
//     (--monthly, либо --all-days для всех дат);
//   - экспортировать извлечённые снимки в компактный JSON (--export=file.json)
//     и импортировать их в боевую БД на VPS (--import=file.json --db=/path/to/firepacks.db).
//
// Примеры:
//   node scripts/backfill-author-ranks.js --files=data/sibase.db --export=rank-2026-12-11.json
//   node scripts/backfill-author-ranks.js --db=/var/lib/firepacks/db/firepacks.db --import=rank-2026-12-11.json
//   node scripts/backfill-author-ranks.js --db=/var/lib/firepacks/db/firepacks.db --backups-dir=/var/lib/firepacks/backups

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

import { config } from '../src/config.js';
import { PACK_KEY_SQL } from '../src/keys.js';
import { isPurePlaceholderCanonKey } from '../src/author-disambig.js';
import {
	AUTHOR_RANK_SNAPSHOTS_TABLE_SQL,
	utcDayString, monthStartOf, nextMonthStartOf, shiftUtcDay, encodeRankSnapshot,
} from '../src/author-rank.js';

const RETENTION_DAYS = 730;

/** Считать рейтинг всех авторов из открытой SQLite и закодировать в TSV. */
export function computeSnapshotFromDb(sourceDb) {
	const overrides = new Map();
	try {
		const rows = sourceDb.prepare(
			"SELECT source_key, display_name FROM author_rules WHERE kind = 'override' AND display_name IS NOT NULL AND display_name <> ''",
		).all();
		for (const r of rows) {
			overrides.set(String(r.source_key), String(r.display_name));
		}
	} catch {
		// Таблицы author_rules в старом снимке может не быть
	}

	const rows = sourceDb.prepare(`
		WITH picked AS (
			SELECT ${PACK_KEY_SQL} AS pack_key, MIN(p.id) AS id
			FROM packages p WHERE p.status = 'ok'
			GROUP BY pack_key
		), twins AS (
			SELECT match_key, COUNT(*) AS n FROM packages
			WHERE status = 'ok' AND match_key IS NOT NULL
			GROUP BY match_key
		), pa AS (
			SELECT package_id, canon_key, MIN(canon_name) AS canon_name
			FROM pack_authors
			GROUP BY package_id, canon_key
		)
		SELECT a.canon_key AS key, MIN(a.canon_name) AS name,
			COUNT(*) AS packs,
			CAST(ROUND(SUM(COALESCE(s.started_games, 0) * 1.0 / MAX(COALESCE(t.n, 1), 1))) AS INTEGER) AS games
		FROM picked
		JOIN pa a ON a.package_id = picked.id
		JOIN packages p ON p.id = picked.id
		LEFT JOIN stats s ON s.package_id = picked.id
		LEFT JOIN twins t ON t.match_key = p.match_key
		GROUP BY a.canon_key
	`).all();

	const visible = rows
		.filter(row => !isPurePlaceholderCanonKey(row.key))
		.map(row => ({
			key: row.key,
			name: overrides.get(row.key) || row.name,
			packs: Number(row.packs ?? 0),
			games: Number(row.games ?? 0),
		}));

	return encodeRankSnapshot(visible);
}

/** Определить UTC-дату снимка (YYYY-MM-DD) по имени файла или данным внутри БД. */
export function inferSnapshotDay(filePath, sourceDb) {
	const base = path.basename(filePath);
	const match = /(\d{4}-\d{2}-\d{2})/.exec(base);
	if (match) {
		return match[1];
	}

	try {
		const row = sourceDb.prepare(`
			SELECT
				(SELECT MAX(updated_at) FROM stats) AS max_stats,
				(SELECT MAX(indexed_at) FROM packages) AS max_idx,
				(SELECT MAX(vk_ts) FROM packages) AS max_vk
		`).get();
		const ts = Math.max(
			Number(row?.max_stats ?? 0),
			Number(row?.max_idx ?? 0),
			Number(row?.max_vk ?? 0),
		);
		if (ts > 0) {
			return utcDayString(new Date(ts));
		}
	} catch {
		// Фолбэк на mtime файла
	}

	return utcDayString(fs.statSync(filePath).mtime);
}

/**
 * Снять ежемесячный снимок в локальной/VPS SQLite (используется из scripts/nightly.js).
 * При monthly = true пропускает запись, если за текущий UTC-месяц снимок уже есть.
 */
export function captureMonthlySnapshotSync(dbPath = config.dbPath, { day = null, monthly = true, force = false } = {}) {
	const targetDay = day || utcDayString(new Date());
	const db = new DatabaseSync(dbPath);
	try {
		db.exec('PRAGMA busy_timeout = 10000;');
		db.exec(AUTHOR_RANK_SNAPSHOTS_TABLE_SQL);

		if (monthly && !force) {
			const existing = db.prepare(`
				SELECT day FROM author_rank_snapshots
				WHERE period = 'all' AND day >= ? AND day < ?
				LIMIT 1
			`).get(monthStartOf(targetDay), nextMonthStartOf(targetDay));
			if (existing?.day) {
				return { skipped: true, day: String(existing.day) };
			}
		}

		const snapshot = computeSnapshotFromDb(db);
		const sql = force
			? 'INSERT OR REPLACE INTO author_rank_snapshots (day, period, total, data, created_at) VALUES (?, ?, ?, ?, ?)'
			: 'INSERT OR IGNORE INTO author_rank_snapshots (day, period, total, data, created_at) VALUES (?, ?, ?, ?, ?)';
		db.prepare(sql).run(targetDay, 'all', snapshot.total, snapshot.data, Date.now());

		const cutoff = shiftUtcDay(targetDay, -RETENTION_DAYS);
		db.prepare("DELETE FROM author_rank_snapshots WHERE period = 'all' AND day < ?").run(cutoff);

		return { skipped: false, day: targetDay, total: snapshot.total };
	} finally {
		db.close();
	}
}

/** Извлечь снимок из одного файла (.db или .db.zst). */
function extractFromFile(filePath) {
	let tempPath = null;
	let openPath = filePath;

	if (filePath.endsWith('.zst')) {
		tempPath = path.join(os.tmpdir(), `firepacks-rank-${process.pid}-${Date.now()}.db`);
		const res = spawnSync('zstd', ['-d', '-f', '-q', filePath, '-o', tempPath], { stdio: 'inherit' });
		if (res.status !== 0 || !fs.existsSync(tempPath)) {
			throw new Error(`Не удалось распаковать ${filePath} через zstd (код ${res.status})`);
		}
		openPath = tempPath;
	}

	try {
		const sourceDb = new DatabaseSync(openPath, { readOnly: true });
		try {
			const day = inferSnapshotDay(filePath, sourceDb);
			const snapshot = computeSnapshotFromDb(sourceDb);
			return {
				day,
				period: 'all',
				total: snapshot.total,
				data: snapshot.data,
				source: path.basename(filePath),
			};
		} finally {
			sourceDb.close();
		}
	} finally {
		if (tempPath) {
			fs.rmSync(tempPath, { force: true });
		}
	}
}

function writeSnapshotsToDb(dbPath, snapshots, { force = false } = {}) {
	const db = new DatabaseSync(dbPath);
	try {
		db.exec('PRAGMA busy_timeout = 10000;');
		db.exec(AUTHOR_RANK_SNAPSHOTS_TABLE_SQL);
		const sql = force
			? 'INSERT OR REPLACE INTO author_rank_snapshots (day, period, total, data, created_at) VALUES (?, ?, ?, ?, ?)'
			: 'INSERT OR IGNORE INTO author_rank_snapshots (day, period, total, data, created_at) VALUES (?, ?, ?, ?, ?)';
		const stmt = db.prepare(sql);
		const now = Date.now();
		let written = 0;

		for (const snap of snapshots) {
			const info = stmt.run(snap.day, snap.period || 'all', snap.total, snap.data, now);
			if (info.changes > 0) written++;
			console.log(`  ${snap.day}: ${snap.total} авт. (${(snap.data.length / 1024).toFixed(1)} КБ) — ${info.changes > 0 ? 'записано' : 'уже есть'}`);
		}
		return written;
	} finally {
		db.close();
	}
}

function parseCli() {
	const args = process.argv.slice(2);
	const opts = {
		dbPath: config.dbPath,
		backupsDir: null,
		files: [],
		exportPath: null,
		importPath: null,
		monthly: !args.includes('--all-days'),
		force: args.includes('--force'),
	};

	for (const arg of args) {
		if (arg.startsWith('--db=')) {
			opts.dbPath = arg.slice(5);
		} else if (arg.startsWith('--backups-dir=')) {
			opts.backupsDir = arg.slice(14);
		} else if (arg.startsWith('--files=')) {
			opts.files.push(...arg.slice(8).split(',').map(s => s.trim()).filter(Boolean));
		} else if (arg.startsWith('--export=')) {
			opts.exportPath = arg.slice(9);
		} else if (arg.startsWith('--import=')) {
			opts.importPath = arg.slice(9);
		} else if (!arg.startsWith('--')) {
			opts.files.push(arg);
		}
	}

	return opts;
}

function runCli() {
	const opts = parseCli();

	if (opts.importPath) {
		const raw = JSON.parse(fs.readFileSync(opts.importPath, 'utf8'));
		const list = Array.isArray(raw) ? raw : [raw];
		console.log(`Импорт ${list.length} снимк(ов) из ${opts.importPath} в ${opts.dbPath}:`);
		const written = writeSnapshotsToDb(opts.dbPath, list, { force: opts.force });
		console.log(`Готово: записано ${written} из ${list.length}.`);
		return;
	}

	const inputFiles = [...opts.files];
	if (opts.backupsDir) {
		const found = fs.readdirSync(opts.backupsDir)
			.filter(name => /^firepacks-\d{4}-\d{2}-\d{2}.*\.db(?:\.zst)?$/.test(name))
			.sort()
			.map(name => path.join(opts.backupsDir, name));
		inputFiles.push(...found);
	}

	if (inputFiles.length === 0) {
		console.error('Укажите источники: --files=data/sibase.db, --backups-dir=/var/lib/firepacks/backups или --import=file.json');
		process.exit(1);
	}

	const extracted = [];
	for (const file of inputFiles) {
		const t0 = Date.now();
		const snap = extractFromFile(file);
		console.log(`Извлечено ${snap.source} → ${snap.day} (${snap.total} авт., ${(snap.data.length / 1024).toFixed(1)} КБ, ${Date.now() - t0} мс)`);
		extracted.push(snap);
	}

	extracted.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));

	// По умолчанию оставляем самый ранний снимок каждого календарного месяца
	let selected = extracted;
	if (opts.monthly) {
		const byMonth = new Map();
		for (const snap of extracted) {
			const ym = snap.day.slice(0, 7);
			if (!byMonth.has(ym)) {
				byMonth.set(ym, snap);
			}
		}
		selected = [...byMonth.values()];
		if (selected.length !== extracted.length) {
			console.log(`Режим --monthly: оставлен самый ранний снимок на месяц (${selected.map(s => s.day).join(', ')}).`);
		}
	}

	if (opts.exportPath) {
		fs.writeFileSync(opts.exportPath, JSON.stringify(selected));
		console.log(`Экспортировано в ${opts.exportPath} (${(fs.statSync(opts.exportPath).size / 1024).toFixed(1)} КБ).`);
		return;
	}

	console.log(`Запись в ${opts.dbPath}:`);
	const written = writeSnapshotsToDb(opts.dbPath, selected, { force: opts.force });
	console.log(`Готово: записано ${written} из ${selected.length}.`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
	runCli();
}
