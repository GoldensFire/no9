// Шаг «Подробности плагиата» (--plagiarism-details): собирает компактные JSON-разборы
// всех помеченных паков (Уровень 1) и сжатые AVIF-превью картинок и стоп-кадров видео
// (Уровень 3) и заливает их в приватный Cloudflare R2 (firepacks-plagiarism).
//
// Названия раундов и тем доноров уже лежат в packages.rounds, а привязка каждого
// вопроса к донору приходит из reviewPlagiarism({ withQuestions: true }). Сами же
// вопросы донора (текст, ответ, файлы) есть только в его архиве: он открывается
// один раз на весь проход, и из него берутся только совпавшие вопросы
// (см. src/indexer/plagiarism-donors.js).
//
// Все медиа дедуплицируются по <crc32>_<bytes>.avif через plag_media_sync:
// один и тот же файл в десяти паках скачивается, сжимается и заливается ровно раз.

import zlib from 'node:zlib';
import { db } from '../db.js';
import { MUTE, questionFingerprint } from '../plagiarism.js';
import { buildPlagiarismDetailPayload, computeVerdictHash, DETAIL_SCHEMA_VERSION } from '../plagiarism-detail.js';
import { encodeMediaPreview, hasPreviewEncoder, mediaPreviewKey, previewKindFor } from '../plagiarism-media.js';
import { deleteR2Object, hasR2Config, putR2Object } from '../r2.js';
import { parseContentXml } from '../siq.js';
import { force, jobs, limit, noPreviews, outOfTime, plagScope, targeted } from './options.js';
import { retryNetwork, withPackArchive } from './pipeline.js';
import { computePlagiarismReview, consumeLastDetailedReview } from './plagiarism.js';
import { collectDonorNeeds, createDonorQuestionLoader, loadDonorQuestionsFor } from './plagiarism-donors.js';
import { say, track } from './progress.js';
import { targetSql } from './queue.js';

const loadPackMeta = db.prepare(`
	SELECT p.id, p.name, p.file_name, p.source_key, p.url, p.vk_topic, p.vk_comment,
		p.status, p.indexed_at, p.plagiarism_kind, p.plagiarism_questions,
		CASE WHEN p.url = '' THEN 1 ELSE 0 END AS is_steam_only
	FROM packages p
	WHERE p.id = ?
`);

const loadAllDetailSync = db.prepare(`
	SELECT package_id, verdict_hash, schema_version, previews_done FROM plag_detail_sync
`);

const upsertDetailSync = db.prepare(`
	INSERT INTO plag_detail_sync (package_id, verdict_hash, schema_version, previews_done, uploaded_at)
	VALUES (?, ?, ?, ?, ?)
	ON CONFLICT(package_id) DO UPDATE SET
		verdict_hash = excluded.verdict_hash,
		schema_version = excluded.schema_version,
		previews_done = excluded.previews_done,
		uploaded_at = excluded.uploaded_at
`);

const deleteDetailSync = db.prepare('DELETE FROM plag_detail_sync WHERE package_id = ?');

const loadMediaSync = db.prepare('SELECT media_key, status FROM plag_media_sync');

const upsertMediaSync = db.prepare(`
	INSERT INTO plag_media_sync (media_key, kind, bytes, status, uploaded_at)
	VALUES (?, ?, ?, ?, ?)
	ON CONFLICT(media_key) DO UPDATE SET
		kind = excluded.kind,
		bytes = excluded.bytes,
		status = excluded.status,
		uploaded_at = excluded.uploaded_at
`);

const SEVERE_KINDS = new Set(['pack', 'compiled', 'partial']);

function matchesScope(row, verdict, scope) {
	if (scope === 'severe') {
		return SEVERE_KINDS.has(verdict.kind);
	}

	if (scope === 'steam') {
		return row.is_steam_only === 1 && (SEVERE_KINDS.has(verdict.kind) || verdict.questions >= 15);
	}

	return true;
}

/** Приоритет обработки: сначала серьёзные (Steam → ВК), затем trace (от крупных к мелким). */
function priorityRank(item) {
	const { row, verdict } = item;
	const steam = row.is_steam_only === 1 ? 0 : 1;

	if (verdict.kind === 'pack' || verdict.kind === 'compiled') {
		return [0, steam, -verdict.questions, row.id];
	}

	if (verdict.kind === 'partial') {
		return [1, steam, -verdict.questions, row.id];
	}

	// Очередь Steam trace >= 15 идёт раньше мелких trace
	if (row.is_steam_only === 1 && verdict.questions >= 15) {
		return [2, 0, -verdict.questions, row.id];
	}

	return [3, steam, -verdict.questions, row.id];
}

function comparePriority(a, b) {
	const pa = priorityRank(a);
	const pb = priorityRank(b);

	for (let i = 0; i < pa.length; i++) {
		if (pa[i] !== pb[i]) {
			return pa[i] - pb[i];
		}
	}

	return 0;
}

export async function syncPlagiarismDetails() {
	if (!hasR2Config()) {
		say('plagdetails', 'пропускаю: нет CLOUDFLARE_API_TOKEN (выгружать разборы в R2 нечем).');
		return;
	}

	const wantPreviews = !noPreviews && hasPreviewEncoder();

	if (!noPreviews && !hasPreviewEncoder()) {
		say('plagdetails', 'предупреждение: не найдены ffmpeg/ImageMagick — залью только JSON без AVIF-превью.');
	}

	const review = consumeLastDetailedReview()
		?? await computePlagiarismReview({ withQuestions: true, pullRemote: true, quiet: true });
	const { verdicts } = review;

	// Сужение по --packs / --authors (если задано)
	const target = targetSql();
	const onlyIds = target.where
		? new Set(db.prepare(`SELECT p.id FROM packages p WHERE p.status = 'ok'${target.where}`)
			.all(...target.params).map(r => r.id))
		: null;

	const syncMap = new Map(loadAllDetailSync.all().map(r => [r.package_id, r]));
	const mediaMap = new Map(loadMediaSync.all().map(r => [r.media_key, r.status]));
	const mediaInFlight = new Map();
	const donorCache = new Map();

	const scope = plagScope || 'all';
	const queue = [];

	for (const [packId, verdict] of verdicts) {
		if (onlyIds && !onlyIds.has(packId)) {
			continue;
		}

		const row = loadPackMeta.get(packId);

		if (!row || row.status !== 'ok') {
			continue;
		}

		if (!onlyIds && !matchesScope(row, verdict, scope)) {
			continue;
		}

		const hash = computeVerdictHash(row, verdict);
		const prev = syncMap.get(packId);
		const needsJson = force || !prev
			|| prev.verdict_hash !== hash
			|| prev.schema_version !== DETAIL_SCHEMA_VERSION;
		const needsPreviews = wantPreviews && (!prev || prev.previews_done === 0);

		if (!needsJson && !needsPreviews) {
			continue;
		}

		queue.push({ row, verdict, hash, needsJson, needsPreviews });
	}

	queue.sort(comparePriority);

	const effectiveQueue = Number.isFinite(limit) ? queue.slice(0, limit) : queue;
	const progress = track('plagdetails');
	progress?.expand(effectiveQueue.length);

	say(
		'plagdetails',
		`к выгрузке в R2: ${effectiveQueue.length} из ${verdicts.size} помеченных паков`
			+ ` (охват: ${scope}, превью: ${wantPreviews ? 'AVIF' : 'выкл'})`,
	);

	let uploadedPacks = 0;
	let uploadedMedia = 0;
	let reusedMedia = 0;
	let failedPacks = 0;
	let skippedMedia = 0;

	/** Загрузить превью одного файла (с глобальной дедупликацией между потоками). */
	async function ensureMediaPreview(archive, file) {
		const kind = previewKindFor(file);

		if (!kind || !file.rawPath) {
			return null;
		}

		const key = mediaPreviewKey(file);
		const known = mediaMap.get(key);

		if (known === 'ok') {
			reusedMedia++;
			return key;
		}

		if (known === 'skip' || known === 'fail') {
			return null;
		}

		if (mediaInFlight.has(key)) {
			return mediaInFlight.get(key);
		}

		const work = (async () => {
			try {
				const entry = archive.entries.find(e => e.name === file.rawPath) ?? archive.find(file.rawPath);

				if (!entry) {
					mediaMap.set(key, 'skip');
					upsertMediaSync.run(key, kind, 0, 'skip', Date.now());
					skippedMedia++;
					return null;
				}

				const raw = await archive.read(entry);
				const avif = await encodeMediaPreview(raw, kind, file.name || file.rawPath);

				if (!avif || avif.length === 0) {
					mediaMap.set(key, 'fail');
					upsertMediaSync.run(key, kind, 0, 'fail', Date.now());
					skippedMedia++;
					return null;
				}

				await putR2Object(`media/${key}`, avif, 'image/avif');
				mediaMap.set(key, 'ok');
				upsertMediaSync.run(key, kind, avif.length, 'ok', Date.now());
				uploadedMedia++;
				return key;
			} catch (error) {
				// Если ошибка прав/бакета R2 — пробрасываем наверх, не помечая файл как fail
				if (/^R2 (PUT|DELETE)/.test(error.message)) {
					throw error;
				}

				mediaMap.set(key, 'fail');
				upsertMediaSync.run(key, kind, 0, 'fail', Date.now());
				skippedMedia++;
				return null;
			} finally {
				mediaInFlight.delete(key);
			}
		})();

		mediaInFlight.set(key, work);
		return work;
	}

	/** Превью всех картинок и видео из набора вопросов, пока их архив открыт. */
	async function ensureQuestionPreviews(archive, questions) {
		const uniqueFiles = new Map();

		for (const q of questions) {
			for (const f of [...(q.files ?? []), ...(q.answerExtra?.files ?? [])]) {
				if (previewKindFor(f)) {
					const key = mediaPreviewKey(f);

					if (!uniqueFiles.has(key)) {
						uniqueFiles.set(key, f);
					}
				}
			}
		}

		for (const file of uniqueFiles.values()) {
			if (outOfTime()) {
				break;
			}

			await ensureMediaPreview(archive, file);
		}
	}

	// Вопросы доноров: архив каждого открывается один раз на весь проход, и пока
	// он открыт, делаются превью тех файлов донора, которых у вора нет (у одного
	// и того же файла превью общее — ключ по CRC и весу)
	const loadDonor = createDonorQuestionLoader(
		collectDonorNeeds(effectiveQueue.map(item => item.verdict)),
		{ onArchive: wantPreviews ? ensureQuestionPreviews : null },
	);

	let next = 0;
	let fatalError = null;

	const workerCount = Math.min(Math.max(1, jobs), Math.max(1, effectiveQueue.length));

	await Promise.all(Array.from({ length: workerCount }, async () => {
		while (next < effectiveQueue.length && !outOfTime() && !fatalError) {
			const item = effectiveQueue[next++];
			const { row, verdict, hash } = item;

			try {
				const donorQuestions = await loadDonorQuestionsFor(verdict, loadDonor);

				await retryNetwork(() => withPackArchive(row, async archive => {
					const contentEntry = archive.find('content.xml');

					if (!contentEntry) {
						throw new Error('в архиве нет content.xml');
					}

					const parsed = parseContentXml(
						await archive.read(contentEntry),
						archive.mediaSizes(),
						{ entries: archive.entries, detailed: true },
					);

					// Если включены превью — сначала подготовим все уникальные картинки/видео
					// из украденных вопросов этого пака, пока архив открыт
					if (wantPreviews) {
						const stolenFps = new Set((verdict.matches ?? []).map(m => m.fp));
						const stolen = (parsed.questions ?? []).filter(q => {
							const fp = questionFingerprint(q);
							return fp !== null && fp !== MUTE && stolenFps.has(fp);
						});

						await ensureQuestionPreviews(archive, stolen);
					}

					const previewResolver = file => {
						if (!previewKindFor(file)) {
							return null;
						}

						const key = mediaPreviewKey(file);
						return mediaMap.get(key) === 'ok' ? key : null;
					};

					const payload = buildPlagiarismDetailPayload(row, verdict, parsed, {
						previewResolver,
						donorCache,
						donorQuestions,
					});

					const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 });
					await putR2Object(`packs/${row.id}.json.gz`, gz, 'application/gzip');

					const previewsComplete = wantPreviews && !outOfTime() ? 1 : (syncMap.get(row.id)?.previews_done ?? 0);
					upsertDetailSync.run(row.id, hash, DETAIL_SCHEMA_VERSION, previewsComplete, Date.now());
					uploadedPacks++;
				}));
			} catch (error) {
				if (/^R2 (PUT|DELETE)/.test(error.message) && /HTTP (401|403|404)/.test(error.message)) {
					fatalError = error;
					break;
				}

				failedPacks++;
				say('plagdetails', `пак #${row.id} (${row.name || row.file_name}): пропущен — ${error.message}`);
			} finally {
				progress?.tick();

				if (progress?.milestone(25)) {
					say(
						'plagdetails',
						`прогресс ${progress.line} · залито ${uploadedPacks}, ошибок ${failedPacks}`
							+ ` · AVIF новых ${uploadedMedia}, кэш ${reusedMedia}`,
					);
				}
			}
		}
	}));

	if (fatalError) {
		throw fatalError;
	}

	// Подчистка снятых/очищенных паков (только при полном проходе без --packs/--limit и без обрыва по времени)
	let deletedPacks = 0;

	if (!targeted && !Number.isFinite(limit) && !outOfTime() && scope === 'all') {
		for (const packId of syncMap.keys()) {
			if (verdicts.has(packId)) {
				continue;
			}

			try {
				await deleteR2Object(`packs/${packId}.json.gz`);
				deleteDetailSync.run(packId);
				deletedPacks++;
			} catch (error) {
				say('plagdetails', `не вышло удалить устаревший packs/${packId}.json.gz: ${error.message}`);
			}
		}
	}

	say(
		'plagdetails',
		`готово: залито паков ${uploadedPacks}`
			+ `${failedPacks > 0 ? `, с ошибками ${failedPacks}` : ''}`
			+ `${deletedPacks > 0 ? `, удалено устаревших ${deletedPacks}` : ''}`
			+ ` · превью AVIF: новых ${uploadedMedia}, из кэша ${reusedMedia}`
			+ `${skippedMedia > 0 ? `, пропущено ${skippedMedia}` : ''}.`,
	);
}
