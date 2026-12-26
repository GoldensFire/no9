// Аудит антиплагиата: М5а (локальный медиа-плагиат по media_fingerprints)
// и М5б (семантический плагиат текста: content.xml → gemini-embedding-2 →
// поиск пар cosine >= 0.90 → обязательная верификация gemini-decision-2).
//
// Работает строго в режиме аудита (`data/embeddings.db`, не меняет `sibase.db`).
//
// Команды:
//   node --no-warnings scripts/plagiarism-audit.js status
//   node --no-warnings scripts/plagiarism-audit.js media [--packs=...] [--hamming=6] [--cluster=3]
//   node --no-warnings scripts/plagiarism-audit.js extract [--packs=...] [--limit=100] [--minutes=60] [--concurrency=10] [--force]
//   node --no-warnings scripts/plagiarism-audit.js embed [--packs=...] [--limit=500] [--minutes=60] [--key=main|mod]
//   node --no-warnings scripts/plagiarism-audit.js candidates [--packs=...] [--cosine=0.90]
//   node --no-warnings scripts/plagiarism-audit.js verify [--packs=...] [--limit=200] [--threshold=0.90] [--key=main|mod]
//   node --no-warnings scripts/plagiarism-audit.js export-colab [--out=data/colab-texts.jsonl.gz] [--packs=...]
//   node --no-warnings scripts/plagiarism-audit.js import-colab --pairs=data/colab-pairs.tsv.gz [--vectors=data/colab-vectors.bin.gz] [--model=...] [--cosine=0.90]
//   node --no-warnings scripts/plagiarism-audit.js run [--packs=...] [--limit=50] [--minutes=60] [--key=main|mod]
//   node --no-warnings scripts/plagiarism-audit.js report [--limit=100] [--out=report.md]

import { openAuditStore } from '../src/plagiarism/audit-store.js';
import { DEFAULT_COLAB_EXPORT, exportTextsForColab, importColabResults } from '../src/plagiarism/colab-bridge.js';
import { MEDIA_AUDIT_DEFAULTS, runMediaPlagiarismAudit } from '../src/plagiarism/media-audit.js';
import { runExtractTexts, TEXT_EXTRACT_DEFAULTS } from '../src/plagiarism/text-extract.js';
import {
	SEMANTIC_DEFAULTS, runAuditReport, runEmbedQuestions,
	runFindSemanticCandidates, runVerifySemanticCandidates,
} from '../src/plagiarism/semantic-audit.js';

function parseArgs(argv) {
	const command = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'status';
	const opts = {
		command,
		packIds: null,
		limit: 0,
		minutes: 0,
		force: false,
		dry: false,
		keyMode: 'auto',
		model: SEMANTIC_DEFAULTS.model,
		maxHamming: MEDIA_AUDIT_DEFAULTS.maxHamming,
		clusterMin: MEDIA_AUDIT_DEFAULTS.clusterMinQuestions,
		minCosine: SEMANTIC_DEFAULTS.minCosine,
		threshold: SEMANTIC_DEFAULTS.verifyThreshold,
		minLen: TEXT_EXTRACT_DEFAULTS.minSkeletonLen,
		concurrency: TEXT_EXTRACT_DEFAULTS.concurrency,
		outPath: null,
		pairsPath: null,
		vectorsPath: null,
	};

	for (const arg of argv.slice(argv[0] === command ? 1 : 0)) {
		if (arg === '--force') opts.force = true;
		else if (arg === '--dry') opts.dry = true;
		else if (arg.startsWith('--packs=')) {
			opts.packIds = arg.slice(8).split(/[,\s]+/).map(Number).filter(n => Number.isFinite(n) && n > 0);
		} else if (arg.startsWith('--limit=')) {
			opts.limit = Math.max(0, Math.trunc(Number(arg.slice(8)) || 0));
		} else if (arg.startsWith('--minutes=')) {
			opts.minutes = Math.max(0, Number(arg.slice(10)) || 0);
		} else if (arg.startsWith('--key=')) {
			opts.keyMode = arg.slice(6).trim().toLowerCase();
		} else if (arg.startsWith('--model=')) {
			opts.model = arg.slice(8).trim() || SEMANTIC_DEFAULTS.model;
		} else if (arg.startsWith('--hamming=')) {
			opts.maxHamming = Math.max(0, Math.min(16, Math.trunc(Number(arg.slice(10)) || 6)));
		} else if (arg.startsWith('--cluster=')) {
			opts.clusterMin = Math.max(2, Math.trunc(Number(arg.slice(10)) || 3));
		} else if (arg.startsWith('--cosine=')) {
			opts.minCosine = Math.max(0.5, Math.min(0.999, Number(arg.slice(9)) || 0.90));
		} else if (arg.startsWith('--threshold=')) {
			opts.threshold = Math.max(0.5, Math.min(0.999, Number(arg.slice(12)) || 0.90));
		} else if (arg.startsWith('--min-len=')) {
			opts.minLen = Math.max(15, Math.trunc(Number(arg.slice(10)) || 45));
		} else if (arg.startsWith('--concurrency=')) {
			opts.concurrency = Math.max(1, Math.min(32, Math.trunc(Number(arg.slice(14)) || TEXT_EXTRACT_DEFAULTS.concurrency)));
		} else if (arg.startsWith('--out=')) {
			opts.outPath = arg.slice(6).trim() || null;
		} else if (arg.startsWith('--pairs=')) {
			opts.pairsPath = arg.slice(8).trim() || null;
		} else if (arg.startsWith('--vectors=')) {
			opts.vectorsPath = arg.slice(10).trim() || null;
		}
	}

	return opts;
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));

	if (opts.command === 'status') {
		const store = openAuditStore();
		try {
			const st = store.statusReport();
			console.log('=== Состояние аудита плагиата (data/embeddings.db) ===');
			console.log(`Разобрано паков (content.xml): ${st.extractedPacks}`);
			console.log(`Содержательных текстовых вопросов: ${st.keptQuestions} (уник. хешей: ${st.uniqueHashes})`);
			console.log('Эмбеддинги:', st.vectorsByModel.map(r => `${r.model}=${r.c}`).join(', ') || 'пусто');
			console.log('Семантические кандидаты:', st.semByStatus.map(r => `${r.status}=${r.c}`).join(', ') || 'пусто');
			console.log('Медиа-находки (М5а):', st.mediaByRule.map(r => `${r.rule}(${r.already_exact ? 'exact' : 'new'})=${r.c}`).join(', ') || 'пусто');
		} finally {
			store.close();
		}
		return;
	}

	if (opts.command === 'media') {
		await runMediaPlagiarismAudit({
			packIds: opts.packIds,
			maxHamming: opts.maxHamming,
			clusterMinQuestions: opts.clusterMin,
			save: !opts.dry,
		});
		return;
	}

	if (opts.command === 'extract') {
		await runExtractTexts({
			packIds: opts.packIds,
			limit: opts.limit,
			minutes: opts.minutes,
			force: opts.force,
			concurrency: opts.concurrency,
			minSkeletonLen: opts.minLen,
		});
		return;
	}

	if (opts.command === 'embed') {
		await runEmbedQuestions({
			model: opts.model,
			packIds: opts.packIds,
			limit: opts.limit,
			minutes: opts.minutes,
			keyMode: opts.keyMode,
		});
		return;
	}

	if (opts.command === 'candidates') {
		await runFindSemanticCandidates({
			model: opts.model,
			packIds: opts.packIds,
			minCosine: opts.minCosine,
		});
		return;
	}

	if (opts.command === 'verify') {
		await runVerifySemanticCandidates({
			packIds: opts.packIds,
			limit: opts.limit,
			minutes: opts.minutes,
			threshold: opts.threshold,
			keyMode: opts.keyMode,
		});
		return;
	}

	if (opts.command === 'run') {
		await runMediaPlagiarismAudit({
			packIds: opts.packIds,
			maxHamming: opts.maxHamming,
			clusterMinQuestions: opts.clusterMin,
			save: !opts.dry,
		});
		await runExtractTexts({
			packIds: opts.packIds,
			limit: opts.limit,
			minutes: opts.minutes,
			force: opts.force,
			minSkeletonLen: opts.minLen,
		});
		await runEmbedQuestions({
			model: opts.model,
			packIds: opts.packIds,
			minutes: opts.minutes,
			keyMode: opts.keyMode,
		});
		await runFindSemanticCandidates({
			model: opts.model,
			packIds: opts.packIds,
			minCosine: opts.minCosine,
		});
		await runVerifySemanticCandidates({
			packIds: opts.packIds,
			minutes: opts.minutes,
			threshold: opts.threshold,
			keyMode: opts.keyMode,
		});
		return;
	}

	if (opts.command === 'export-colab') {
		await exportTextsForColab({
			outPath: opts.outPath || DEFAULT_COLAB_EXPORT,
			packIds: opts.packIds,
		});
		return;
	}

	if (opts.command === 'import-colab') {
		await importColabResults({
			pairsPath: opts.pairsPath,
			vectorsPath: opts.vectorsPath,
			model: opts.model,
			minCosine: opts.minCosine,
			packIds: opts.packIds,
		});
		return;
	}

	if (opts.command === 'report') {
		await runAuditReport({
			limit: opts.limit || 100,
			outPath: opts.outPath,
		});
		return;
	}

	console.error(`Неизвестная команда: ${opts.command}. Доступно: status, media, extract, embed, candidates, verify, run, report.`);
	process.exit(1);
}

main().catch(error => {
	console.error(error);
	process.exit(1);
});
