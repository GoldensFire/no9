// Ускоренный проход одного пака в режиме `--memes-only` (18+ приостановлена):
//   1. Снимает локальные медиа-отпечатки (`media_fingerprints`: sha256 + phash64 +
//      answer_norm) для антиплагиата М5а (приоритет № 2);
//   2. Классифицирует визуальную мемность чистых картинок и стоп-кадров видео
//      на всех доступных бесплатных моделях параллельно (`meme-visual.js`:
//      3.5-FL[mod], 3.1-FL[mod], 3.1-FL[main], decision-2[mod]);
//   3. Классифицирует аудио-слой мемности (`audio-meme.js`: `gemini-transcribe-1`
//      + `gemini-decision-2` с `MEME_AUDIO_RUBRIC`) для аудиовопросов и видеоклипов,
//      не помеченных визуально как мемы;
//   4. Записывает только `pack_memes` (не трогая `pack_moderation` и `pack_findings`).
//
// Только Node (в cf/src/** не импортируется).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getTransportErrorStreak, keyTagOf } from '../gemini/transport.js';
import { skeleton } from '../plagiarism.js';
import { MOD_CONFIG, isMemeVisualDetector } from './config.js';
import { MEME_ALGO_VERSION } from './version.js';
import { scanPackText } from './lexicon.js';
import { withModerationPack } from './fetch.js';
import { prepareImage, prepareVideoFrames } from './frames.js';
import { checkVisualMemesAllLanes } from './detectors/meme-visual.js';
import { checkPackAudioMemes } from './detectors/audio-meme.js';
import { computePackMemes } from './verdict.js';
import { isPackUpToDate } from './queue.js';

const MEME_ONLY_VIDEO_MAX_FRAMES = 8;
const MEME_ONLY_PREP_JOBS = 4;
const NETWORK_STREAK_LIMIT = 10;

function findCachedMemeRow(rows) {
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

/**
 * Прогнать один пак в режиме `--memes-only` (визуальные мемы + аудио-мемы + отпечатки pHash).
 */
export async function processPackMemesOnly(row, store, opts, log) {
	const started = Date.now();
	const key = row.packKey;

	if (isPackUpToDate(row.existingMod, row.existingMeme, {
		memesOnly: true,
		force: opts.force,
		fileTs: row.file_ts,
		recheck: row.recheck,
	})) {
		log(`#${row.id} ${row.name}: мемы уже посчитаны (${Math.round((row.existingMeme.total_share || 0) * 100)}%, ${row.existingMeme.state}), пропуск`);
		return { skipped: true, requests: 0, quotaExhausted: false };
	}

	const stats = {
		requests: 0,
		cachedHits: 0,
		fingerprints: 0,
		quotaExhausted: false,
		networkBroken: false,
	};

	const trackUsage = info => {
		stats.requests++;
		const tag = info?.apiKey ? keyTagOf(info.apiKey) : 'mod';
		store.recordUsage(tag, info.model, info);
	};

	const packTemp = fs.mkdtempSync(path.join(os.tmpdir(), `fp-meme-${row.id}-`));

	try {
		return await withModerationPack(row, packTemp, async pack => {
			// Локальный словарь (0 API): нужен только чтобы не слать картинки из явных тем 18+
			const textScan = scanPackText(
				[...pack.questions, ...pack.resolved],
				row.name ?? row.file_name ?? '',
			);
			const themeRisk = textScan.themeRisk;

			// 1. Визуальные файлы (без обложки — для мемов и отпечатков нужны вопросы)
			const visualRefs = [];

			for (const item of pack.resolved) {
				if (item.kind === 'image' || item.kind === 'video') {
					const tKey = `${item.round}:${item.theme}`;
					visualRefs.push({ ...item, themeRisk: themeRisk.get(tKey) ?? 0 });
				}
			}

			visualRefs.sort((a, b) => (a.round - b.round) || (a.theme - b.theme) || (a.question - b.question));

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

			// 2. Отбираем темы для аудио-слоя мемности (standalone audio в приоритете, затем video)
			const audioThemesMap = new Map();

			if (!opts.noAudio) {
				for (const item of pack.resolved) {
					if (item.side !== 'question') continue;
					if (item.kind !== 'audio' && item.kind !== 'video') continue;
					if (item.entry.size > MOD_CONFIG.audioSizeLimitBytes) continue;

					const tKey = `${item.round}:${item.theme}`;
					if ((themeRisk.get(tKey) ?? 0) >= 2) continue;

					if (!audioThemesMap.has(tKey)) {
						audioThemesMap.set(tKey, {
							tKey,
							round: item.round,
							roundName: item.roundName,
							theme: item.theme,
							themeName: item.themeName,
							audioCount: 0,
							items: [],
						});
					}

					const grp = audioThemesMap.get(tKey);
					if (item.kind === 'audio') grp.audioCount++;
					grp.items.push(item);
				}
			}

			const selectedAudioThemes = [...audioThemesMap.values()]
				.sort((a, b) => (b.audioCount - a.audioCount) || (a.round - b.round) || (a.theme - b.theme))
				.slice(0, MOD_CONFIG.audioMemeMaxThemesPerPack || 8);
			const selectedAudioKeys = new Set(selectedAudioThemes.map(g => g.tKey));

			// Оцениваем, сколько файлов придётся достать из архива
			let needReadCount = 0;
			const keptFpCrcs = new Set();

			for (const rec of uniqueEntries.values()) {
				const crcRows = store.getVerdictsByCrc(rec.crcKey);
				const needMemeHere = rec.maxRisk < 2;
				const hasMeme = !needMemeHere || (rec.kind === 'image' && Boolean(findCachedMemeRow(crcRows)));
				const hasFpHere = existingFpCrcs.has(rec.crcKey);
				const needVideoAudio = !opts.noAudio
					&& rec.kind === 'video'
					&& rec.entry.size <= MOD_CONFIG.audioSizeLimitBytes
					&& rec.refs.some(r => r.side === 'question' && selectedAudioKeys.has(`${r.round}:${r.theme}`));

				rec.crcCachedRows = crcRows;
				rec.canSkipRead = hasFpHere && hasMeme && !needVideoAudio && rec.kind === 'image';

				if (rec.canSkipRead) {
					keptFpCrcs.add(rec.crcKey);
				} else {
					needReadCount++;
				}
			}

			for (const grp of selectedAudioThemes) {
				needReadCount += grp.items.filter(it => it.kind === 'audio').length;
			}

			const deliveryMode = await pack.prepareDelivery(needReadCount);

			// 3. Подготовка картинок/видео (JPEG 768 px + pHash64) и сбор видео-аудиоклипов
			const units = [];
			const fingerprintRows = [];
			const audioRawByTheme = new Map();
			const entryList = [...uniqueEntries.values()];
			const prepJobs = Math.min(MEME_ONLY_PREP_JOBS, Math.max(1, MOD_CONFIG.prepJobs || 4));
			let audioTmpSeq = 0;
			const spillAudioClip = (buf, fileName) => {
				const ext = path.extname(String(fileName ?? '')).toLowerCase();
				const safeExt = /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : '.bin';
				const fp = path.join(packTemp, `aclip_${++audioTmpSeq}${safeExt}`);
				fs.writeFileSync(fp, buf);
				return fp;
			};

			for (let base = 0; base < entryList.length; base += prepJobs) {
				const wave = entryList.slice(base, base + prepJobs);
				const waveResults = await Promise.all(wave.map(async rec => {
					const primaryRef = rec.refs[0];

					if (rec.canSkipRead) {
						const cachedMeme = findCachedMemeRow(rec.crcCachedRows);
						const sha = cachedMeme?.sha256 ?? `crc:${rec.crcKey}`;
						return {
							fingerprints: [],
							audioClips: [],
							units: [{
								sha256: sha,
								crcKey: rec.crcKey,
								kind: 'image',
								file: rec.file,
								jpeg: null,
								themeRisk: rec.maxRisk,
								refs: rec.refs,
								ref: primaryRef,
								isMemeRep: rec.maxRisk < 2,
								preCachedMeme: rowToVerdict(cachedMeme),
							}],
						};
					}

					if (rec.kind === 'video' && rec.entry.size > MOD_CONFIG.videoSizeLimitBytes) {
						return { fingerprints: [], audioClips: [], units: [] };
					}

					let rawBuf;

					try {
						rawBuf = await pack.readEntry(rec.entry);
					} catch {
						return { fingerprints: [], audioClips: [], units: [] };
					}

					const audioClips = [];

					if (!opts.noAudio && rec.kind === 'video' && rec.entry.size <= MOD_CONFIG.audioSizeLimitBytes) {
						let spilledPath = null;
						for (const ref of rec.refs) {
							if (ref.side !== 'question') continue;
							const tKey = `${ref.round}:${ref.theme}`;
							if (selectedAudioKeys.has(tKey)) {
								if (!spilledPath) {
									spilledPath = spillAudioClip(rawBuf, ref.file);
								}
								audioClips.push({
									tKey,
									clip: {
										filePath: spilledPath,
										file: ref.file,
										crcKey: rec.crcKey,
										kind: 'video',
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

							outUnits.push({
								sha256: prep.fileSha256,
								crcKey: rec.crcKey,
								kind: 'image',
								file: rec.file,
								jpeg: prep.jpeg,
								themeRisk: rec.maxRisk,
								refs: rec.refs,
								ref: primaryRef,
								isMemeRep: rec.maxRisk < 2,
							});
						} else {
							const prep = await prepareVideoFrames(rawBuf, rec.file, packTemp, {
								stepSec: MOD_CONFIG.videoFrameStepSec,
								maxFrames: MEME_ONLY_VIDEO_MAX_FRAMES,
								dedupHamming: MOD_CONFIG.frameDedupHamming,
							});

							for (const frame of prep.frames) {
								if (frame.anchorIdx !== null) {
									for (const ref of rec.refs) {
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

								if (frame.isMemeRep) {
									outUnits.push({
										sha256: frame.sha256,
										crcKey: rec.crcKey,
										kind: isGif && prep.frames.length === 1 ? 'image' : 'frame',
										file: rec.file,
										jpeg: frame.jpeg,
										themeRisk: rec.maxRisk,
										refs: rec.refs,
										ref: primaryRef,
										isMemeRep: rec.maxRisk < 2,
									});
								}
							}
						}

						return { fingerprints: fps, audioClips, units: outUnits };
					} catch {
						return { fingerprints: [], audioClips, units: [] };
					}
				}));

				for (const item of waveResults) {
					fingerprintRows.push(...item.fingerprints);
					for (const { tKey, clip } of item.audioClips) {
						if (!audioRawByTheme.has(tKey)) audioRawByTheme.set(tKey, []);
						audioRawByTheme.get(tKey).push(clip);
					}
					units.push(...item.units);
				}
			}

			// Читаем standalone аудиофайлы для отобранных тем
			if (!opts.noAudio) {
				for (const grp of selectedAudioThemes) {
					for (const item of grp.items) {
						if (item.kind !== 'audio') continue;
						try {
							const buf = await pack.readEntry(item.entry);
							const filePath = spillAudioClip(buf, item.file);
							if (!audioRawByTheme.has(grp.tKey)) audioRawByTheme.set(grp.tKey, []);
							audioRawByTheme.get(grp.tKey).push({
								filePath,
								file: item.file,
								crcKey: item.crcKey,
								kind: 'audio',
								round: item.round,
								theme: item.theme,
								question: item.question,
								side: item.side,
							});
						} catch {
							// пропускаем битый клип
						}
					}
				}
			}

			// Сохраняем локальные медиа-отпечатки (антиплагиат М5а — приоритет № 2)
			if (fingerprintRows.length > 0) {
				store.saveFingerprints(row.id, fingerprintRows, { keepCrcs: keptFpCrcs });
				stats.fingerprints = fingerprintRows.length;
			}

			// 4. Визуальный слой мемности — по 1 представительной единице на вопрос, на всех моделях сразу
			const byQuestion = new Map();

			for (const unit of units) {
				if (!unit.isMemeRep || unit.themeRisk >= 2) {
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

				const cached = unit.preCachedMeme ?? rowToVerdict(findCachedMemeRow(store.getVerdictsBySha(unit.sha256)));

				if (cached) {
					memeVerdicts.set(unit.sha256, cached);
					stats.cachedHits++;
				} else if (unit.jpeg) {
					uncachedMeme.push(unit);
				}
			}

			if (uncachedMeme.length > 0) {
				const visRes = await checkVisualMemesAllLanes(uncachedMeme, {
					onUsage: trackUsage,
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

				if (visRes.quotaExhausted) {
					stats.quotaExhausted = true;
				}
				if (visRes.networkBroken) {
					stats.networkBroken = true;
				}
			}

			// 5. Аудио-слой мемности (`gemini-transcribe-1` + `gemini-decision-2`)
			// Пропускаем видеоклипы, вопрос которых уже признан мемом визуально
			const visualMemeQuestions = new Set();
			for (const { qKey, unit } of byQuestion.values()) {
				const v = memeVerdicts.get(unit.sha256);
				if (v?.level === 'meme') {
					visualMemeQuestions.add(qKey);
				}
			}

			let audioRes = {
				checkedQuestions: new Set(),
				memeQuestions: new Set(),
				memeThemes: 0,
				checkedThemes: 0,
				requests: 0,
				cachedHits: 0,
				quota: false,
			};

			if (!opts.noAudio && selectedAudioThemes.length > 0 && !stats.networkBroken && getTransportErrorStreak() < NETWORK_STREAK_LIMIT) {
				const audioGroups = [];

				for (const grp of selectedAudioThemes) {
					const rawClips = audioRawByTheme.get(grp.tKey) ?? [];
					const filtered = rawClips.filter(c => {
						if (c.kind === 'audio') return true;
						return !visualMemeQuestions.has(`${c.round}:${c.theme}:${c.question}`);
					});

					if (filtered.length > 0) {
						audioGroups.push({ ...grp, clips: filtered });
					}
				}

				if (audioGroups.length > 0) {
					audioRes = await checkPackAudioMemes(audioGroups, packTemp, {
						getCached: (sha, det) => store.getVerdictBySha(sha, det),
						saveVerdict: v => store.saveMediaVerdict({ ...v, algoVer: MEME_ALGO_VERSION }),
						onUsage: trackUsage,
					});
					stats.cachedHits += audioRes.cachedHits;
				}
			}

			// 6. Итоговая доля мемности пака (визуал + аудио + уже посчитанный текст + other:memes)
			const mediaQuestions = [...byQuestion.values()].map(entry => ({
				qKey: entry.qKey,
				sha256: entry.unit.sha256,
			}));

			const totalMediaQuestions = new Set(
				pack.resolved
					.filter(item => item.kind === 'image' || item.kind === 'video' || (!opts.noAudio && item.kind === 'audio'))
					.map(item => `${item.round}:${item.theme}:${item.question}`),
			).size;

			if (getTransportErrorStreak() >= NETWORK_STREAK_LIMIT) {
				stats.networkBroken = true;
			}

			// Если на некэшированные картинки кончилась вся квота или отвалилась сеть/прокси
			// и ничего не проверили — не сохраняем пустой 0%
			if (uncachedMeme.length > 0 && memeVerdicts.size === 0 && audioRes.checkedQuestions.size === 0 && (stats.quotaExhausted || stats.networkBroken)) {
				log(`#${row.id} ${row.name}: ${stats.networkBroken ? 'сеть/прокси Gemini недоступны' : 'все квоты визуальной мемности исчерпаны'} до проверки пака — оставляю в очереди`);
				return {
					skipped: true,
					requests: stats.requests,
					cachedHits: stats.cachedHits,
					fingerprints: stats.fingerprints,
					quotaExhausted: stats.quotaExhausted,
					networkBroken: stats.networkBroken,
				};
			}

			const existingTextShare = row.existingMeme?.text_share ?? null;
			const computed = computePackMemes({
				totalQuestions: pack.questions.length || row.question_count || mediaQuestions.length,
				totalMediaQuestions,
				mediaQuestions,
				memeVerdicts,
				audioCheckedQuestions: audioRes.checkedQuestions,
				audioMemeQuestions: audioRes.memeQuestions,
				otherMemesShare: row.otherMemesShare,
				textShare: existingTextShare,
			});

			const memesResult = {
				...computed,
				textShare: existingTextShare,
				algoVer: MEME_ALGO_VERSION,
				contentKey: pack.contentKey,
				checkedAt: Date.now(),
			};

			store.savePackMemes(key, memesResult);

			if (!opts.dry) {
				await store.syncPackMemesBatchToRemote([{ packKey: key, memes: memesResult }]);
			}

			const sec = ((Date.now() - started) / 1000).toFixed(1);
			const gamesLabel = Number(row.popular_games) > 0 ? `игр=${Math.round(row.popular_games)}` : (Number(row.steam_subs) > 0 ? `steam=${row.steam_subs}` : '');
			const audioNote = audioRes.checkedThemes > 0 ? `, ауд=${audioRes.memeThemes}/${audioRes.checkedThemes}т` : '';
			log(`#${row.id} ${row.name}${gamesLabel ? ` (${gamesLabel})` : ''}: мемы=${Math.round(memesResult.totalShare * 100)}% (${memesResult.state}) [виз=${visualMemeQuestions.size}/${memeVerdicts.size}${audioNote}] | отп=${stats.fingerprints}, API=${stats.requests}, кэш=${stats.cachedHits}, ${deliveryMode}, ${sec}с`);

			return {
				skipped: false,
				state: memesResult.state,
				memeState: memesResult.state,
				candidatesCount: 0,
				confirmedCount: 0,
				reviewCount: 0,
				requests: stats.requests,
				cachedHits: stats.cachedHits,
				fingerprints: stats.fingerprints,
				quotaExhausted: stats.quotaExhausted,
				networkBroken: stats.networkBroken,
			};
		});
	} finally {
		fs.rmSync(packTemp, { recursive: true, force: true });
	}
}
