// Аудио-слой мемности: распознавание речи в аудиофайлах и звуковых дорожках
// видео через `gemini-transcribe-1` с последующей классификацией расшифровок
// тем через `gemini-decision-2` (`MEME_AUDIO_RUBRIC`).
//
// Как работает:
//   1. Отбирает до `audioMemeMaxThemesPerPack` тем пака с аудио/видео вопросами
//      (в приоритете темы со standalone-аудио, которые визуальный слой не видит,
//      затем темы с видео, не помеченными визуально как мемы).
//   2. Для каждой темы склеивает клипы (до 15 с на клип, до 90 с на тему,
//      до 360 с на весь пак) в mono 16 kHz MP3 (`stitchThemeAudio`).
//   3. Кэширует итог по SHA-256 склейки клипов в `media_verdicts`
//      (`detector = 'gemini-transcribe-1:meme-audio'`).
//   4. Расшифровывает через `gemini-transcribe-1` (сначала GEMINI_MOD_KEY,
//      при исчерпании — GEMINI_API_KEY, затем `gemini-3.5-transcribe`).
//   5. Все непустые транскрипты пака классифицирует ОДНИМ батч-запросом
//      `gemini-decision-2` (`type: "noul"`, порог `MEME_DEFAULTS.pAudio = 0.70`).
//
// Только Node (в cf/src/** не импортируется).

import { config } from '../../config.js';
import { callDecisions, isDecisionDead } from '../../gemini/decisions.js';
import {
	TRANSCRIBE_FALLBACK, TRANSCRIBE_MODEL, isTranscribeDead, transcribeAudio,
} from '../../gemini/transcribe.js';
import { MEME_AUDIO_RUBRIC } from '../meme-prompt.js';
import { MEME_AUDIO_DETECTOR, MOD_CONFIG } from '../config.js';
import { DETECTOR_VERSIONS, MEME_ALGO_VERSION } from '../version.js';
import { sha256Hex, stitchThemeAudio } from '../frames.js';

export { MEME_AUDIO_DETECTOR };

const MIN_TRANSCRIPT_CHARS = 12;

/** Выбрать живую пару { model, apiKey } для распознавания речи (обе квоты). */
function pickTranscribeLane() {
	const keys = [config.geminiModKey, config.geminiKey]
		.filter((k, idx, arr) => Boolean(k) && arr.indexOf(k) === idx);

	for (const model of [TRANSCRIBE_MODEL, TRANSCRIBE_FALLBACK]) {
		for (const apiKey of keys) {
			if (!isTranscribeDead(model, apiKey)) {
				return { model, apiKey };
			}
		}
	}

	return null;
}

/** Выбрать ключ для классификации расшифровок через Decisions API (сначала modKey, чтобы не мешать memes-text). */
function pickDecisionKey() {
	const keys = [config.geminiModKey, config.geminiKey]
		.filter((k, idx, arr) => Boolean(k) && arr.indexOf(k) === idx);

	for (const apiKey of keys) {
		if (!isDecisionDead(MOD_CONFIG.decisionModel, apiKey)) {
			return apiKey;
		}
	}

	return null;
}

/**
 * Проверить аудио-слой мемности одного пака.
 *
 * @param {Array<{tKey: string, round: number, roundName: string, theme: number, themeName: string, clips: object[]}>} themeGroups
 * @param {string} tempDir
 * @param {{getCached?: (sha, det) => object|null, saveVerdict?: (row) => void, onUsage?: (info) => void}} [opts]
 * @returns {Promise<{checkedQuestions: Set<string>, memeQuestions: Set<string>, memeThemes: number, checkedThemes: number, requests: number, cachedHits: number, quota: boolean}>}
 */
export async function checkPackAudioMemes(themeGroups, tempDir, opts = {}) {
	const checkedQuestions = new Set();
	const memeQuestions = new Set();
	let memeThemes = 0;
	let checkedThemes = 0;
	let requests = 0;
	let cachedHits = 0;
	let quota = false;

	if (!Array.isArray(themeGroups) || themeGroups.length === 0) {
		return { checkedQuestions, memeQuestions, memeThemes, checkedThemes, requests, cachedHits, quota };
	}

	const maxThemes = MOD_CONFIG.audioMemeMaxThemesPerPack || 8;
	const maxPackSec = MOD_CONFIG.audioMemeMaxPackSec || 360;
	const maxThemeSec = MOD_CONFIG.audioMemeMaxThemeSec || 90;
	const maxClipSec = MOD_CONFIG.audioMemeMaxClipSec || 15;
	const selected = themeGroups.slice(0, maxThemes);

	const toClassify = [];
	let packAudioSec = 0;

	for (const grp of selected) {
		if (!grp.clips?.length) {
			continue;
		}

		const clipKey = grp.clips
			.map(c => `${c.crcKey}:${c.file}`)
			.sort()
			.join('\n');
		const bundleSha = `maud:${sha256Hex(Buffer.from(clipKey))}`;
		const qKeys = [...new Set(grp.clips.map(c => `${c.round}:${c.theme}:${c.question}`))];

		const cached = opts.getCached?.(bundleSha, MEME_AUDIO_DETECTOR);

		if (cached) {
			cachedHits++;
			checkedThemes++;
			for (const qk of qKeys) checkedQuestions.add(qk);
			if (cached.level === 'meme') {
				memeThemes++;
				for (const qk of qKeys) memeQuestions.add(qk);
			}
			continue;
		}

		if (packAudioSec >= maxPackSec) {
			break;
		}

		const lane = pickTranscribeLane();

		if (!lane) {
			quota = true;
			break;
		}

		const budgetSec = Math.min(maxThemeSec, maxPackSec - packAudioSec);
		if (budgetSec < 5) {
			break;
		}

		const stitched = await stitchThemeAudio(grp.clips, tempDir, {
			maxTotalSec: budgetSec,
			maxClipSec,
		});

		if (!stitched) {
			continue;
		}

		packAudioSec += stitched.durationSec;
		const stitchedQKeys = [...new Set(stitched.timeline.map(t => `${t.round}:${t.theme}:${t.question}`))];

		requests++;
		const tr = await transcribeAudio(stitched.buffer, {
			model: lane.model,
			mimeType: stitched.mimeType,
			apiKey: lane.apiKey,
			durationSec: stitched.durationSec,
			onRequest: info => opts.onUsage?.({ ...info, apiKey: lane.apiKey }),
		});

		if (tr.quota) {
			quota = true;
			break;
		}

		if (tr.error || tr.blocked) {
			continue;
		}

		const transcript = String(tr.text ?? '').replace(/\s+/g, ' ').trim();
		checkedThemes++;
		for (const qk of stitchedQKeys) checkedQuestions.add(qk);

		// Короткий/пустой транскрипт (чистая музыка или тишина) — сразу plain и в кэш
		if (transcript.length < MIN_TRANSCRIPT_CHARS) {
			opts.saveVerdict?.({
				crcKey: clipKey.slice(0, 64),
				sha256: bundleSha,
				kind: 'audio',
				detector: MEME_AUDIO_DETECTOR,
				detectorVer: DETECTOR_VERSIONS.memeAudio,
				algoVer: MEME_ALGO_VERSION,
				level: 'plain',
				category: 'none',
				confidence: '0.0000',
				reason: 'нет речи',
				raw: { durationSec: stitched.durationSec, clips: stitched.timeline.length, transcript: '' },
			});
			continue;
		}

		toClassify.push({
			bundleSha,
			clipKey,
			grp,
			stitchedQKeys,
			durationSec: stitched.durationSec,
			clipsCount: stitched.timeline.length,
			transcript: transcript.slice(0, 1200),
		});
	}

	if (toClassify.length > 0) {
		const decKey = pickDecisionKey();

		if (decKey) {
			const lines = ['Расшифровки аудиоклипов по темам пака:'];
			const questions = {};

			toClassify.forEach((entry, idx) => {
				const n = idx + 1;
				lines.push(`${n}. [${entry.grp.roundName}] ${entry.grp.themeName}: «${entry.transcript.slice(0, 700)}»`);
				questions[`a${n}`] = {
					type: 'noul',
					instructions: `Содержит ли аудио темы ${n} голосовые интернет-мемы, стримерские рофлы или мемные озвучки (по рубрике выше)?`,
				};
			});

			requests++;
			const res = await callDecisions(MOD_CONFIG.decisionModel, {
				input: [{ type: 'text', text: `${MEME_AUDIO_RUBRIC}\n\n${lines.join('\n')}` }],
				questions,
			}, {
				apiKey: decKey,
				onRequest: info => opts.onUsage?.({ ...info, apiKey: decKey }),
			});

			if (!res.quota && !res.blocked && !res.error && res.value) {
				const threshold = MOD_CONFIG.meme.pAudio ?? MOD_CONFIG.meme.pText ?? 0.7;

				toClassify.forEach((entry, idx) => {
					const ans = res.value[`a${idx + 1}`];
					const pMeme = typeof ans?.noul === 'number'
						? ans.noul
						: Number(ans?.probabilities?.meme ?? (ans?.choice === 'meme' ? ans?.confidence : 0));
					const prob = Number.isFinite(pMeme) ? pMeme : 0;
					const isMeme = prob >= threshold;

					if (isMeme) {
						memeThemes++;
						for (const qk of entry.stitchedQKeys) memeQuestions.add(qk);
					}

					opts.saveVerdict?.({
						crcKey: entry.clipKey.slice(0, 64),
						sha256: entry.bundleSha,
						kind: 'audio',
						detector: MEME_AUDIO_DETECTOR,
						detectorVer: DETECTOR_VERSIONS.memeAudio,
						algoVer: MEME_ALGO_VERSION,
						level: isMeme ? 'meme' : 'plain',
						category: isMeme ? 'meme' : 'none',
						confidence: prob.toFixed(4),
						reason: isMeme ? `аудио-мем p=${prob.toFixed(2)}` : `p=${prob.toFixed(2)}`,
						raw: {
							pMeme: Math.round(prob * 10000) / 10000,
							durationSec: entry.durationSec,
							clips: entry.clipsCount,
							transcript: entry.transcript.slice(0, 500),
						},
					});
				});
			}
		}
	}

	return {
		checkedQuestions,
		memeQuestions,
		memeThemes,
		checkedThemes,
		requests,
		cachedHits,
		quota,
	};
}
