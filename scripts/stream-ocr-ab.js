// CLI A/B-теста GPU-OCR для проблемных записей стримов (Задача №2).
//
// Команды:
//   node --no-warnings scripts/stream-ocr-ab.js collect [--total=50] [--frames=18] [--jobs=6] [--out=data/stream-ab]
//   node --no-warnings scripts/stream-ocr-ab.js eval --gpu=data/stream-ab/gpu-ocr.jsonl.gz [--manifest=data/stream-ab/manifest.json] [--report=stream-ocr-ab-report-2026-12-26.md] [--apply]
//   node --no-warnings scripts/stream-ocr-ab.js status [--dir=data/stream-ab]

import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_AB_DIR, runCollectAb, runEvalAb } from '../src/video/ocr-ab.js';

function parseArgs(argv) {
	const command = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'status';
	const opts = {
		command,
		total: 50,
		frames: 18,
		jobs: 6,
		dir: DEFAULT_AB_DIR,
		manifest: null,
		gpu: null,
		report: path.resolve('stream-ocr-ab-report-2026-12-26.md'),
		db: path.resolve('data', 'sibase.db'),
		apply: false,
	};

	for (const arg of argv.slice(argv[0] === command ? 1 : 0)) {
		if (arg === '--apply') opts.apply = true;
		else if (arg.startsWith('--total=')) opts.total = Math.max(3, Math.trunc(Number(arg.slice(8)) || 50));
		else if (arg.startsWith('--frames=')) opts.frames = Math.max(6, Math.min(40, Math.trunc(Number(arg.slice(9)) || 18)));
		else if (arg.startsWith('--jobs=')) opts.jobs = Math.max(1, Math.min(10, Math.trunc(Number(arg.slice(7)) || 6)));
		else if (arg.startsWith('--out=')) opts.dir = path.resolve(arg.slice(6));
		else if (arg.startsWith('--dir=')) opts.dir = path.resolve(arg.slice(6));
		else if (arg.startsWith('--manifest=')) opts.manifest = path.resolve(arg.slice(11));
		else if (arg.startsWith('--gpu=')) opts.gpu = path.resolve(arg.slice(6));
		else if (arg.startsWith('--report=')) opts.report = path.resolve(arg.slice(9));
		else if (arg.startsWith('--db=')) opts.db = path.resolve(arg.slice(5));
	}
	return opts;
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));

	if (opts.command === 'status') {
		const mPath = path.join(opts.dir, 'manifest.json');
		const tPath = path.join(opts.dir, 'frames.tar');
		if (!fs.existsSync(mPath)) {
			console.log(`[stream-ab] пусто (${mPath} ещё не создан).`);
			return;
		}
		const m = JSON.parse(fs.readFileSync(mPath, 'utf8'));
		const tarMb = fs.existsSync(tPath) ? `${(fs.statSync(tPath).size / 1e6).toFixed(1)} МБ` : 'нет';
		console.log(`[stream-ab] видео: ${m.totalVods}, кадров: ${m.totalFrames}, tar: ${tarMb}, создан: ${m.createdAt}`);
		return;
	}

	if (opts.command === 'collect') {
		await runCollectAb({
			total: opts.total,
			framesPerVod: opts.frames,
			jobs: opts.jobs,
			outDir: opts.dir,
			dbPath: opts.db,
		});
		return;
	}

	if (opts.command === 'eval') {
		await runEvalAb({
			manifestPath: opts.manifest || path.join(opts.dir, 'manifest.json'),
			gpuOcrPath: opts.gpu || path.join(opts.dir, 'gpu-ocr.jsonl.gz'),
			dbPath: opts.db,
			reportPath: opts.report,
			apply: opts.apply,
		});
		return;
	}

	console.error(`Неизвестная команда: ${opts.command}. Доступно: status, collect, eval.`);
	process.exit(1);
}

main().catch(error => {
	console.error(error);
	process.exit(1);
});
