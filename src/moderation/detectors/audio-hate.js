// Проверка звука и аудиодорожек видео на слова ненависти (`hate`) вслух
// (nsfw-moderation.md, решение 4.7 и раздел 17.5).
//
// Запускается только на рисковых темах (риск >= MOD_CONFIG.audioCheckMinRisk):
//   1. Склеивает аудиоклипы темы в один mono 16 kHz MP3 (`stitchThemeAudio`);
//   2. Расшифровывает речь через `gemini-transcribe-1` (запасная `gemini-3.5-transcribe`),
//      кэшируя результат по SHA-256 склейки в `media_verdicts`;
//   3. Прогоняет транскрипт через словарь `scanHateText` (`lexicon.js`);
//   4. При совпадении подтверждает контекст через `checkHateContext` (`decision.js`).
//
// Строго на ключе `config.geminiModKey`. Только Node (в cf/src/** не импортируется).

import { config } from '../../config.js';
import {
	TRANSCRIBE_FALLBACK, TRANSCRIBE_MODEL, isTranscribeDead, transcribeAudio,
} from '../../gemini/transcribe.js';
import { scanHateText } from '../lexicon.js';
import { MOD_CONFIG } from '../config.js';
import { DETECTOR_VERSIONS } from '../version.js';
import { sha256Hex, stitchThemeAudio } from '../frames.js';
import { checkHateContext } from './decision.js';

export const AUDIO_HATE_DETECTOR = `${TRANSCRIBE_MODEL}:hate`;

function pickTranscribeModel() {
	if (!isTranscribeDead(TRANSCRIBE_MODEL, config.geminiModKey)) {
		return TRANSCRIBE_MODEL;
	}

	if (!isTranscribeDead(TRANSCRIBE_FALLBACK, config.geminiModKey)) {
		return TRANSCRIBE_FALLBACK;
	}

	return null;
}

/**
 * Проверить аудиодорожки одной рисковой темы на слова ненависти.
 *
 * @param {object} themeInfo { round, roundName, theme, themeName, clips }
 * @param {string} tempDir
 * @param {{getCached?: (sha256, detector) => object|null, saveVerdict?: (row) => void, onUsage?: (info) => void}} [opts]
 * @returns {Promise<{findings: object[], requests: number, quota: boolean, cached: boolean}>}
 */
export async function checkThemeAudioHate(themeInfo, tempDir, opts = {}) {
	if (!config.geminiModKey || !themeInfo?.clips?.length) {
		return { findings: [], requests: 0, quota: false, cached: false };
	}

	// Стабильный ключ склейки по отсортированным crcKey + именам клипов
	const clipKey = themeInfo.clips
		.map(c => `${c.crcKey}:${c.file}`)
		.sort()
		.join('\n');
	const bundleSha = `aud:${sha256Hex(Buffer.from(clipKey))}`;

	const cached = opts.getCached?.(bundleSha, AUDIO_HATE_DETECTOR);

	if (cached) {
		const raw = cached.raw ? JSON.parse(cached.raw) : {};
		return {
			findings: Array.isArray(raw.findings) ? raw.findings : [],
			requests: 0,
			quota: false,
			cached: true,
		};
	}

	const model = pickTranscribeModel();

	if (!model) {
		return { findings: [], requests: 0, quota: true, cached: false };
	}

	const stitched = await stitchThemeAudio(themeInfo.clips, tempDir, {
		maxTotalSec: MOD_CONFIG.audioMaxThemeSec,
	});

	if (!stitched) {
		return { findings: [], requests: 0, quota: false, cached: false };
	}

	let requests = 1;
	const tr = await transcribeAudio(stitched.buffer, {
		model,
		mimeType: stitched.mimeType,
		apiKey: config.geminiModKey,
		durationSec: stitched.durationSec,
		onRequest: opts.onUsage,
	});

	if (tr.quota) {
		return { findings: [], requests, quota: true, cached: false };
	}

	if (tr.error) {
		return { findings: [], requests, quota: false, cached: false };
	}

	const transcript = tr.text ?? '';
	const findings = [];

	if (tr.blocked) {
		const firstClip = stitched.timeline[0];
		findings.push({
			round: themeInfo.round,
			theme: themeInfo.theme,
			question: firstClip?.question ?? 0,
			side: firstClip?.side ?? 'question',
			file: firstClip?.file ?? '',
			timecode: 0,
			sha256: bundleSha,
			level: 'prohibited',
			category: 'hate',
			status: 'candidate',
			firstDetector: AUDIO_HATE_DETECTOR,
			firstResult: { blocked: tr.blocked },
			confirmDetector: null,
			confirmResult: null,
			themeName: themeInfo.themeName,
			reason: `аудио заблокировано фильтром (${tr.blocked})`,
		});
	} else if (transcript) {
		const hits = scanHateText(transcript);

		if (hits.length > 0) {
			const words = [...new Set(hits.map(h => h.word))];
			const ctxRes = await checkHateContext([{
				id: bundleSha,
				themeName: themeInfo.themeName,
				snippet: hits.map(h => h.snippet).join(' ... '),
				words,
			}], { onUsage: opts.onUsage });
			requests += ctxRes.requests;

			const check = ctxRes.confirmed.get(bundleSha);

			if (check?.isHate) {
				const firstClip = stitched.timeline[0];
				findings.push({
					round: themeInfo.round,
					theme: themeInfo.theme,
					question: firstClip?.question ?? 0,
					side: firstClip?.side ?? 'question',
					file: firstClip?.file ?? '',
					timecode: 0,
					sha256: bundleSha,
					level: 'prohibited',
					category: 'hate',
					status: 'confirmed',
					firstDetector: AUDIO_HATE_DETECTOR,
					firstResult: { words, transcript: transcript.slice(0, 400) },
					confirmDetector: `${MOD_CONFIG.decisionModel}:hate`,
					confirmResult: check,
					themeName: themeInfo.themeName,
					reason: `слова ненависти в аудио: ${words.slice(0, 3).join(', ')}`,
				});
			}
		}
	}

	opts.saveVerdict?.({
		crcKey: clipKey.slice(0, 64),
		sha256: bundleSha,
		kind: 'audio',
		detector: AUDIO_HATE_DETECTOR,
		detectorVer: DETECTOR_VERSIONS.audioHate,
		level: findings.length > 0 ? 'prohibited' : 'clean',
		category: findings.length > 0 ? 'hate' : 'none',
		confidence: findings.length > 0 ? 'high' : 'medium',
		reason: findings[0]?.reason ?? '',
		raw: {
			durationSec: stitched.durationSec,
			clips: stitched.timeline.length,
			transcript: transcript.slice(0, 1000),
			findings,
		},
	});

	return { findings, requests, quota: false, cached: false };
}
