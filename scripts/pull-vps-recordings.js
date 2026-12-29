// Забор готовых транзитных записей (.mp4 + .json) с VPS на домашний ПК.
//
//   node scripts/pull-vps-recordings.js                 скачать в data/recordings (с вопросом об удалении)
//   node scripts/pull-vps-recordings.js --delete        скачать и сразу удалить проверенные файлы с VPS
//   node scripts/pull-vps-recordings.js --keep          скачать и оставить файлы на VPS
//   node scripts/pull-vps-recordings.js --out=D:\Recs   своя папка сохранения

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(process.argv.slice(2).map(s => {
	const m = /^--([^=]+)(?:=(.*))?$/.exec(s);
	return m ? [m[1], m[2] ?? true] : [s, true];
}));

const SSH_HOST = String(args.host || process.env.VPS_SSH_HOST || 'firepacks-vps');
const REMOTE_DIR = String(args['remote-dir'] || '/var/lib/firepacks/recordings').replace(/\/+$/, '');
const LOCAL_DIR = path.resolve(root, args.out ? String(args.out) : (process.env.LIVE_RECORD_DIR || path.join('data', 'recordings')));
const AUTO_DELETE = Boolean(args.delete);
const KEEP_REMOTE = Boolean(args.keep);

function formatSize(bytes) {
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} КБ`;
	if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} МБ`;
	return `${(bytes / 1024 ** 3).toFixed(2)} ГБ`;
}

function askYesNo(question) {
	return new Promise(resolve => {
		const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
		rl.question(question, answer => {
			rl.close();
			resolve(/^[yд]/i.test(String(answer || '').trim()));
		});
	});
}

function listRemoteFiles() {
	const cmd = `if [ -d '${REMOTE_DIR}' ]; then find '${REMOTE_DIR}' -maxdepth 1 -type f \\( -name '*.mp4' -o -name '*.json' \\) -printf '%s\\t%f\\n' | sort; fi`;
	const res = spawnSync('ssh', [SSH_HOST, cmd], { encoding: 'utf8' });
	if (res.status !== 0) {
		throw new Error(res.stderr?.trim() || `SSH-подключение к ${SSH_HOST} завершилось с кодом ${res.status}`);
	}
	return res.stdout
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(Boolean)
		.map(line => {
			const tab = line.indexOf('\t');
			return { size: Number(line.slice(0, tab)), name: line.slice(tab + 1) };
		})
		.filter(f => f.name && Number.isFinite(f.size));
}

async function main() {
	console.log(`Проверяю готовые записи на ${SSH_HOST}:${REMOTE_DIR}…`);
	const files = listRemoteFiles();
	const videos = files.filter(f => f.name.endsWith('.mp4'));
	if (videos.length === 0) {
		console.log('Готовых .mp4 записей на VPS пока нет.');
		return;
	}

	const totalBytes = files.reduce((s, f) => s + f.size, 0);
	console.log(`Найдено видео: ${videos.length} шт. (всего файлов: ${files.length}, ${formatSize(totalBytes)}):`);
	for (const v of videos) {
		console.log(`  • ${v.name} (${formatSize(v.size)})`);
	}

	fs.mkdirSync(LOCAL_DIR, { recursive: true });
	const verified = [];

	for (const file of files) {
		const localPath = path.join(LOCAL_DIR, file.name);
		if (fs.existsSync(localPath) && fs.statSync(localPath).size === file.size) {
			console.log(`  ✓ Уже скачано: ${file.name}`);
			verified.push(file);
			continue;
		}
		console.log(`  ↓ Скачиваю: ${file.name} (${formatSize(file.size)})…`);
		const cp = spawnSync('scp', [`${SSH_HOST}:${REMOTE_DIR}/${file.name}`, localPath], { stdio: 'inherit' });
		if (cp.status !== 0) {
			console.error(`  ❌ Ошибка скачивания ${file.name}`);
			continue;
		}
		const localSize = fs.existsSync(localPath) ? fs.statSync(localPath).size : -1;
		if (localSize === file.size) {
			verified.push(file);
		} else {
			console.error(`  ❌ Размер не совпал для ${file.name}: локально ${localSize}, на VPS ${file.size}`);
		}
	}

	console.log(`\nСкачано и сверено по размеру: ${verified.length}/${files.length} → ${LOCAL_DIR}`);
	if (verified.length === 0 || KEEP_REMOTE) {
		return;
	}

	const shouldDelete = AUTO_DELETE || await askYesNo(`Удалить эти ${verified.length} проверенных файлов с VPS для освобождения диска? [y/N]: `);
	if (!shouldDelete) {
		console.log('Файлы оставлены на VPS.');
		return;
	}

	const quoted = verified.map(f => `'${REMOTE_DIR}/${f.name.replace(/'/g, "'\\''")}'`).join(' ');
	const rm = spawnSync('ssh', [SSH_HOST, `sudo rm -f -- ${quoted}`], { stdio: 'inherit' });
	if (rm.status === 0) {
		console.log(`🗑 Удалено с VPS: ${verified.length} файлов.`);
	} else {
		console.error('Не удалось удалить часть файлов с VPS.');
	}
}

main().catch(err => {
	console.error(err.message || err);
	process.exit(1);
});
