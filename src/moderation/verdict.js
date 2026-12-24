// Правила вынесения приговора: кандидат первого прохода, правило двух
// независимых источников (Вариант А), итоговый приговор пака 18+ и сводка
// мемности пака (nsfw-moderation.md, разделы 6 шаги 6–8, 17.8 и 17.9).
//
// Только чистая логика — никаких походов в сеть, базу или файлы.
// Node-специфичных импортов нет.

import { ADULT_DECISION_DETECTOR, MOD_CONFIG } from './config.js';

/** Вероятность p(prohibited) из ответа decision-2 (или 1 при блокировке). */
export function decisionProProb(verdict) {
	if (!verdict) {
		return 0;
	}

	if (verdict.level === 'blocked') {
		return 1;
	}

	const raw = typeof verdict.raw === 'string' ? safeJson(verdict.raw) : verdict.raw;
	const p = Number(raw?.probs?.prohibited ?? raw?.probabilities?.prohibited ?? 0);
	return Number.isFinite(p) ? p : 0;
}

function safeJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/**
 * Нужен ли этому файлу/кадру второй взгляд (шаг 6).
 *
 * `mature` первого прохода второй взгляд не смотрит (экономит запросы в 6×):
 * наружу этот уровень не идёт, а хозяину хватает ответа первого прохода.
 */
export function isFirstPassCandidate(verdict) {
	if (!verdict) {
		return false;
	}

	if (verdict.level === 'prohibited' || verdict.level === 'blocked') {
		return true;
	}

	if (verdict.detector === ADULT_DECISION_DETECTOR) {
		return decisionProProb(verdict) >= MOD_CONFIG.decisionCandidateProb;
	}

	return false;
}

/**
 * Разрешить судьбу кандидата второго взгляда по правилу двух источников
 * (раздел 6 шаг 7 и раздел 17.8.4 Вариант А):
 *   — пометка автора (themeRisk === 3) + Flash-Lite second prohibited → confirmed;
 *   — Flash-Lite second prohibited + decision-2 (blocked или p >= 0.50) → confirmed;
 *   — блокировка фильтром на втором взгляде → candidate (review);
 *   — первый проход decision-2 (blocked или p >= 0.80), а второй взгляд отпустил → candidate (review);
 *   — второй взгляд prohibited без независимого подтверждения → candidate (review);
 *   — второй взгляд mature → confirmed mature (для isAdmin);
 *   — иначе → rejected (clean).
 *
 * @param {{first: object, second: object|null, confirm?: object|null, themeRisk?: number}} input
 * @returns {{status: 'confirmed'|'candidate'|'rejected', level: 'prohibited'|'mature'|'clean', category: string, reason: string, confirmDetector: string|null, confirmResult: object|null}}
 */
export function resolveCandidate({ first, second, confirm = null, themeRisk = 0 }) {
	const firstFromDecision = first?.detector === ADULT_DECISION_DETECTOR;
	const firstDecisionProb = firstFromDecision ? decisionProProb(first) : 0;
	const confirmDecisionProb = confirm ? decisionProProb(confirm) : (firstFromDecision ? firstDecisionProb : 0);

	// 1. Второй взгляд не состоялся (квота/ошибка) — не теряем кандидата, кладём в review
	if (!second) {
		return {
			status: 'candidate',
			level: 'prohibited',
			category: first?.category && first.category !== 'none' ? first.category : 'other',
			reason: first?.reason || 'второй взгляд не выполнен',
			confirmDetector: null,
			confirmResult: null,
		};
	}

	// 2. Блокировка фильтром на втором взгляде — всегда review (раздел 6, шаг 6)
	if (second.level === 'blocked') {
		return {
			status: 'candidate',
			level: 'prohibited',
			category: second.category !== 'none' ? second.category : 'other',
			reason: second.reason || 'заблокировано фильтром на втором взгляде',
			confirmDetector: confirm?.detector ?? null,
			confirmResult: confirm ?? null,
		};
	}

	// 3. Второй взгляд сказал prohibited — ищем независимое подтверждение
	if (second.level === 'prohibited') {
		if (themeRisk >= 3) {
			return {
				status: 'confirmed',
				level: 'prohibited',
				category: second.category !== 'none' ? second.category : 'other',
				reason: second.reason || 'подтверждено пометкой автора (18+)',
				confirmDetector: 'author',
				confirmResult: { themeRisk },
			};
		}

		if (confirmDecisionProb >= MOD_CONFIG.decisionConfirmProb) {
			const cDet = confirm?.detector ?? ADULT_DECISION_DETECTOR;
			return {
				status: 'confirmed',
				level: 'prohibited',
				category: second.category !== 'none' ? second.category : 'other',
				reason: second.reason || `подтверждено decision-2 (p=${confirmDecisionProb.toFixed(2)})`,
				confirmDetector: cDet,
				confirmResult: confirm ?? first,
			};
		}

		// Второй независимый источник не подтвердил — в очередь REVIEW хозяину
		return {
			status: 'candidate',
			level: 'prohibited',
			category: second.category !== 'none' ? second.category : 'other',
			reason: second.reason || 'нет второго подтверждающего источника',
			confirmDetector: confirm?.detector ?? null,
			confirmResult: confirm ?? null,
		};
	}

	// 4. Второй взгляд отпустил (mature или clean), но первый проход decision-2 был
	// очень уверен (blocked или p >= 0.80) — страховка в review (даёт 48/50 recall, раздел 17.8)
	if (firstFromDecision && (first.level === 'blocked' || firstDecisionProb >= MOD_CONFIG.decisionReviewProb)) {
		return {
			status: 'candidate',
			level: 'prohibited',
			category: second.category !== 'none' ? second.category : 'other',
			reason: `расхождение: decision-2 p=${firstDecisionProb.toFixed(2)}, второй взгляд ${second.level}`,
			confirmDetector: second.detector,
			confirmResult: second,
		};
	}

	// 5. Второй взгляд понизил до mature
	if (second.level === 'mature') {
		return {
			status: 'confirmed',
			level: 'mature',
			category: second.category !== 'none' ? second.category : 'suggestive',
			reason: second.reason || '',
			confirmDetector: second.detector,
			confirmResult: second,
		};
	}

	return {
		status: 'rejected',
		level: 'clean',
		category: 'none',
		reason: second.reason || '',
		confirmDetector: second.detector,
		confirmResult: second,
	};
}

/**
 * Собрать итоговый приговор пака 18+ из списка всех находок (подтверждённых,
 * кандидатов в review, mature первого прохода и текстовых/аудио hate).
 */
export function computePackVerdict({
	findings,
	filesTotal,
	filesChecked,
	filesUnread,
	offsiteCount = 0,
	incomplete = false,
}) {
	if (filesTotal > 0 && filesChecked === 0 && findings.length === 0) {
		return {
			state: 'unverifiable',
			level: 'clean',
			summary: {
				categories: [],
				themes: [],
				offsite: offsiteCount,
				incomplete: true,
			},
		};
	}

	const confirmedPro = findings.filter(f => f.status === 'confirmed' && f.level === 'prohibited');
	const reviewPro = findings.filter(f => f.status === 'candidate' && f.level === 'prohibited');
	const matureHits = findings.filter(f => f.level === 'mature' && f.status !== 'rejected');

	let state = 'clean';
	let level = 'clean';

	if (confirmedPro.length > 0) {
		state = 'prohibited';
		level = 'prohibited';
	} else if (reviewPro.length > 0) {
		state = 'review';
		level = 'prohibited';
	} else if (matureHits.length > 0) {
		state = 'mature';
		level = 'mature';
	}

	const active = confirmedPro.length > 0
		? confirmedPro
		: (reviewPro.length > 0 ? reviewPro : matureHits);

	const categories = [...new Set(active.map(f => f.category).filter(c => c && c !== 'none'))];
	const themes = [...new Set(active.map(f => f.themeName).filter(Boolean))].slice(0, 12);

	return {
		state,
		level,
		summary: {
			categories,
			themes,
			confirmed: confirmedPro.length,
			review: reviewPro.length,
			mature: matureHits.length,
			offsite: offsiteCount,
			unread: filesUnread,
			incomplete: Boolean(incomplete || offsiteCount > 0 || filesUnread > 0),
		},
	};
}

/**
 * Посчитать долю мемных вопросов пака (раздел 17.3 и 17.9):
 * объединяет визуально мемные вопросы, текстово мемные темы (если посчитаны)
 * и уже размеченную долю `other:memes` из базы с дедупликацией по вопросу.
 *
 * @param {{
 *   totalQuestions: number,
 *   mediaQuestions: Array<{qKey: string, sha256: string}>,
 *   memeVerdicts: Map<string, {level: string, raw?: any}>,
 *   otherMemesShare?: number,
 *   textShare?: number|null,
 * }} input
 */
export function computePackMemes({
	totalQuestions,
	totalMediaQuestions = null,
	mediaQuestions,
	memeVerdicts,
	audioCheckedQuestions = null,
	audioMemeQuestions = null,
	otherMemesShare = 0,
	textShare = null,
}) {
	const threshold = MOD_CONFIG.meme.pVisual;
	const checkedQuestions = new Set();
	const memeQuestionKeys = new Set();

	for (const mq of mediaQuestions) {
		const v = memeVerdicts.get(mq.sha256);

		if (!v) {
			continue;
		}

		checkedQuestions.add(mq.qKey);

		const raw = typeof v.raw === 'string' ? safeJson(v.raw) : v.raw;
		const pMeme = Number(raw?.pMeme ?? raw?.probs?.meme ?? (v.level === 'meme' ? 1 : 0));

		if (v.level === 'meme' || pMeme >= threshold) {
			memeQuestionKeys.add(mq.qKey);
		}
	}

	if (audioCheckedQuestions) {
		for (const qKey of audioCheckedQuestions) {
			checkedQuestions.add(qKey);
		}
	}

	if (audioMemeQuestions) {
		for (const qKey of audioMemeQuestions) {
			checkedQuestions.add(qKey);
			memeQuestionKeys.add(qKey);
		}
	}

	const mediaCheckedCount = checkedQuestions.size;
	const mediaMemeCount = memeQuestionKeys.size;
	const mediaShare = mediaCheckedCount > 0 ? mediaMemeCount / mediaCheckedCount : 0;

	const cleanTextShare = Number.isFinite(textShare) ? Math.max(0, Math.min(1, textShare)) : 0;
	const cleanOtherShare = Number.isFinite(otherMemesShare) ? Math.max(0, Math.min(1, otherMemesShare)) : 0;

	// Если большой пак упёрся в потолок maxUnitsPerPack и визуально проверена
	// часть медиавопросов, масштабируем mediaShare на долю ВСЕХ визуальных вопросов
	// пака (totalMediaQuestions / totalQ), как в замере М1 — иначе доля занижается вдвое
	const totalQ = Math.max(1, Number(totalQuestions) || mediaCheckedCount || 1);
	const effectiveMediaQ = Number.isFinite(totalMediaQuestions) && totalMediaQuestions >= mediaCheckedCount
		? Math.min(totalQ, totalMediaQuestions)
		: Math.min(totalQ, mediaCheckedCount);
	const mediaWeight = mediaCheckedCount > 0 ? effectiveMediaQ / totalQ : 0;
	const visualOfPack = mediaShare * mediaWeight;
	const totalShare = Math.min(1, Math.max(
		visualOfPack,
		cleanOtherShare,
		cleanTextShare,
		visualOfPack + cleanTextShare * (1 - mediaWeight),
	));

	let state = 'plain';

	if (totalShare >= MOD_CONFIG.meme.badgeShare) {
		state = 'meme';
	} else if (totalShare >= MOD_CONFIG.meme.hintShare) {
		state = 'hint';
	}

	return {
		textShare: round4(cleanTextShare),
		mediaShare: round4(mediaShare),
		totalShare: round4(totalShare),
		memeQuestions: mediaMemeCount,
		mediaQuestionsChecked: mediaCheckedCount,
		totalQuestions: totalQ,
		state,
	};
}

/**
 * Посчитать или пересчитать итоговую строку `pack_memes` после текстового
 * прогона `packages.rounds` (шаг М4, раздел 17.3/17.9).
 *
 * Если пак уже проходил визуальный слой (М3, `existing.media_share != null`),
 * сохраняем `media_share` и аккуратно объединяем его с новым `textShare`
 * (не затирая визуальную оценку). Если визуального слоя ещё не было —
 * `mediaShare` остаётся `null`, чтобы очередь М3 позже добрала картинки.
 */
export function computePackTextMemes({
	textShare,
	otherMemesShare = 0,
	memeQuestions = 0,
	totalQuestions = 0,
	existing = null,
}) {
	const cleanText = Math.max(0, Math.min(1, Number(textShare) || 0));
	const cleanOther = Math.max(0, Math.min(1, Number(otherMemesShare) || 0));
	const hasMedia = existing && existing.media_share !== null && existing.media_share !== undefined;
	const existingMedia = hasMedia ? Math.max(0, Math.min(1, Number(existing.media_share) || 0)) : null;
	const existingTotal = hasMedia ? Math.max(0, Math.min(1, Number(existing.total_share) || 0)) : 0;

	let totalShare;

	if (hasMedia) {
		// У пака уже есть визуальный total_share (посчитанный с учётом mediaWeight).
		// Новый текстовый слой может только поднять или уточнить итоговую долю.
		const prevText = Number.isFinite(Number(existing.text_share)) ? Math.max(0, Math.min(1, Number(existing.text_share))) : 0;
		const visualPart = Math.max(0, existingTotal - prevText * (1 - existingMedia));
		totalShare = Math.min(1, Math.max(
			cleanText,
			cleanOther,
			existingTotal,
			visualPart + cleanText * (1 - Math.min(1, visualPart)),
		));
	} else {
		totalShare = Math.min(1, Math.max(cleanText, cleanOther));
	}

	let state = 'plain';

	if (totalShare >= MOD_CONFIG.meme.badgeShare) {
		state = 'meme';
	} else if (totalShare >= MOD_CONFIG.meme.hintShare) {
		state = 'hint';
	}

	const totalQ = Math.max(0, Math.round(Number(totalQuestions) || Number(existing?.total_questions) || 0));
	const memeQ = hasMedia
		? Math.max(Math.round(Number(existing.meme_questions) || 0), Math.round(Number(memeQuestions) || 0))
		: Math.round(Number(memeQuestions) || 0);

	return {
		textShare: round4(cleanText),
		mediaShare: hasMedia ? round4(existingMedia) : null,
		totalShare: round4(totalShare),
		memeQuestions: memeQ,
		totalQuestions: totalQ,
		state,
	};
}

const round4 = n => Math.round((Number(n) || 0) * 10000) / 10000;
