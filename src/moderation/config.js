// Настройки единого медиа-конвейера (18+ + мемы + локальные медиа-отпечатки).
//
// Роли моделей и пороги зафиксированы по замерам шагов М0 и М1 (16.12.2026,
// разделы 17.8–17.9 nsfw-moderation.md). Новая модель — новый файл в
// src/moderation/detectors/ и строка здесь (раздел 10.5).
// Node-специфичных импортов нет.

import { MEME_DEFAULTS } from './meme-prompt.js';

export const MOD_CONFIG = {
	// ————— модели и их роли —————
	flashModels: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
	decisionModel: 'gemini-decision-2',
	transcribeModel: 'gemini-transcribe-1',
	transcribeFallback: 'gemini-3.5-transcribe',

	// ————— размеры пачек и разрешения (итоги этапа 1, М0 и М1) —————
	flashBatchSize: 64,
	decisionBatchSize: 16,
	/** Сколько обычных единиц пака отдавать в decision-2, пока живы Flash-Lite (влезает в 1 минуту 50K TPM). */
	decisionPerPackCap: 64,
	memeBatchSize: 16,
	/** Размер пачки для Flash-Lite в режиме массовой оценки мемности (низкое разрешение, 250K TPM). */
	memeFlashBatchSize: 48,
	/** Сколько файлов одновременно готовит ffmpeg при разборе архива. */
	prepJobs: 6,
	firstPassResolution: 'low',
	secondLookResolution: 'default',

	// ————— пороги 18+ (раздел 17.8) —————
	/** Минимальная вероятность p(prohibited) в decision-2 на первом проходе, чтобы взять кандидата. */
	decisionCandidateProb: 0.10,
	/** Порог p(prohibited) в decision-2 для независимого подтверждения (Вариант А). */
	decisionConfirmProb: 0.50,
	/** Если первый проход decision-2 дал >= этого порога, а Flash-Lite отпустил → review (48/50 recall). */
	decisionReviewProb: 0.80,
	/** Порог вероятности decision-2 для подтверждения текстового/аудио hate. */
	hateConfirmProb: 0.70,

	// ————— пороги мемности (раздел 17.9) —————
	meme: { ...MEME_DEFAULTS },

	// ————— подготовка медиа и потолки (разделы 6, 12) —————
	/** Максимальная сторона JPEG, который едет моделям. */
	imageSide: 768,
	/** Интервал извлечения кадров видео, секунды. */
	videoFrameStepSec: 2,
	/** Потолок кадров с одного ролика (после отсева). */
	maxFramesPerVideo: 40,
	/** Потолок кадров с одного анимированного GIF. */
	maxFramesPerGif: 12,
	/** Потолок единиц (картинок + кадров) на один пак (защита от 61К с видео). */
	maxUnitsPerPack: 600,
	/** Ролики тяжелее этого порога не декодируются (уходят в files_unread). */
	videoSizeLimitBytes: 60 * 1024 * 1024,
	/** Порог Хемминга pHash64, при котором соседний кадр видео считается повтором. */
	frameDedupHamming: 5,
	/** Если неизвестных файлов в паке меньше этого числа — читаем по одному range-запросом. */
	rangeThresholdFiles: 10,
	/** Максимум секунд склеенного аудио на одну рисковую тему для transcribe. */
	audioMaxThemeSec: 300,
	/** Потолок размера одного аудиоклипа для извлечения дорожки. */
	audioSizeLimitBytes: 20 * 1024 * 1024,
	/** Аудио-слой мемности: потолок одного клипа, темы, всего пака и числа тем на пак. */
	audioMemeMaxClipSec: 15,
	audioMemeMaxThemeSec: 90,
	audioMemeMaxPackSec: 360,
	audioMemeMaxThemesPerPack: 8,

	// ————— очередь и повторы —————
	/** Зависшая в checking строка старше 24 ч возвращается в очередь (раздел 7.3). */
	staleCheckingMs: 24 * 3600 * 1000,
	/** Сколько суток пак считается свежим (высший приоритет очереди, этап 4 / раздел 10.1). */
	freshDays: 3,
	/** Порог риска темы для запуска аудио-проверки на hate (раздел 17.5). */
	audioCheckMinRisk: 1,

	// ————— квоты и запас ночной разметке (раздел 7.2) —————
	/** Модель, которой размечает ночной/ежечасный обход. */
	indexingModel: 'gemini-3.5-flash-lite',
	/** Сколько суточных запросов оставить ежечасному обходу, если ключ модерации совпадает с основным. */
	indexingReserve: 100,
	/** Суточные лимиты Free Tier (из AI Studio, раздел 17.2) — для расчёта остатка в ежедневном отчёте. */
	dailyLimits: {
		'gemini-3.5-flash-lite': 500,
		'gemini-3.1-flash-lite': 500,
		'gemini-decision-2': 10000,
		'gemini-transcribe-1': 1000,
	},
};

/**
 * Выбрать основную и запасную Flash-Lite модели для пака по чётности его ID
 * (раздел 7.2: первый проход делится пополам, второй взгляд делает другая модель).
 */
export function flashPairForPack(packId) {
	const [a, b] = MOD_CONFIG.flashModels;
	return Number(packId) % 2 === 0 ? { primary: b, second: a } : { primary: a, second: b };
}

/** Имена детекторов в media_verdicts.detector (без node:*, общие с verdict.js). */
export const ADULT_DECISION_DETECTOR = `${MOD_CONFIG.decisionModel}:adult`;
export const ADULT_DECISION_SINGLE_DETECTOR = `${MOD_CONFIG.decisionModel}:second`;
export const MEME_DECISION_DETECTOR = `${MOD_CONFIG.decisionModel}:meme`;
export const MEME_FLASH_DETECTORS = MOD_CONFIG.flashModels.map(m => `${m}:meme`);
export const MEME_AUDIO_DETECTOR = `${MOD_CONFIG.transcribeModel}:meme-audio`;
export const AUDIO_HATE_DETECTOR = `${MOD_CONFIG.transcribeModel}:hate`;
export const TEXT_HATE_DETECTOR = `${MOD_CONFIG.decisionModel}:text-hate`;

/** Подходит ли строка media_verdicts.detector в качестве кэша визуальной мемности. */
export const isMemeVisualDetector = detector =>
	detector === MEME_DECISION_DETECTOR || MEME_FLASH_DETECTORS.includes(detector);
