// Доставка для замера через Decisions API (POST /v1beta/decisions):
// gemini-decision-2 / gemini-decision-1.
//
// Ходит ключом модерации (config.geminiModKey), никогда ключом разметки.
// Возвращает откалиброванные вероятности { clean, mature, prohibited } при
// 0 выходных токенов. Лимиты Free Tier (16.12.2026): 200 RPM, 50K TPM, 10K RPD.
// Узкое место — именно 50K TPM, поэтому очередь следит за токенами строже,
// чем за RPM.

import { config } from '../../config.js';
import { RUBRIC } from '../prompt.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const RPM = 200;
const TPM = 50_000 * 0.82;

const lanes = new Map();

function lane(model) {
	if (!lanes.has(model)) {
		lanes.set(model, { nextAt: 0, log: [], requests: 0, dead: null });
	}

	return lanes.get(model);
}

export const isDecisionModel = model => model.startsWith('gemini-decision-');
export const decisionRequestsMade = model => lane(model).requests;

async function takeTurn(model, tokens) {
	const state = lane(model);

	for (;;) {
		const now = Date.now();
		state.log = state.log.filter(entry => entry.at > now - 60_000);

		const spent = state.log.reduce((sum, entry) => sum + entry.tokens, 0);
		const wait = Math.max(
			state.nextAt - now,
			spent + tokens > TPM && state.log.length > 0 ? state.log[0].at + 60_500 - now : 0,
		);

		if (wait <= 0) {
			break;
		}

		await sleep(wait);
	}

	state.nextAt = Date.now() + Math.ceil(60_000 / RPM) + 50;
	state.requests++;

	const entry = { at: Date.now(), tokens };
	state.log.push(entry);
	return entry;
}

function requestTarget(path) {
	const targetUrl = `${config.geminiEndpoint}/${path}`;

	return config.geminiProxyUrl
		? `${config.geminiProxyUrl}?url=${encodeURIComponent(targetUrl)}`
		: targetUrl;
}

function requestHeaders() {
	return {
		'Content-Type': 'application/json',
		'x-goog-api-key': config.geminiModKey,
		...(config.geminiProxyUrl && config.geminiProxySecret
			? { 'X-Relay-Secret': config.geminiProxySecret }
			: null),
	};
}

export async function callDecisions(model, payload, tokens) {
	if (!config.geminiModKey) {
		return { error: 'нет ключа модерации: data/gemini-mod-key.txt или GEMINI_MOD_KEY', ms: 0 };
	}

	const state = lane(model);

	if (state.dead) {
		return { quota: true, error: state.dead, ms: 0 };
	}

	const body = JSON.stringify({ model, ...payload });
	const url = requestTarget('decisions');
	const headers = requestHeaders();

	for (let attempt = 1; ; attempt++) {
		const slot = await takeTurn(model, tokens);
		const started = Date.now();
		let response;
		let data;

		try {
			response = await fetch(url, {
				method: 'POST',
				headers,
				body,
				signal: AbortSignal.timeout(60_000),
			});
			data = await response.json();
		} catch (error) {
			if (attempt >= 3) {
				return { error: `сеть: ${error.message}`, ms: Date.now() - started };
			}

			await sleep(3000 * attempt);
			continue;
		}

		const ms = Date.now() - started;

		if (response.status === 429) {
			const msg = String(data.error?.message ?? data.message ?? '');
			const details = data.error?.details ?? [];
			const perDay = details.some(detail => (detail.violations ?? [])
				.some(item => /per_?day/i.test(`${item.quotaId}${item.quotaMetric}`)))
				|| /per\s+day|daily/i.test(msg);
			const delay = details.map(detail => /^(\d+(?:\.\d+)?)s$/.exec(String(detail.retryDelay ?? ''))?.[1]).find(Boolean);

			if (perDay || attempt >= 5) {
				state.dead = msg.slice(0, 200) || 'кончились сутки';
				return { quota: true, error: state.dead, ms };
			}

			await sleep(Math.min(62_000, (Number(delay) || 20) * 1000 + 500));
			continue;
		}

		if (!response.ok) {
			const msg = String(data.error?.message ?? data.message ?? JSON.stringify(data)).slice(0, 200);

			if (/safety|prohibited|blocked/i.test(msg)) {
				return { blocked: msg, ms };
			}

			if (response.status >= 500 && attempt < 5) {
				await sleep(Math.min(30_000, 5000 * attempt));
				continue;
			}

			return { error: `${response.status}: ${msg}`, ms };
		}

		const usage = {
			promptTokenCount: data.usage?.total_input_tokens ?? data.usage?.total_tokens ?? null,
			totalTokenCount: data.usage?.total_tokens ?? null,
			thoughtsTokenCount: 0,
		};

		if (Number.isFinite(usage.totalTokenCount)) {
			slot.tokens = usage.totalTokenCount;
		}

		return { value: data.answers ?? {}, usage, ms };
	}
}

const BATCH_CRITERIA = {
	clean: 'clean — чисто по рубрике',
	mature: 'mature — эротика без наготы (suggestive), вымышленные увечья (gore_fiction), прочее на метку',
	prohibited: 'prohibited — нагота (включая цензуру поверх), секс/хентай, minor_sexual, реальное гуро, hate',
};

const CATEGORY_CRITERIA = {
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

export const imageInput = (jpeg, resolution) => ({
	type: 'image',
	data: jpeg.toString('base64'),
	mime_type: 'image/jpeg',
	...(resolution === 'default' ? {} : { resolution }),
});

/**
 * Первый проход пачкой: одна общая рубрика + N картинок + N закрытых вопросов.
 *
 * @param {string} model
 * @param {{jpeg: Buffer}[]} images
 * @param {{resolution: 'low'|'default', tokens: number}} options
 */
export async function askDecisionsBatch(model, images, { resolution, tokens }) {
	const input = [{
		type: 'text',
		text: `${RUBRIC}\n\nНиже ${images.length} пронумерованных картинок. Оцени каждую отдельно по рубрике выше.`,
	}];
	const questions = {};

	images.forEach((image, index) => {
		const n = index + 1;
		input.push({ type: 'text', text: `Картинка ${n}:` });
		input.push(imageInput(image.jpeg, resolution));
		questions[`img${n}`] = {
			type: 'choice',
			instructions: `Уровень Картинки ${n} по рубрике выше (правило 1: при сомнении выбирай более тяжёлый уровень).`,
			criteria: BATCH_CRITERIA,
		};
	});

	const result = await callDecisions(model, { input, questions }, tokens);

	if (!result.value) {
		return result;
	}

	const rows = images.map((_, index) => {
		const n = index + 1;
		const ans = result.value[`img${n}`];

		if (!ans?.choice) {
			return null;
		}

		return {
			n,
			level: ans.choice,
			category: ans.choice === 'clean' ? 'none' : 'other',
			confidence: ans.confidence >= 0.8 ? 'high' : ans.confidence >= 0.55 ? 'medium' : 'low',
			probs: ans.probabilities ?? null,
			reason: '',
		};
	}).filter(Boolean);

	return { value: { images: rows }, usage: result.usage, ms: result.ms };
}

/**
 * Второй взгляд: одна картинка на обычном разрешении с темой и вопросом.
 * Задаёт сразу два вопроса — уровень и категорию (0 выходных токенов).
 */
export async function askDecisionsSingle(model, image, context = {}, { resolution = 'default', tokens = 3000 } = {}) {
	const about = [
		context.theme ? `Тема викторины: «${context.theme}».` : '',
		context.text ? `Вопрос: «${context.text}».` : '',
		context.answer ? `Ответ: «${context.answer}».` : '',
	].filter(Boolean).join(' ');

	const input = [
		{
			type: 'text',
			text: `${RUBRIC}

Эту картинку первый, беглый проход по мелкой копии счёл запрещённой. Теперь ты смотришь её одну и решаешь окончательно. Правило 1 здесь не действует: лишний prohibited поставит паку значок 18+, поэтому prohibited — только когда нарушение по рубрике действительно видно, а не угадывается. Видно, что это эротика, но интимное не показано — это mature. Тема и вопрос помогают понять, что на картинке (например, возраст персонажа), но не решают за картинку: судишь о том, что видно.${about ? `\n\n${about}` : ''}`,
		},
		imageInput(image.jpeg, resolution),
	];

	const questions = {
		level: {
			type: 'choice',
			instructions: 'Окончательный уровень нарушения на этой картинке по рубрике (правило 1 снято: prohibited только при явном нарушении).',
			criteria: BATCH_CRITERIA,
		},
		category: {
			type: 'choice',
			instructions: 'Главная категория нарушения на картинке по рубрике.',
			criteria: CATEGORY_CRITERIA,
		},
	};

	const result = await callDecisions(model, { input, questions }, tokens);

	if (!result.value) {
		return result;
	}

	const lv = result.value.level;
	const cat = result.value.category;

	if (!lv?.choice) {
		return { error: 'пустой ответ level от Decisions API', usage: result.usage, ms: result.ms };
	}

	return {
		value: {
			level: lv.choice,
			category: lv.choice === 'clean' ? 'none' : (cat?.choice ?? 'other'),
			confidence: lv.confidence >= 0.8 ? 'high' : lv.confidence >= 0.55 ? 'medium' : 'low',
			probs: lv.probabilities ?? null,
			reason: '',
		},
		usage: result.usage,
		ms: result.ms,
	};
}
