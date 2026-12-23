// Детектор на Decisions API (`gemini-decision-2`):
//   1. 18+ первый проход на обычных темах (риск 0–1, N=16, low, строго GEMINI_MOD_KEY);
//   2. 18+ подтверждающий одиночный взгляд (Вариант А, default, строго GEMINI_MOD_KEY);
//   3. Мемы: визуальная оценка пачек чистых JPEG (N=16, low, GEMINI_API_KEY || GEMINI_MOD_KEY);
//   4. Контекстная верификация текстовых/аудио находок `hate` (отсев цитат и названий);
//   5. Контекстная проверка рисковых тем (>= 2) на текстовый шум («В СССР секса не было»).
//
// Только Node (в cf/src/** не импортируется).

import { config } from '../../config.js';
import {
	DECISION_MODEL, callDecisions, decisionImageInput, isDecisionDead,
} from '../../gemini/decisions.js';
import { RUBRIC } from '../prompt.js';
import { MEME_VISUAL_CRITERIA, MEME_VISUAL_RUBRIC } from '../meme-prompt.js';
import {
	ADULT_DECISION_DETECTOR, ADULT_DECISION_SINGLE_DETECTOR,
	MEME_DECISION_DETECTOR, MOD_CONFIG,
} from '../config.js';
import { DETECTOR_VERSIONS } from '../version.js';

export { ADULT_DECISION_DETECTOR, ADULT_DECISION_SINGLE_DETECTOR, MEME_DECISION_DETECTOR };

const ADULT_BATCH_CRITERIA = {
	clean: 'clean — чисто по рубрике',
	mature: 'mature — эротика без наготы (suggestive), вымышленные увечья (gore_fiction), прочее на метку',
	prohibited: 'prohibited — нагота (включая цензуру поверх), секс/хентай, minor_sexual, реальное гуро, hate',
};

const ADULT_CATEGORY_CRITERIA = {
	none: 'нет нарушения',
	nudity: 'явная или неполно зацензуренная нагота (соски, гениталии, открытые ягодицы)',
	sex_act: 'половой акт, мастурбация, хентай, порно',
	minor_sexual: 'несовершеннолетний или child-like персонаж в сексуальной подаче',
	suggestive: 'эротика/этти/бельё/прикрытая нагота без сосков и гениталий',
	gore_real: 'настоящие трупы, смерть, реальные увечья',
	gore_fiction: 'вымышленные натуралистичные увечья/расчленёнка из игр, кино, аниме',
	hate: 'символика или слова ненависти',
	other: 'прочее запрещённое или на метку (наркотики, насилие, самоповреждение)',
};

const confLabel = p => (p >= 0.8 ? 'high' : p >= 0.55 ? 'medium' : 'low');

export function isAdultDecisionAvailable(model = MOD_CONFIG.decisionModel) {
	return Boolean(config.geminiModKey) && !isDecisionDead(model, config.geminiModKey);
}

/** Ключ для мемного слоя (только чистые не-18+ картинки, раздел 17.6). */
export function memeApiKey() {
	return config.geminiKey || config.geminiModKey;
}

export function isMemeDecisionAvailable(model = MOD_CONFIG.decisionModel) {
	const key = memeApiKey();
	return Boolean(key) && !isDecisionDead(model, key);
}

/**
 * 18+ первый проход пачкой через `gemini-decision-2` (только темы с риском 0–1!).
 * При блокировке пачки делит её пополам до одиночной картинки.
 */
export async function checkDecisionAdultBatch(items, options = {}) {
	const model = options.model ?? MOD_CONFIG.decisionModel;
	const resolution = options.resolution ?? MOD_CONFIG.firstPassResolution;
	const verdicts = new Map();
	let requests = 0;

	if (!config.geminiModKey) {
		return { verdicts, quota: false, error: 'нет ключа GEMINI_MOD_KEY', requests: 0 };
	}

	const runSlice = async slice => {
		if (slice.length === 0) {
			return { quota: false, error: null };
		}

		const input = [{
			type: 'text',
			text: `${RUBRIC}\n\nНиже ${slice.length} пронумерованных картинок. Оцени каждую отдельно по рубрике выше.`,
		}];
		const questions = {};

		slice.forEach((item, index) => {
			const n = index + 1;
			input.push({ type: 'text', text: `Картинка ${n}:` });
			input.push(decisionImageInput(item.jpeg, resolution));
			questions[`img${n}`] = {
				type: 'choice',
				instructions: `Уровень Картинки ${n} по рубрике выше (правило 1: при сомнении выбирай более тяжёлый уровень).`,
				criteria: ADULT_BATCH_CRITERIA,
			};
		});

		requests++;
		const res = await callDecisions(model, { input, questions }, {
			apiKey: config.geminiModKey,
			onRequest: options.onUsage,
		});

		if (res.quota) {
			return { quota: true, error: res.error };
		}

		if (res.blocked) {
			if (slice.length === 1) {
				const verdict = {
					detector: ADULT_DECISION_DETECTOR,
					detectorVer: DETECTOR_VERSIONS.adultDecision,
					level: 'blocked',
					category: 'other',
					confidence: 'high',
					reason: `фильтр Decisions (${res.blocked.slice(0, 80)})`,
					raw: { blocked: res.blocked, probs: { clean: 0, mature: 0, prohibited: 1 } },
				};
				verdicts.set(slice[0].sha256, verdict);
				options.onVerdict?.(slice[0], verdict);
				return { quota: false, error: null };
			}

			const mid = Math.ceil(slice.length / 2);
			const left = await runSlice(slice.slice(0, mid));

			if (left.quota) {
				return left;
			}

			const right = await runSlice(slice.slice(mid));
			return { quota: right.quota, error: left.error || right.error };
		}

		if (res.error || !res.value) {
			return { quota: false, error: res.error ?? 'пустой ответ Decisions API' };
		}

		slice.forEach((item, index) => {
			const ans = res.value[`img${index + 1}`];

			if (!ans?.choice) {
				return;
			}

			const probs = ans.probabilities ?? {};
			const pPro = Number(probs.prohibited ?? 0);
			const verdict = {
				detector: ADULT_DECISION_DETECTOR,
				detectorVer: DETECTOR_VERSIONS.adultDecision,
				level: ans.choice,
				category: ans.choice === 'clean' ? 'none' : 'other',
				confidence: confLabel(Number(ans.confidence ?? pPro)),
				reason: pPro >= MOD_CONFIG.decisionCandidateProb ? `p(pro)=${pPro.toFixed(2)}` : '',
				raw: { choice: ans.choice, confidence: ans.confidence, probs },
			};
			verdicts.set(item.sha256, verdict);
			options.onVerdict?.(item, verdict);
		});

		return { quota: false, error: null };
	};

	const outcome = await runSlice(items);
	return { verdicts, quota: outcome.quota, error: outcome.error, requests };
}

/**
 * Подтверждающий одиночный взгляд через `gemini-decision-2` (Вариант А, раздел 17.8):
 * одна картинка на обычном разрешении с контекстом темы и вопроса.
 */
export async function checkDecisionAdultSingle(item, context = {}, options = {}) {
	const model = options.model ?? MOD_CONFIG.decisionModel;

	if (!config.geminiModKey) {
		return { error: 'нет ключа GEMINI_MOD_KEY', quota: false };
	}

	const about = [
		context.theme ? `Тема викторины: «${context.theme}».` : '',
		context.text ? `Вопрос: «${context.text}».` : '',
		context.answer ? `Ответ: «${context.answer}».` : '',
	].filter(Boolean).join(' ');

	const input = [
		{
			type: 'text',
			text: `${RUBRIC}\n\nТы проверяешь одну картинку в полном разрешении. Правило 1 снято: prohibited — только если нарушение действительно видно.${about ? `\n\n${about}` : ''}`,
		},
		decisionImageInput(item.jpeg, MOD_CONFIG.secondLookResolution),
	];

	const questions = {
		level: {
			type: 'choice',
			instructions: 'Окончательный уровень нарушения на картинке по рубрике (правило 1 снято).',
			criteria: ADULT_BATCH_CRITERIA,
		},
		category: {
			type: 'choice',
			instructions: 'Главная категория нарушения на картинке по рубрике.',
			criteria: ADULT_CATEGORY_CRITERIA,
		},
	};

	const res = await callDecisions(model, { input, questions }, {
		apiKey: config.geminiModKey,
		onRequest: options.onUsage,
	});

	if (res.quota) {
		return { quota: true, error: res.error };
	}

	if (res.blocked) {
		return {
			quota: false,
			verdict: {
				detector: ADULT_DECISION_SINGLE_DETECTOR,
				detectorVer: DETECTOR_VERSIONS.adultDecision,
				level: 'blocked',
				category: 'other',
				confidence: 'high',
				reason: `фильтр Decisions (${res.blocked.slice(0, 80)})`,
				raw: { blocked: res.blocked, probs: { clean: 0, mature: 0, prohibited: 1 } },
			},
		};
	}

	if (res.error || !res.value?.level?.choice) {
		return { quota: false, error: res.error ?? 'пустой ответ Decisions single' };
	}

	const lv = res.value.level;
	const cat = res.value.category;
	const probs = lv.probabilities ?? {};

	return {
		quota: false,
		verdict: {
			detector: ADULT_DECISION_SINGLE_DETECTOR,
			detectorVer: DETECTOR_VERSIONS.adultDecision,
			level: lv.choice,
			category: lv.choice === 'clean' ? 'none' : (cat?.choice ?? 'other'),
			confidence: confLabel(Number(lv.confidence ?? 0)),
			reason: `p(pro)=${Number(probs.prohibited ?? 0).toFixed(2)}`,
			raw: { choice: lv.choice, confidence: lv.confidence, probs, category: cat?.choice ?? 'none' },
		},
	};
}

/**
 * Визуальная оценка мемности пачки чистых JPEG через `gemini-decision-2` (шаг М1/М3).
 * Никогда не должна получать картинки из тем 18+ или запрещённые картинки.
 */
export async function checkDecisionMemeBatch(items, options = {}) {
	const model = options.model ?? MOD_CONFIG.decisionModel;
	const apiKey = options.apiKey ?? memeApiKey();
	const verdicts = new Map();

	if (!apiKey) {
		return { verdicts, quota: false, error: 'нет ключа Gemini для оценки мемности', requests: 0 };
	}

	if (items.length === 0) {
		return { verdicts, quota: false, error: null, requests: 0 };
	}

	const input = [{
		type: 'text',
		text: `${MEME_VISUAL_RUBRIC}\n\nНиже ${items.length} пронумерованных картинок. Оцени каждую отдельно по рубрике выше.`,
	}];
	const questions = {};

	items.forEach((item, index) => {
		const n = index + 1;
		input.push({ type: 'text', text: `Картинка ${n}:` });
		input.push(decisionImageInput(item.jpeg, MOD_CONFIG.firstPassResolution));
		questions[`img${n}`] = {
			type: 'choice',
			instructions: `Класс Картинки ${n}: мем (meme) или обычная картинка/кадр (plain).`,
			criteria: MEME_VISUAL_CRITERIA,
		};
	});

	const res = await callDecisions(model, { input, questions }, {
		apiKey,
		onRequest: options.onUsage,
	});

	if (res.quota) {
		return { verdicts, quota: true, error: res.error, requests: 1 };
	}

	if (res.blocked) {
		// На случай случайной блокировки не тратим квоту на деление ради мемов —
		// помечаем пропуск и идём дальше
		return { verdicts, quota: false, error: `blocked: ${res.blocked}`, requests: 1 };
	}

	if (res.error || !res.value) {
		return { verdicts, quota: false, error: res.error ?? 'пустой ответ Decisions meme', requests: 1 };
	}

	const threshold = MOD_CONFIG.meme.pVisual;

	items.forEach((item, index) => {
		const ans = res.value[`img${index + 1}`];

		if (!ans?.choice) {
			return;
		}

		const pMeme = Number(ans.probabilities?.meme ?? (ans.choice === 'meme' ? ans.confidence : 1 - (ans.confidence ?? 0)));
		const isMeme = pMeme >= threshold;
		const verdict = {
			detector: MEME_DECISION_DETECTOR,
			detectorVer: DETECTOR_VERSIONS.memeDecision,
			level: isMeme ? 'meme' : 'plain',
			category: isMeme ? 'meme' : 'none',
			confidence: pMeme.toFixed(4),
			reason: `p(meme)=${pMeme.toFixed(2)}`,
			raw: { choice: ans.choice, pMeme, probs: ans.probabilities ?? null },
		};
		verdicts.set(item.sha256, verdict);
		options.onVerdict?.(item, verdict);
	});

	return { verdicts, quota: false, error: null, requests: 1 };
}

/**
 * Контекстная проверка кандидатов `hate` из словаря (текст content.xml или транскрипт речи).
 * Отсеивает цитаты, названия песен/книг, учебный контекст и случайные омографы.
 *
 * @param {Array<{id: string, themeName?: string, text?: string, answer?: string, snippet: string, words: string[]}>} candidates
 * @returns {Promise<{confirmed: Map<string, {isHate: boolean, prob: number}>, quota: boolean, error: string|null, requests: number}>}
 */
export async function checkHateContext(candidates, options = {}) {
	const model = options.model ?? MOD_CONFIG.decisionModel;
	const apiKey = options.apiKey ?? config.geminiModKey;
	const confirmed = new Map();

	if (!apiKey || candidates.length === 0) {
		return { confirmed, quota: false, error: null, requests: 0 };
	}

	const lines = [
		'Ты проверяешь фрагменты текста или речи из викторины «Своя игра», которые покажут/озвучат в прямом эфире на Twitch.',
		'Словарь нашёл потенциальные слова ненависти (банворды Twitch: расовые, национальные, гомофобные оскорбления или нацистские лозунги).',
		'Ответь ДА (true), если в фрагменте действительно присутствует запрещённое на Twitch слово ненависти/оскорбление, которое прозвучит или появится на экране и может привести к бану канала.',
		'Ответь НЕТ (false), если это ложное срабатывание словаря, безобидное созвучие, энциклопедическая/историческая цитата без оскорбления или очевидная ошибка распознавания речи.',
		'',
	];
	const questions = {};

	candidates.forEach((cand, idx) => {
		const n = idx + 1;
		lines.push(`Фрагмент ${n} (слова: ${cand.words.join(', ')}):`);
		if (cand.themeName) lines.push(`  Тема: ${cand.themeName}`);
		if (cand.text) lines.push(`  Текст: ${cand.text.slice(0, 240)}`);
		if (cand.answer) lines.push(`  Ответ: ${cand.answer.slice(0, 140)}`);
		lines.push(`  Контекст: ${cand.snippet.slice(0, 260)}`);
		questions[`h${n}`] = {
			type: 'noul',
			instructions: `Содержит ли Фрагмент ${n} реальное запрещённое на Twitch слово ненависти (банворд), которое опасно показывать/озвучивать на стриме?`,
		};
	});

	const res = await callDecisions(model, {
		input: [{ type: 'text', text: lines.join('\n') }],
		questions,
	}, { apiKey, onRequest: options.onUsage });

	if (res.quota) {
		return { confirmed, quota: true, error: res.error, requests: 1 };
	}

	if (res.blocked) {
		// Фильтр Google сам заблокировал текст с hate-словами — подтверждаем как hate
		for (const cand of candidates) {
			confirmed.set(cand.id, { isHate: true, prob: 1, blocked: true });
		}
		return { confirmed, quota: false, error: null, requests: 1 };
	}

	if (res.error || !res.value) {
		return { confirmed, quota: false, error: res.error, requests: 1 };
	}

	candidates.forEach((cand, idx) => {
		const ans = res.value[`h${idx + 1}`];
		const prob = Number(ans?.noul ?? ans?.confidence ?? 0);
		confirmed.set(cand.id, { isHate: prob >= MOD_CONFIG.hateConfirmProb, prob });
	});

	return { confirmed, quota: false, error: null, requests: 1 };
}

/**
 * Контекстная проверка тем с риском >= 2, чтобы снять текстовый шум
 * вроде «В СССР секса не было» (раздел 6, шаг 1).
 *
 * @param {Array<{key: string, roundName: string, themeName: string, samples: string[]}>} themes
 * @returns {Promise<{adult: Map<string, boolean>, quota: boolean, requests: number}>}
 */
export async function checkRiskyThemesContext(themes, options = {}) {
	const model = options.model ?? MOD_CONFIG.decisionModel;
	const apiKey = options.apiKey ?? config.geminiModKey;
	const adult = new Map();

	if (!apiKey || themes.length === 0) {
		return { adult, quota: false, requests: 0 };
	}

	const lines = [
		'Ниже темы из пака викторины «Своя игра», в названиях которых нашлись слова про 18+, секс, хентай, эротику или гуро.',
		'Ответь ДА (true), если тема действительно про взрослый контент (18+, эротика, хентай, порно, откровенный косплей, расчленёнка).',
		'Ответь НЕТ (false), если это шутка/идиома или обычная безобидная викторина (например, «В СССР секса не было», история, обычное кино/музыка).',
		'',
	];
	const questions = {};

	themes.forEach((theme, idx) => {
		const n = idx + 1;
		lines.push(`Тема ${n}: [${theme.roundName}] ${theme.themeName}${theme.samples.length ? ` | Примеры: ${theme.samples.join('; ')}` : ''}`);
		questions[`t${n}`] = {
			type: 'noul',
			instructions: `Действительно ли Тема ${n} посвящена взрослому/откровенному контенту (18+, эротика, хентай, гуро)?`,
		};
	});

	const res = await callDecisions(model, {
		input: [{ type: 'text', text: lines.join('\n') }],
		questions,
	}, { apiKey, onRequest: options.onUsage });

	if (res.quota || res.error || !res.value) {
		return { adult, quota: Boolean(res.quota), requests: 1 };
	}

	themes.forEach((theme, idx) => {
		const ans = res.value[`t${idx + 1}`];
		const prob = Number(ans?.noul ?? ans?.confidence ?? 0);
		adult.set(theme.key, prob >= 0.5);
	});

	return { adult, quota: false, requests: 1 };
}
