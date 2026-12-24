// Версии алгоритмов модерации, мемности и медиа-отпечатков.
//
// Растут, когда меняется рубрика, пороги или состав источников
// (nsfw-moderation.md, разделы 9.3, 10.3, 17.7). По ним конвейер понимает,
// какие паки уже актуальны, а какие нужно перепроверить.
// Node-специфичных импортов нет.

import { RUBRIC_VERSION } from './prompt.js';
import { MEME_RUBRIC_VERSION } from './meme-prompt.js';

/** Версия алгоритма модерации 18+ (растёт при смене рубрики, порогов или моделей). */
export const ALGO_VERSION = 1;

/**
 * Версия источников первого прохода 18+ (раздел 10.3):
 * при росте одного только ALGO_VERSION перепроверяются review и находки,
 * а уже чистые (`clean`) паки — только когда растёт FIRST_PASS_VERSION.
 */
export const FIRST_PASS_VERSION = 1;

/** Версия алгоритма оценки мемности пака (визуал + текст). */
export const MEME_ALGO_VERSION = 1;

/** Версия схемы локальных медиа-отпечатков (media_fingerprints). */
export const FINGERPRINT_VERSION = 1;

/** Строки версий детекторов для поля media_verdicts.detector_ver. */
export const DETECTOR_VERSIONS = {
	adultFlash: `r${RUBRIC_VERSION}`,
	adultDecision: `r${RUBRIC_VERSION}`,
	memeDecision: `m${MEME_RUBRIC_VERSION}`,
	memeFlash: `mf${MEME_RUBRIC_VERSION}`,
	memeAudio: `ma${MEME_RUBRIC_VERSION}`,
	audioHate: 'a1',
	textHate: 't1',
};
