// Единый медиа-конвейер модерации (шаг М3, nsfw-moderation.md):
// за один проход по скачанному архиву пака (VK и Steam-only через withPackArchive)
// делает сразу три вещи:
//   1. Локальные медиа-отпечатки `media_fingerprints` (sha256 + phash64 + answer_norm);
//   2. Модерация 18+: текст (риск тем + hate), первый проход (decision-2 на обычных
//      темах ‖ Flash-Lite на всех и рисковых), второй взгляд, подтверждение (Вариант А),
//      аудио-транскрибация рисковых тем на `hate`;
//   3. Визуальная оценка мемности чистых медиа (`gemini-decision-2`) и сводка `pack_memes`.
//
// Повторный запуск на уже проверенных паках делает 0 запросов к API:
//   — без --force пропускает пак до открытия архива;
//   — с --force переиспользует media_verdicts по crc_key / sha256.
//
// Только Node (в cf/src/** не импортируется).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import { quotaDay } from '../models.js';
import {
	getLastTransportError, getTransportErrorStreak, keyTagOf, markLaneDead,
} from '../gemini/transport.js';
import { skeleton } from '../plagiarism.js';
import { closeSteamSession } from '../steam/session.js';
import { purgeVpsCache } from '../../scripts/deploy/d1.js';
import {
	ADULT_DECISION_DETECTOR, ADULT_DECISION_SINGLE_DETECTOR, MEME_DECISION_DETECTOR,
	MOD_CONFIG, TEXT_HATE_DETECTOR, flashPairForPack, isMemeVisualDetector,
} from './config.js';
import { ALGO_VERSION, DETECTOR_VERSIONS, FIRST_PASS_VERSION, MEME_ALGO_VERSION } from './version.js';
import { scanPackText } from './lexicon.js';
import { withModerationPack } from './fetch.js';
import { prepareImage, prepareVideoFrames, sha256Hex } from './frames.js';
import { checkFlashBatch, checkFlashSingle, isFlashAvailable } from './detectors/flash-lite.js';
import {
	checkDecisionAdultBatch, checkDecisionAdultSingle, checkDecisionMemeBatch,
	checkHateContext, checkRiskyThemesContext, isAdultDecisionAvailable,
	isMemeDecisionAvailable, memeApiKey,
} from './detectors/decision.js';
import { checkThemeAudioHate } from './detectors/audio-hate.js';
import { processPackMemesOnly } from './memes-pack.js';
import { computePackMemes, computePackVerdict, isFirstPassCandidate, resolveCandidate } from './verdict.js';
import { openModerationStore } from './store.js';
import { isPackUpToDate, selectModerationQueue } from './queue.js';

const MOD_NETWORK_STREAK_LIMIT = 10;

function parseArgs(argv) {
	const opts = {
		packIds: null,
		limit: 0,
		dry: false,
		force: false,
		noMemes: false,
		memesOnly: false,
		order: 'default',
		noAudio: false,
		stopOnFirst: false,
		minutes: 0,
		status: false,
		syncOnly: false,
		recheckClean: false,
		reportPath: '',
		freshDays: MOD_CONFIG.freshDays,
	};

	for (const arg of argv) {
		if (arg === '--dry') opts.dry = true;
		else if (arg === '--force') opts.force = true;
		else if (arg === '--no-memes') opts.noMemes = true;
		else if (arg === '--memes-only') opts.memesOnly = true;
		else if (arg === '--no-audio') opts.noAudio = true;
		else if (arg === '--stop-on-first') opts.stopOnFirst = true;
		else if (arg === '--status') opts.status = true;
		else if (arg === '--sync-only') opts.syncOnly = true;
		else if (arg === '--recheck-clean') opts.recheckClean = true;
		else if (arg.startsWith('--order=')) {
			opts.order = arg.slice(8).trim().toLowerCase() || 'default';
		} else if (arg.startsWith('--packs=')) {
			opts.packIds = arg.slice(8).split(/[,\s]+/).map(Number).filter(n => Number.isFinite(n) && n > 0);
		} else if (arg.startsWith('--limit=')) {
			opts.limit = Math.max(0, Math.trunc(Number(arg.slice(8)) || 0));
		} else if (arg.startsWith('--minutes=')) {
			opts.minutes = Math.max(0, Number(arg.slice(10)) || 0);
		} else if (arg.startsWith('--report=')) {
			opts.reportPath = arg.slice(9).trim();
		} else if (arg.startsWith('--fresh-days=')) {
			opts.freshDays = Math.max(0, Math.trunc(Number(arg.slice(13)) || 0));
		}
	}

	return opts;
}

/**
 * Прочитать, сколько суточных запросов сегодня уже съела ночная/ежечасная разметка
 * в data/sibase.db (используется только если ключ модерации совпадает с основным —
 * раздел 7.2: оставить 100 запросов ежечасному обходу).
 */
function readIndexingUsedToday(model) {
	if (!fs.existsSync(config.dbPath)) {
		return 0;
	}

	const db = new DatabaseSync(config.dbPath, { readOnly: true });

	try {
		const row = db.prepare('SELECT requests FROM gemini_usage WHERE day = ? AND model = ?')
			.get(quotaDay(), model);
		return Number(row?.requests) || 0;
	} catch {
		return 0;
	} finally {
		db.close();
	}
}

/**
 * Если ключ модерации совпадает с основным ключом разметки, не допускаем
 * захода в 100-запросный резерв ежечасного обхода на модели разметки (раздел 7.2).
 */
function enforceIndexingReserve(store, log, { silent = false } = {}) {
	if (!config.geminiModKey || !config.geminiKey || config.geminiModKey !== config.geminiKey) {
		return;
	}

	const model = MOD_CONFIG.indexingModel;
	const dayLimit = MOD_CONFIG.dailyLimits[model] ?? 500;
	const budget = Math.max(0, dayLimit - MOD_CONFIG.indexingReserve);
	const indexingUsed = readIndexingUsedToday(model);
	const modUsage = store.todayUsageByModel(keyTagOf(config.geminiModKey)).get(model)?.requests ?? 0;

	if (indexingUsed + modUsage >= budget) {
		markLaneDead(model, `оставлен резерв ${MOD_CONFIG.indexingReserve} req ночной/ежечасной разметке`, config.geminiModKey);
		if (!silent) {
			log(`[модерация] ${model}: резерв разметки (${indexingUsed}+${modUsage} >= ${budget}/${dayLimit}) — переключаюсь на остальные модели`);
		}
	}
}

/** Посчитать остаток суточных квот моделей модерации для строки ежедневного отчёта. */
function buildQuotaRemainders(store) {
	const keyTag = config.geminiModKey ? keyTagOf(config.geminiModKey) : null;
	const sharedKey = Boolean(config.geminiModKey && config.geminiKey && config.geminiModKey === config.geminiKey);
	const usageMap = store.todayUsageByModel(keyTag);
	const out = {};

	for (const [model, limit] of Object.entries(MOD_CONFIG.dailyLimits)) {
		const u = usageMap.get(model);
		const extra = sharedKey && model === MOD_CONFIG.indexingModel ? readIndexingUsedToday(model) + MOD_CONFIG.indexingReserve : 0;
		const used = (u?.requests ?? 0) + extra;
		const left = u?.quotaHits > 0 ? 0 : Math.max(0, limit - used);
		out[model] = { left, used: u?.requests ?? 0, limit };
	}

	return out;
}

/** Извлечь уже сохранённый вердикт 18+ первого прохода из списка строк media_verdicts. */
function findCachedAdultFirst(rows) {
	const allowed = new Set([...MOD_CONFIG.flashModels, ADULT_DECISION_DETECTOR]);
	return rows.find(r => allowed.has(r.detector) && r.level !== 'error') ?? null;
}

/** Извлечь уже сохранённый вердикт второго взгляда Flash-Lite. */
function findCachedFlashSecond(rows) {
	const allowed = new Set(MOD_CONFIG.flashModels.map(m => `${m}:second`));
	return rows.find(r => allowed.has(r.detector) && r.level !== 'error') ?? null;
}

/** Извлечь уже сохранённый вердикт мемности (Decisions или Flash-Lite). */
function findCachedMeme(rows) {
	return rows.find(r => isMemeVisualDetector(r.detector) && r.level !== 'error') ?? null;
}

function rowToVerdict(row) {
	if (!row) return null;
	let raw = null;
	try {
		raw = row.raw ? JSON.parse(row.raw) : null;
	} catch {
		raw = null;
	}
	return {
		detector: row.detector,
		detectorVer: row.detector_ver,
		level: row.level,
		category: row.category,
		confidence: row.confidence,
		reason: row.reason,
		raw,
		cached: true,
	};
}

function chunk(list, size) {
	const out = [];
	for (let i = 0; i < list.length; i += size) {
		out.push(list.slice(i, i + size));
	}
	return out;
}

/**
 * Прогнать один пак целиком от открытия архива до сохранения приговоров.
 */
async function processPack(row, store, opts, log) {
	const started = Date.now();
	const key = row.packKey;
	const needMemes = !opts.noMemes;

	// Быстрая проверка до сети: если пак уже полностью проверен актуальной версией и не перезаливался
	if (isPackUpToDate(row.existingMod, row.existingMeme, {
		needMemes,
		force: opts.force,
		fileTs: row.file_ts,
		recheck: row.recheck,
		recheckClean: opts.recheckClean,
	})) {
		log(`#${row.id} ${row.name}: уже проверен (${row.existingMod.state}${row.existingMeme ? `, мемы ${Math.round((row.existingMeme.total_share || 0) * 100)}%` : ''}), пропуск`);
		return { skipped: true, requests: 0, quotaExhausted: false };
	}

	const stats = {
		requests: 0,
		cachedHits: 0,
		fingerprints: 0,
		quotaExhausted: false,
	};

	const trackModUsage = info => {
		stats.requests++;
		store.recordUsage(keyTagOf(config.geminiModKey), info.model, info);
		if (info.model === MOD_CONFIG.indexingModel) {
			enforceIndexingReserve(store, log, { silent: true });
		}
	};

	const trackMemeUsage = info => {
		stats.requests++;
		store.recordUsage(keyTagOf(memeApiKey()), info.model, info);
	};

	const packTemp = fs.mkdtempSync(path.join(os.tmpdir(), `fp-mod-${row.id}-`));

	try {
		return await withModerationPack(row, packTemp, async pack => {
			// Если не --force и content_key совпал с уже проверенным (перезалив без изменений, раздел 10.2) —
			// обновляем checked_at (чтобы пак не вставал в очередь повторно) и выходим без закачки медиа
			if (!opts.force && row.existingMod?.content_key === pack.contentKey
				&& isPackUpToDate(row.existingMod, row.existingMeme, {
					needMemes,
					force: false,
					recheckClean: opts.recheckClean,
				})) {
				const touchedAt = Date.now();
				store.touchPackCheckedAt(key, touchedAt);
				if (!opts.dry) {
					await store.syncPackCheckedAtToRemote(key, touchedAt);
				}
				log(`#${row.id} ${row.name}: content_key не изменился (${row.existingMod.state}), дата проверки обновлена, 0 API`);
				return { skipped: true, requests: 0, quotaExhausted: false };
			}

			store.markChecking(key, pack.contentKey);

			// ————— Шаг 1. Текст без модели (риск тем + кандидаты hate) —————
			const textScan = scanPackText(
				[...pack.questions, ...pack.resolved],
				row.name ?? row.file_name ?? '',
			);
			const themeRisk = textScan.themeRisk;

			// Снимаем текстовый шум на темах с риском >= 2 (например, «В СССР секса не было»)
			const riskyMetas = [...textScan.themeMeta.entries()]
				.filter(([, meta]) => meta.risk >= 2)
				.map(([tKey, meta]) => ({ key: tKey, ...meta }));

			if (riskyMetas.length > 0 && isAdultDecisionAvailable()) {
				const ctxKey = `rctx:${sha256Hex(Buffer.from(`${pack.contentKey}:${riskyMetas.map(m => m.key).join(',')}`))}`;
				const cachedCtx = store.getVerdictBySha(ctxKey, `${MOD_CONFIG.decisionModel}:theme-ctx`);

				if (cachedCtx) {
					stats.cachedHits++;
					const parsed = cachedCtx.raw ? JSON.parse(cachedCtx.raw) : {};
					for (const [tKey, isAdult] of Object.entries(parsed)) {
						if (isAdult === false && (themeRisk.get(tKey) ?? 0) >= 2) {
							themeRisk.set(tKey, 0);
						}
					}
				} else {
					const ctxRes = await checkRiskyThemesContext(riskyMetas, { onUsage: trackModUsage });
					const mapObj = Object.fromEntries(ctxRes.adult.entries());

					for (const [tKey, isAdult] of ctxRes.adult.entries()) {
						if (!isAdult && (themeRisk.get(tKey) ?? 0) >= 2) {
							themeRisk.set(tKey, 0);
						}
					}

					if (!ctxRes.quota) {
						store.saveMediaVerdict({
							crcKey: null,
							sha256: ctxKey,
							kind: 'text',
							detector: `${MOD_CONFIG.decisionModel}:theme-ctx`,
							detectorVer: DETECTOR_VERSIONS.textHate,
							level: 'clean',
							category: 'none',
							confidence: 'high',
							raw: mapObj,
						});
					}
				}
			}

			// Текстовые кандидаты hate → подтверждаем контекстным запросом decision-2 (с кэшем)
			const findings = [];

			if (textScan.hateCandidates.length > 0) {
				const uncachedHate = [];

				for (const cand of textScan.hateCandidates) {
					const words = [...new Set(cand.hits.map(h => h.word))];
					const hSha = `thate:${sha256Hex(Buffer.from(`${cand.themeName}|${cand.text}|${cand.answer}|${words.join(',')}`))}`;
					cand.id = hSha;
					cand.words = words;
					cand.snippet = cand.hits.map(h => h.snippet).join(' ... ');

					const cached = store.getVerdictBySha(hSha, TEXT_HATE_DETECTOR);

					if (cached) {
						stats.cachedHits++;
						if (cached.level === 'prohibited') {
							findings.push({
								round: cand.round,
								theme: cand.theme,
								question: cand.question,
								side: cand.side,
								file: cand.file,
								timecode: null,
								sha256: hSha,
								level: 'prohibited',
								category: 'hate',
								status: 'confirmed',
								firstDetector: 'lexicon',
								firstResult: { words },
								confirmDetector: TEXT_HATE_DETECTOR,
								confirmResult: cached.raw ? JSON.parse(cached.raw) : { cached: true },
								themeName: cand.themeName,
								reason: cached.reason,
							});
						}
					} else {
						uncachedHate.push(cand);
					}
				}

				if (uncachedHate.length > 0 && isAdultDecisionAvailable()) {
					const hRes = await checkHateContext(uncachedHate, { onUsage: trackModUsage });

					if (!hRes.quota && !hRes.error) {
						for (const cand of uncachedHate) {
							const check = hRes.confirmed.get(cand.id) ?? { isHate: false, prob: 0 };
							const reason = check.isHate ? `слова ненависти в тексте: ${cand.words.slice(0, 3).join(', ')}` : '';
							store.saveMediaVerdict({
								crcKey: null,
								sha256: cand.id,
								kind: 'text',
								detector: TEXT_HATE_DETECTOR,
								detectorVer: DETECTOR_VERSIONS.textHate,
								level: check.isHate ? 'prohibited' : 'clean',
								category: check.isHate ? 'hate' : 'none',
								confidence: Number(check.prob || 0).toFixed(3),
								reason,
								raw: { ...check, words: cand.words },
							});

							if (check.isHate) {
								findings.push({
									round: cand.round,
									theme: cand.theme,
									question: cand.question,
									side: cand.side,
									file: cand.file,
									timecode: null,
									sha256: cand.id,
									level: 'prohibited',
									category: 'hate',
									status: 'confirmed',
									firstDetector: 'lexicon',
									firstResult: { words: cand.words },
									confirmDetector: TEXT_HATE_DETECTOR,
									confirmResult: check,
									themeName: cand.themeName,
									reason,
								});
							}
						}
					}
				}
			}

			// ————— Шаг 2–3. План медиафайлов + проверка кэша по crc_key до скачивания —————
			const visualRefs = [];

			if (pack.logoItem) {
				// Обложку проверяем первой, но авторской пометкой 18+ она считается
				// только если само название пака помечено 18+ (textScan.packRisk)
				visualRefs.push({ ...pack.logoItem, themeRisk: textScan.packRisk });
			}

			for (const item of pack.resolved) {
				if (item.kind === 'image' || item.kind === 'video') {
					const tKey = `${item.round}:${item.theme}`;
					visualRefs.push({ ...item, themeRisk: themeRisk.get(tKey) ?? 0 });
				}
			}

			// Сортируем: обложка и самые рисковые темы вперёд (раздел 6, шаг 5)
			visualRefs.sort((a, b) => (Boolean(b.isLogo) - Boolean(a.isLogo))
				|| (b.themeRisk - a.themeRisk) || (a.round - b.round) || (a.theme - b.theme) || (a.question - b.question));

			// Дедуплицируем физические файлы архива по entry.name + crcKey (один файл может упоминаться дважды)
			const existingFpCrcs = store.getFingerprintCrcs(row.id);
			const uniqueEntries = new Map();

			for (const ref of visualRefs) {
				const eKey = `${ref.entry.name}|${ref.crcKey}`;

				if (!uniqueEntries.has(eKey)) {
					uniqueEntries.set(eKey, {
						entry: ref.entry,
						kind: ref.kind,
						file: ref.file,
						crcKey: ref.crcKey,
						maxRisk: ref.themeRisk,
						refs: [],
					});
				}

				const rec = uniqueEntries.get(eKey);
				rec.refs.push(ref);
				if (ref.themeRisk > rec.maxRisk) {
					rec.maxRisk = ref.themeRisk;
				}
			}

			// Оцениваем, сколько файлов реально придётся читать из архива
			const audioClipsByTheme = new Map();

			if (!opts.noAudio) {
				for (const item of pack.resolved) {
					const tKey = `${item.round}:${item.theme}`;
					const risk = themeRisk.get(tKey) ?? 0;

					if (risk < MOD_CONFIG.audioCheckMinRisk) {
						continue;
					}

					if ((item.kind === 'audio' || item.kind === 'video') && item.entry.size <= MOD_CONFIG.audioSizeLimitBytes) {
						if (!audioClipsByTheme.has(tKey)) {
							audioClipsByTheme.set(tKey, {
								round: item.round,
								roundName: item.roundName,
								theme: item.theme,
								themeName: item.themeName,
								items: [],
							});
						}
						audioClipsByTheme.get(tKey).items.push(item);
					}
				}
			}

			let needReadCount = 0;
			const keptFpCrcs = new Set();

			for (const rec of uniqueEntries.values()) {
				const crcRows = store.getVerdictsByCrc(rec.crcKey);
				const hasAdult = rec.kind === 'image' && Boolean(findCachedAdultFirst(crcRows));
				const needMemeHere = needMemes && rec.maxRisk < 2 && rec.refs.some(r => !r.isLogo);
				const hasMeme = !needMemeHere || (rec.kind === 'image' && Boolean(findCachedMeme(crcRows)));
				const hasFpHere = existingFpCrcs.has(rec.crcKey);
				rec.crcCachedRows = crcRows;
				rec.canSkipRead = hasFpHere && hasAdult && hasMeme && rec.kind === 'image';

				if (rec.canSkipRead) {
					keptFpCrcs.add(rec.crcKey);
				} else {
					needReadCount++;
				}
			}

			for (const grp of audioClipsByTheme.values()) {
				needReadCount += grp.items.length;
			}

			const deliveryMode = await pack.prepareDelivery(needReadCount);

			// ————— Шаг 4. Извлечение, подготовка JPEG 768 px, pHash64 и отпечатки (в prepJobs потоков) —————
			const units = []; // единицы для проверки (картинка или кадр)
			const fingerprintRows = [];
			const audioRawByTheme = new Map();
			let filesUnread = pack.missingCount;
			const filesTotal = uniqueEntries.size;
			let unitsCapped = false;

			const entryList = [...uniqueEntries.values()];
			const prepJobs = Math.max(1, MOD_CONFIG.prepJobs || 4);

			for (let base = 0; base < entryList.length; base += prepJobs) {
				if (units.length >= MOD_CONFIG.maxUnitsPerPack) {
					unitsCapped = true;
					break;
				}

				const wave = entryList.slice(base, base + prepJobs);
				const waveResults = await Promise.all(wave.map(async rec => {
					const primaryRef = rec.refs[0];

					if (rec.canSkipRead) {
						const cachedAdult = findCachedAdultFirst(rec.crcCachedRows);
						const cachedMeme = findCachedMeme(rec.crcCachedRows);
						const sha = cachedAdult?.sha256 ?? cachedMeme?.sha256 ?? `crc:${rec.crcKey}`;
						return {
							unread: 0,
							fingerprints: [],
							audioClips: [],
							units: [{
								sha256: sha,
								crcKey: rec.crcKey,
								kind: 'image',
								file: rec.file,
								timecode: null,
								jpeg: null,
								themeRisk: rec.maxRisk,
								refs: rec.refs,
								ref: primaryRef,
								isMemeRep: !primaryRef.isLogo && rec.maxRisk < 2,
								preCachedAdult: rowToVerdict(cachedAdult),
								preCachedMeme: rowToVerdict(cachedMeme),
							}],
						};
					}

					if (rec.kind === 'video' && rec.entry.size > MOD_CONFIG.videoSizeLimitBytes) {
						return { unread: 1, fingerprints: [], audioClips: [], units: [] };
					}

					let rawBuf;

					try {
						rawBuf = await pack.readEntry(rec.entry);
					} catch {
						return { unread: 1, fingerprints: [], audioClips: [], units: [] };
					}

					const audioClips = [];

					if (!opts.noAudio && rec.kind === 'video' && rec.entry.size <= MOD_CONFIG.audioSizeLimitBytes) {
						for (const ref of rec.refs) {
							const tKey = `${ref.round}:${ref.theme}`;
							if (audioClipsByTheme.has(tKey)) {
								audioClips.push({
									tKey,
									clip: {
										buffer: rawBuf,
										file: ref.file,
										crcKey: rec.crcKey,
										round: ref.round,
										theme: ref.theme,
										question: ref.question,
										side: ref.side,
									},
								});
							}
						}
					}

					const isGif = /\.gif$/i.test(rec.file);
					const fps = [];
					const outUnits = [];

					try {
						if (rec.kind === 'image' && !isGif) {
							const prep = await prepareImage(rawBuf, rec.file, packTemp);

							for (const ref of rec.refs) {
								if (!ref.isLogo) {
									fps.push({
										round: ref.round,
										theme: ref.theme,
										question: ref.question,
										side: ref.side,
										kind: 'image',
										frameIdx: 0,
										crcKey: rec.crcKey,
										sha256: prep.fileSha256,
										phash64: prep.phash64,
										answerNorm: skeleton(ref.answer),
									});
								}
							}

							outUnits.push({
								sha256: prep.fileSha256,
								crcKey: rec.crcKey,
								kind: 'image',
								file: rec.file,
								timecode: null,
								jpeg: prep.jpeg,
								themeRisk: rec.maxRisk,
								refs: rec.refs,
								ref: primaryRef,
								isMemeRep: !primaryRef.isLogo && rec.maxRisk < 2,
							});
						} else {
							const prep = await prepareVideoFrames(rawBuf, rec.file, packTemp, {
								stepSec: MOD_CONFIG.videoFrameStepSec,
								maxFrames: isGif ? MOD_CONFIG.maxFramesPerGif : MOD_CONFIG.maxFramesPerVideo,
								dedupHamming: MOD_CONFIG.frameDedupHamming,
							});

							for (const frame of prep.frames) {
								if (frame.anchorIdx !== null) {
									for (const ref of rec.refs) {
										if (!ref.isLogo) {
											fps.push({
												round: ref.round,
												theme: ref.theme,
												question: ref.question,
												side: ref.side,
												kind: isGif ? 'image' : 'video_frame',
												frameIdx: frame.anchorIdx,
												crcKey: rec.crcKey,
												sha256: frame.sha256,
												phash64: frame.phash64,
												answerNorm: skeleton(ref.answer),
											});
										}
									}
								}

								outUnits.push({
									sha256: frame.sha256,
									crcKey: rec.crcKey,
									kind: isGif && prep.frames.length === 1 ? 'image' : 'frame',
									file: rec.file,
									timecode: frame.t,
									jpeg: frame.jpeg,
									themeRisk: rec.maxRisk,
									refs: rec.refs,
									ref: primaryRef,
									isMemeRep: frame.isMemeRep && !primaryRef.isLogo && rec.maxRisk < 2,
								});
							}
						}

						return { unread: 0, fingerprints: fps, audioClips, units: outUnits };
					} catch {
						return { unread: 1, fingerprints: [], audioClips, units: [] };
					}
				}));

				for (const item of waveResults) {
					filesUnread += item.unread;
					fingerprintRows.push(...item.fingerprints);

					for (const { tKey, clip } of item.audioClips) {
						if (!audioRawByTheme.has(tKey)) audioRawByTheme.set(tKey, []);
						audioRawByTheme.get(tKey).push(clip);
					}

					for (const unit of item.units) {
						if (units.length < MOD_CONFIG.maxUnitsPerPack) {
							units.push(unit);
						} else {
							unitsCapped = true;
						}
					}
				}
			}

			// Читаем standalone аудиофайлы рисковых тем
			if (!opts.noAudio) {
				for (const [tKey, grp] of audioClipsByTheme.entries()) {
					for (const item of grp.items) {
						if (item.kind !== 'audio') continue;
						try {
							const buf = await pack.readEntry(item.entry);
							if (!audioRawByTheme.has(tKey)) audioRawByTheme.set(tKey, []);
							audioRawByTheme.get(tKey).push({
								buffer: buf,
								file: item.file,
								crcKey: item.crcKey,
								round: item.round,
								theme: item.theme,
								question: item.question,
								side: item.side,
							});
						} catch {
							// пропускаем нечитаемый клип
						}
					}
				}
			}

			// Сохраняем локальные медиа-отпечатки (шаг М3.1); для пропущенных по crc_key файлов
			// сохраняем прежние строки, чтобы при перезаливе с парой правок не терять отпечатки
			if (fingerprintRows.length > 0) {
				store.saveFingerprints(row.id, fingerprintRows, { keepCrcs: keptFpCrcs });
				stats.fingerprints = fingerprintRows.length;
			}

			// Дедуплицируем единицы по sha256 внутри одного пака (чтобы не слать дубль дважды)
			const uniqueUnits = new Map();
			for (const unit of units) {
				if (!uniqueUnits.has(unit.sha256)) {
					uniqueUnits.set(unit.sha256, unit);
				}
			}

			// ————— Шаг 5. Первый проход 18+ (кэш по sha256 → параллельно decision-2 и Flash-Lite) —————
			const { primary: flashPrimary, second: flashSecond } = flashPairForPack(row.id);
			const firstVerdicts = new Map();
			const uncachedRisky = [];
			const uncachedNormal = [];

			for (const unit of uniqueUnits.values()) {
				const existing = unit.preCachedAdult ?? rowToVerdict(findCachedAdultFirst(store.getVerdictsBySha(unit.sha256)));

				if (existing) {
					firstVerdicts.set(unit.sha256, existing);
					stats.cachedHits++;
					continue;
				}

				if (!unit.jpeg) {
					continue;
				}

				if (unit.themeRisk >= 2) {
					uncachedRisky.push(unit);
				} else {
					uncachedNormal.push(unit);
				}
			}

			const persistVerdict = (item, verdict) => {
				firstVerdicts.set(item.sha256, verdict);
				store.saveMediaVerdict({
					crcKey: item.crcKey,
					sha256: item.sha256,
					kind: item.kind,
					detector: verdict.detector,
					detectorVer: verdict.detectorVer,
					algoVer: ALGO_VERSION,
					level: verdict.level,
					category: verdict.category,
					confidence: verdict.confidence,
					reason: verdict.reason,
					raw: verdict.raw,
				});
			};

			// Распределяем обычные единицы между decision-2 и Flash-Lite (раздел 17.8):
			// у decision-2 узкий 50K TPM (~80 карт/мин), у Flash-Lite — 250K TPM (~600 карт/мин).
			// Поэтому пока живы Flash-Lite, отдаём decision-2 не больше decisionPerPackCap (64 ед. —
			// влезает в одну минуту TPM без простоев), а остаток уходит быстрыми пачками по 64
			// в Flash-Lite; если обе Flash-Lite кончились — всё обычное забирает decision-2.
			const normalForDecision = [];
			const normalForFlash = [];
			const hasAnyFlash = isFlashAvailable(flashPrimary) || isFlashAvailable(flashSecond);

			if (isAdultDecisionAvailable()) {
				if (!hasAnyFlash) {
					normalForDecision.push(...uncachedNormal);
				} else {
					const cap = Math.min(MOD_CONFIG.decisionPerPackCap, uncachedNormal.length);
					normalForDecision.push(...uncachedNormal.slice(0, cap));
					normalForFlash.push(...uncachedNormal.slice(cap));
				}
			} else {
				normalForFlash.push(...uncachedNormal);
			}

			const flashQueue = [...uncachedRisky, ...normalForFlash];
			const prepSec = ((Date.now() - started) / 1000).toFixed(1);
			log(`  #${row.id}: подготовлено ${uniqueUnits.size} ед. (кэш=${firstVerdicts.size}, flash=${flashQueue.length}, dec2=${normalForDecision.length}), ${deliveryMode}, ${prepSec}с`);

			const runFlashLane = async () => {
				for (const batch of chunk(flashQueue, MOD_CONFIG.flashBatchSize)) {
					if (getTransportErrorStreak() >= MOD_NETWORK_STREAK_LIMIT) {
						break;
					}
					const pickFlash = () => {
						if (isFlashAvailable(flashPrimary)) return flashPrimary;
						if (isFlashAvailable(flashSecond)) return flashSecond;
						if (isFlashAvailable(flashPrimary, { ignoreCooldown: true })) return flashPrimary;
						if (isFlashAvailable(flashSecond, { ignoreCooldown: true })) return flashSecond;
						return null;
					};

					const model = pickFlash();

					if (!model) {
						stats.quotaExhausted = true;
						break;
					}

					const alt = model === flashPrimary ? flashSecond : flashPrimary;
					const hasAlt = isFlashAvailable(alt);
					const res = await checkFlashBatch(model, batch, {
						onVerdict: persistVerdict,
						onUsage: trackModUsage,
						longOverloadRetry: !hasAlt,
					});

					if (res.quota || res.overloaded) {
						if (res.overloaded) {
							log(`  #${row.id}: ${model} перегружена (503) — переключаю пачку на ${alt}`);
						}

						if (isFlashAvailable(alt, { ignoreCooldown: true })) {
							const retryRes = await checkFlashBatch(alt, batch, {
								onVerdict: persistVerdict,
								onUsage: trackModUsage,
								longOverloadRetry: true,
							});
							if (retryRes.quota) {
								stats.quotaExhausted = true;
								break;
							}
						} else if (res.quota) {
							stats.quotaExhausted = true;
							break;
						}
					}
				}
			};

			const runDecisionLane = async () => {
				for (const batch of chunk(normalForDecision, MOD_CONFIG.decisionBatchSize)) {
					if (getTransportErrorStreak() >= MOD_NETWORK_STREAK_LIMIT) {
						break;
					}
					if (!isAdultDecisionAvailable()) {
						// Откат остатка на Flash-Lite, если у decision-2 кончились сутки
						const fallbackModel = isFlashAvailable(flashPrimary)
							? flashPrimary
							: (isFlashAvailable(flashSecond) ? flashSecond : null);

						if (fallbackModel) {
							const fb = await checkFlashBatch(fallbackModel, batch, {
								onVerdict: persistVerdict,
								onUsage: trackModUsage,
							});
							if (fb.quota) {
								stats.quotaExhausted = true;
								break;
							}
						} else {
							stats.quotaExhausted = true;
							break;
						}
						continue;
					}

					const res = await checkDecisionAdultBatch(batch, {
						onVerdict: persistVerdict,
						onUsage: trackModUsage,
					});

					if (res.quota) {
						stats.quotaExhausted = true;
						break;
					}
				}
			};

			await Promise.all([runFlashLane(), runDecisionLane()]);

			// ————— Шаги 6–8. Второй взгляд + подтверждение (Вариант А) + early exit —————
			const candidates = [];
			const seenMatureFile = new Set();

			for (const unit of units) {
				const first = firstVerdicts.get(unit.sha256);

				if (!first) {
					continue;
				}

				if (isFirstPassCandidate(first)) {
					candidates.push({ unit, first });
				} else if (first.level === 'mature') {
					// Дедуплицируем mature по физическому файлу (у видео может сработать
					// несколько кадров подряд — в улики кладём первый кадр)
					const matureKey = `${unit.file}|${unit.ref.round}|${unit.ref.theme}|${unit.ref.question}|${unit.ref.side}`;
					if (seenMatureFile.has(matureKey)) {
						continue;
					}
					seenMatureFile.add(matureKey);

					// mature первого прохода второй взгляд не зовёт (раздел 6, шаг 6)
					findings.push({
						round: unit.ref.round,
						theme: unit.ref.theme,
						question: unit.ref.question,
						side: unit.ref.side,
						file: unit.file,
						timecode: unit.timecode,
						sha256: unit.sha256,
						level: 'mature',
						category: first.category !== 'none' ? first.category : 'suggestive',
						status: 'confirmed',
						firstDetector: first.detector,
						firstResult: first,
						confirmDetector: null,
						confirmResult: null,
						themeName: unit.ref.themeName,
						reason: first.reason,
					});
				}
			}

			// Сортируем кандидатов от самых рисковых тем и блокировок к остальным
			candidates.sort((a, b) => (b.unit.themeRisk - a.unit.themeRisk)
				|| ((b.first.level === 'blocked') - (a.first.level === 'blocked')));

			let confirmedProhibited = findings.some(f => f.status === 'confirmed' && f.level === 'prohibited');
			const seenCandidateSha = new Set();

			for (const { unit, first } of candidates) {
				if (seenCandidateSha.has(unit.sha256)) {
					continue;
				}
				seenCandidateSha.add(unit.sha256);

				// Шаг 8: как только в паке есть одна подтверждённая prohibited-находка,
				// второй взгляд больше не зовётся (экономим квоту)
				if (confirmedProhibited) {
					break;
				}

				// Загружаем jpeg, если картинка пришла из пре-кэша crc_key
				if (!unit.jpeg) {
					try {
						const rawBuf = await pack.readEntry(unit.ref.entry);
						unit.jpeg = (await prepareImage(rawBuf, unit.file, packTemp)).jpeg;
					} catch {
						// без jpeg не можем позвать второй взгляд
					}
				}

				const secondModel = first.detector === flashPrimary
					? (isFlashAvailable(flashSecond) ? flashSecond : flashPrimary)
					: (isFlashAvailable(flashPrimary) ? flashPrimary : flashSecond);
				const secondAlt = secondModel === flashPrimary ? flashSecond : flashPrimary;

				const shaRows = store.getVerdictsBySha(unit.sha256);
				let second = rowToVerdict(findCachedFlashSecond(shaRows));

				if (second) {
					stats.cachedHits++;
				} else if (unit.jpeg && isFlashAvailable(secondModel, { ignoreCooldown: true })) {
					let sRes = await checkFlashSingle(secondModel, unit, {
						theme: unit.ref.themeName,
						text: unit.ref.text,
						answer: unit.ref.answer,
					}, { onUsage: trackModUsage, longOverloadRetry: !isFlashAvailable(secondAlt) });

					if ((sRes.quota || sRes.overloaded) && isFlashAvailable(secondAlt, { ignoreCooldown: true })) {
						sRes = await checkFlashSingle(secondAlt, unit, {
							theme: unit.ref.themeName,
							text: unit.ref.text,
							answer: unit.ref.answer,
						}, { onUsage: trackModUsage, longOverloadRetry: true });
					}

					if (sRes.quota) {
						stats.quotaExhausted = true;
					} else if (sRes.verdict) {
						second = sRes.verdict;
						store.saveMediaVerdict({
							crcKey: unit.crcKey,
							sha256: unit.sha256,
							kind: unit.kind,
							detector: second.detector,
							detectorVer: second.detectorVer,
							algoVer: ALGO_VERSION,
							level: second.level,
							category: second.category,
							confidence: second.confidence,
							reason: second.reason,
							raw: second.raw,
						});
					}
				}

				// Если второй взгляд сказал prohibited, а пометки автора (риск 3) нет
				// и первый проход был НЕ от decision-2 — спрашиваем decision-2 single (Вариант А)
				let confirm = rowToVerdict(store.getVerdictBySha(unit.sha256, ADULT_DECISION_SINGLE_DETECTOR));

				if (confirm) {
					stats.cachedHits++;
				} else if (
					second?.level === 'prohibited'
					&& unit.themeRisk < 3
					&& first.detector !== ADULT_DECISION_DETECTOR
					&& unit.jpeg
					&& isAdultDecisionAvailable()
				) {
					const cRes = await checkDecisionAdultSingle(unit, {
						theme: unit.ref.themeName,
						text: unit.ref.text,
						answer: unit.ref.answer,
					}, { onUsage: trackModUsage });

					if (!cRes.quota && cRes.verdict) {
						confirm = cRes.verdict;
						store.saveMediaVerdict({
							crcKey: unit.crcKey,
							sha256: unit.sha256,
							kind: unit.kind,
							detector: confirm.detector,
							detectorVer: confirm.detectorVer,
							algoVer: ALGO_VERSION,
							level: confirm.level,
							category: confirm.category,
							confidence: confirm.confidence,
							reason: confirm.reason,
							raw: confirm.raw,
						});
					}
				}

				const resolved = resolveCandidate({
					first,
					second,
					confirm,
					themeRisk: unit.themeRisk,
				});

				if (resolved.level !== 'clean') {
					findings.push({
						round: unit.ref.round,
						theme: unit.ref.theme,
						question: unit.ref.question,
						side: unit.ref.side,
						file: unit.file,
						timecode: unit.timecode,
						sha256: unit.sha256,
						level: resolved.level,
						category: resolved.category,
						status: resolved.status,
						firstDetector: first.detector,
						firstResult: first,
						confirmDetector: resolved.confirmDetector,
						confirmResult: resolved.confirmResult,
						themeName: unit.ref.themeName,
						reason: resolved.reason,
					});

					if (resolved.status === 'confirmed' && resolved.level === 'prohibited') {
						confirmedProhibited = true;
					}
				}
			}

			// ————— Аудио рисковых тем на `hate` (`gemini-transcribe-1`) —————
			if (!opts.noAudio && audioRawByTheme.size > 0) {
				for (const [tKey, clips] of audioRawByTheme.entries()) {
					const meta = audioClipsByTheme.get(tKey);
					const aRes = await checkThemeAudioHate({
						round: meta.round,
						roundName: meta.roundName,
						theme: meta.theme,
						themeName: meta.themeName,
						clips,
					}, packTemp, {
						getCached: (sha, det) => store.getVerdictBySha(sha, det),
						saveVerdict: v => store.saveMediaVerdict({ ...v, algoVer: ALGO_VERSION }),
						onUsage: trackModUsage,
					});

					if (aRes.cached) {
						stats.cachedHits++;
					}

					if (aRes.findings.length > 0) {
						findings.push(...aRes.findings);
					}
				}
			}

			// ————— Мемы: визуальный слой чистых JPEG (`gemini-decision-2`, шаг М3.3) —————
			let memesResult = null;

			if (needMemes) {
				// Отбираем по 1 представительной единице на медиавопрос, исключая темы 18+
				// и любые картинки, которые 18+ назвал prohibited/blocked
				const flaggedSha = new Set(
					findings
						.filter(f => f.level === 'prohibited')
						.map(f => f.sha256),
				);
				const byQuestion = new Map();

				for (const unit of units) {
					if (!unit.isMemeRep || unit.themeRisk >= 2 || flaggedSha.has(unit.sha256)) {
						continue;
					}

					const first = firstVerdicts.get(unit.sha256);
					if (first?.level === 'prohibited' || first?.level === 'blocked') {
						continue;
					}

					for (const ref of unit.refs) {
						if (ref.isLogo) continue;
						const qKey = `${ref.round}:${ref.theme}:${ref.question}`;
						const prev = byQuestion.get(qKey);

						if (!prev || (prev.side === 'answer' && ref.side === 'question')) {
							byQuestion.set(qKey, { qKey, side: ref.side, unit });
						}
					}
				}

				const memeVerdicts = new Map();
				const uncachedMeme = [];
				const seenMemeSha = new Set();

				for (const { unit } of byQuestion.values()) {
					if (seenMemeSha.has(unit.sha256)) continue;
					seenMemeSha.add(unit.sha256);

					const cached = unit.preCachedMeme ?? rowToVerdict(store.getVerdictBySha(unit.sha256, MEME_DECISION_DETECTOR));

					if (cached) {
						memeVerdicts.set(unit.sha256, cached);
						stats.cachedHits++;
					} else if (unit.jpeg) {
						uncachedMeme.push(unit);
					}
				}

				if (uncachedMeme.length > 0 && isMemeDecisionAvailable()) {
					for (const batch of chunk(uncachedMeme, MOD_CONFIG.memeBatchSize)) {
						if (getTransportErrorStreak() >= MOD_NETWORK_STREAK_LIMIT) {
							break;
						}
						const mRes = await checkDecisionMemeBatch(batch, {
							onUsage: trackMemeUsage,
							onVerdict: (item, verdict) => {
								memeVerdicts.set(item.sha256, verdict);
								store.saveMediaVerdict({
									crcKey: item.crcKey,
									sha256: item.sha256,
									kind: item.kind,
									detector: verdict.detector,
									detectorVer: verdict.detectorVer,
									algoVer: MEME_ALGO_VERSION,
									level: verdict.level,
									category: verdict.category,
									confidence: verdict.confidence,
									reason: verdict.reason,
									raw: verdict.raw,
								});
							},
						});

						if (mRes.quota) {
							break;
						}
					}
				}

				const mediaQuestions = [...byQuestion.values()].map(entry => ({
					qKey: entry.qKey,
					sha256: entry.unit.sha256,
				}));

				const totalMediaQuestions = new Set(
					pack.resolved
						.filter(item => item.kind === 'image' || item.kind === 'video')
						.map(item => `${item.round}:${item.theme}:${item.question}`),
				).size;

				const existingTextShare = row.existingMeme?.text_share ?? null;
				const computed = computePackMemes({
					totalQuestions: pack.questions.length || row.question_count || mediaQuestions.length,
					totalMediaQuestions,
					mediaQuestions,
					memeVerdicts,
					otherMemesShare: row.otherMemesShare,
					textShare: existingTextShare,
				});

				memesResult = {
					...computed,
					textShare: existingTextShare,
					algoVer: MEME_ALGO_VERSION,
					contentKey: pack.contentKey,
					checkedAt: Date.now(),
				};
			}

			// ————— Итог пака и запись в базы —————
			const checkedUnits = [...uniqueUnits.values()].filter(u => firstVerdicts.has(u.sha256)).length;
			const incomplete = unitsCapped || checkedUnits < uniqueUnits.size;
			const verdict = computePackVerdict({
				findings,
				filesTotal,
				filesChecked: checkedUnits,
				filesUnread,
				offsiteCount: pack.offsiteCount,
				incomplete,
			});

			const modRecord = {
				state: verdict.state,
				level: verdict.level,
				algoVer: ALGO_VERSION,
				contentKey: pack.contentKey,
				checkedAt: Date.now(),
				filesTotal,
				filesChecked: checkedUnits,
				filesUnread,
				summary: {
					...verdict.summary,
					firstPassVer: FIRST_PASS_VERSION,
				},
			};

			store.savePackResult(key, { mod: modRecord, findings, memes: memesResult });

			if (!opts.dry) {
				await store.syncPackToRemote(key, { mod: modRecord, findings, memes: memesResult });
			}

			const sec = ((Date.now() - started) / 1000).toFixed(1);
			const memeStr = memesResult
				? ` | мемы=${Math.round(memesResult.totalShare * 100)}% (${memesResult.state})`
				: '';
			const catStr = verdict.summary.categories.length > 0
				? ` [${verdict.summary.categories.join(', ')}]`
				: '';
			log(`#${row.id} ${row.name}: ${verdict.state}${catStr}${memeStr} | ед=${checkedUnits}/${uniqueUnits.size}, отп=${stats.fingerprints}, API=${stats.requests}, кэш=${stats.cachedHits}, ${deliveryMode}, ${sec}с`);

			return {
				skipped: false,
				state: verdict.state,
				memeState: memesResult?.state ?? null,
				candidatesCount: candidates.length,
				confirmedCount: verdict.summary.confirmed ?? 0,
				reviewCount: verdict.summary.review ?? 0,
				requests: stats.requests,
				cachedHits: stats.cachedHits,
				fingerprints: stats.fingerprints,
				quotaExhausted: stats.quotaExhausted,
			};
		});
	} finally {
		fs.rmSync(packTemp, { recursive: true, force: true });
	}
}

/** Главная точка входа CLI (`scripts/moderation.js`). */
export async function run(argv = process.argv.slice(2), log = console.log) {
	const opts = parseArgs(argv);
	const store = openModerationStore();

	try {
		if (opts.status) {
			const rep = store.statusReport();
			log('=== Состояние moderation.db ===');
			log('18+ паки:', rep.modCounts.map(r => `${r.state}=${r.cnt}`).join(', ') || 'пусто');
			log('Мемность паки:', rep.memeCounts.map(r => `${r.state}=${r.cnt}`).join(', ') || 'пусто');
			log(`Вердиктов файлов: ${rep.verdicts}, отпечатков: ${rep.fingerprints}, улик: ${rep.findings}`);
			if (rep.todayUsage.length > 0) {
				log('Расход API за сегодня:');
				for (const u of rep.todayUsage) {
					log(`  [${u.key_tag}] ${u.model}: ${u.requests} req, ${Math.round(u.tokens / 1000)}K tok${u.quota_hits ? `, 429=${u.quota_hits}` : ''}`);
				}
			}
			return rep;
		}

		if (opts.syncOnly) {
			const synced = await store.syncAllLocalToRemote(log);
			if ((synced.mods + synced.memes) > 0) {
				await purgeVpsCache().catch(() => {});
			}
			log(`[модерация] синхронизировано с БД сайта: 18+=${synced.mods}, мемы=${synced.memes}.`);
			return { synced };
		}

		if (opts.memesOnly) {
			if (!config.geminiModKey && !config.geminiKey) {
				throw new Error('нет ключа Gemini (GEMINI_MOD_KEY или GEMINI_API_KEY)');
			}
		} else {
			if (!config.geminiModKey) {
				throw new Error('нет ключа модерации: положите его в data/gemini-mod-key.txt или GEMINI_MOD_KEY');
			}
			enforceIndexingReserve(store, log);
		}

		const queue = selectModerationQueue(store, {
			packIds: opts.packIds,
			limit: opts.limit,
			force: opts.force,
			needMemes: !opts.noMemes,
			memesOnly: opts.memesOnly,
			order: opts.order,
			freshDays: opts.freshDays,
			recheckClean: opts.recheckClean,
		});

		if (queue.length === 0) {
			log('[модерация] очередь пуста — все выбранные паки уже проверены.');
			return { processed: 0, skipped: 0, failed: 0, requests: 0 };
		}

		const started = Date.now();
		const deadline = opts.minutes > 0 ? started + opts.minutes * 60_000 : Infinity;
		const modeLabel = opts.memesOnly ? ` [только мемы + отпечатки, 18+ на паузе, порядок=${opts.order === 'default' ? 'popular' : opts.order}]` : '';
		log(`[модерация] старт: ${queue.length} паков${modeLabel}${opts.dry ? ' (--dry, без D1)' : ''}${opts.force ? ' (--force)' : ''}${opts.noMemes ? ' (--no-memes)' : ''}`);

		const totals = {
			processed: 0,
			skipped: 0,
			failed: 0,
			requests: 0,
			fingerprints: 0,
			candidates: 0,
			confirmed: 0,
			reviewFindings: 0,
			states: {},
		};

		let stoppedBy = null;
		let stopReason = null;

		for (const row of queue) {
			if (Date.now() >= deadline) {
				stoppedBy = 'timeout';
				log('[модерация] время запуска вышло — завершаюсь штатно.');
				break;
			}

			if (getTransportErrorStreak() >= MOD_NETWORK_STREAK_LIMIT) {
				stoppedBy = 'network';
				stopReason = getLastTransportError() || 'сетевые ошибки подряд';
				log(`[модерация] сеть/прокси Gemini недоступны (${getTransportErrorStreak()} сетевых ошибок подряд: ${stopReason}) — завершаюсь досрочно.`);
				break;
			}

			try {
				const res = opts.memesOnly
					? await processPackMemesOnly(row, store, opts, log)
					: await processPack(row, store, opts, log);
				totals.requests += res.requests ?? 0;
				totals.fingerprints += res.fingerprints ?? 0;
				totals.candidates += res.candidatesCount ?? 0;
				totals.confirmed += res.confirmedCount ?? 0;
				totals.reviewFindings += res.reviewCount ?? 0;

				if (res.skipped) {
					totals.skipped++;
				} else {
					totals.processed++;
					totals.states[res.state] = (totals.states[res.state] ?? 0) + 1;
				}

				if (res.networkBroken || getTransportErrorStreak() >= MOD_NETWORK_STREAK_LIMIT) {
					stoppedBy = 'network';
					stopReason = getLastTransportError() || 'сетевые ошибки подряд';
					log(`[модерация] сеть/прокси Gemini недоступны (${getTransportErrorStreak()} сетевых ошибок подряд: ${stopReason}) — завершаюсь досрочно.`);
					break;
				}

				if (res.quotaExhausted) {
					stoppedBy = 'quota';
					log('[модерация] суточные квоты моделей модерации исчерпаны — завершаюсь штатно.');
					break;
				}
			} catch (error) {
				totals.failed++;
				log(`#${row.id} ${row.name}: ОШИБКА — ${String(error?.message ?? error).slice(0, 140)}`);

				if (getTransportErrorStreak() >= MOD_NETWORK_STREAK_LIMIT) {
					stoppedBy = 'network';
					stopReason = getLastTransportError() || String(error?.message ?? error).slice(0, 140);
					log(`[модерация] сеть/прокси Gemini недоступны (${getTransportErrorStreak()} сетевых ошибок подряд: ${stopReason}) — завершаюсь досрочно.`);
					break;
				}
			}
		}

		if (!opts.dry && totals.processed > 0) {
			await purgeVpsCache().catch(() => {});
		}

		const elapsed = ((Date.now() - started) / 1000).toFixed(1);
		const statesLine = Object.entries(totals.states).map(([k, v]) => `${k}=${v}`).join(', ');
		const remainders = buildQuotaRemainders(store);
		const quotaLine = [
			`3.5-FL=${remainders['gemini-3.5-flash-lite']?.left ?? '?'}/${remainders['gemini-3.5-flash-lite']?.limit ?? 500}`,
			`3.1-FL=${remainders['gemini-3.1-flash-lite']?.left ?? '?'}/${remainders['gemini-3.1-flash-lite']?.limit ?? 500}`,
			`dec2=${remainders['gemini-decision-2']?.left ?? '?'}/${remainders['gemini-decision-2']?.limit ?? 10000}`,
			`tr1=${remainders['gemini-transcribe-1']?.left ?? '?'}/${remainders['gemini-transcribe-1']?.limit ?? 1000}`,
		].join(', ');
		const reviewPacks = totals.states.review ?? 0;
		log(`[модерация] готово за ${elapsed}с: проверено ${totals.processed} (${statesLine || '—'}), пропущено ${totals.skipped}, ошибок ${totals.failed}, запросов API ${totals.requests}, отпечатков ${totals.fingerprints}`);
		log(`[модерация] отчёт: проверено=${totals.processed}, кандидатов=${totals.candidates}, подтверждено=${totals.confirmed}, в REVIEW=${reviewPacks} (улик ${totals.reviewFindings}), остаток квот: ${quotaLine}`);

		const summaryReport = {
			day: quotaDay(),
			finishedAt: Date.now(),
			elapsedSec: Number(elapsed),
			...(stoppedBy ? { stoppedBy } : {}),
			...(stopReason ? { stopReason } : {}),
			...totals,
			reviewPacks,
			quotas: remainders,
		};

		if (opts.reportPath) {
			fs.mkdirSync(path.dirname(path.resolve(opts.reportPath)), { recursive: true });
			fs.writeFileSync(opts.reportPath, JSON.stringify(summaryReport, null, 2), 'utf8');
		}

		return summaryReport;
	} finally {
		closeSteamSession();
		store.close();
	}
}
