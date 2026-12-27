// Что делать, когда Gemini отвечает отказом: перейти на запасную модель
// или свернуть разметку до следующего раза.
//
// Порознь от самой разметки потому, что вопрос этот общий на все три шага,
// которые ходят к модели (тематики, описания, «всё о паке»), а решение
// у него одно на весь запуск: кончившиеся суточные запросы кончились для всех
// сразу, и узнать об этом каждому шагу порознь означало бы упереться в предел
// по три раза.

import { activeModel, hasGemini, useModel } from '../gemini/api.js';
import { isTransportError } from '../gemini/transport.js';
import { nextSpareModel, usage, usageLine } from '../models.js';
import { fallback, fallbackAny } from './options.js';
import { say } from './progress.js';

/**
 * Ошибка, после которой следующий пак получит ровно то же самое: неверный ключ,
 * неизвестная модель, кончившиеся лимиты. Признак ставит сам src/gemini/api.js; строки
 * оставлены для ошибок, пришедших не оттуда.
 */
function isFatalGeminiError(error) {
	return error.fatal === true || /ключа|API key|API_KEY|not found|permission/i.test(error.message);
}

/**
 * Кончившиеся лимиты — беда общая: если их не хватило на тематики, то и на
 * описания не хватит. Обе полосы смотрят на этот признак и сворачиваются,
 * вместо того чтобы выяснять то же самое заново на каждом оставшемся паке.
 */
export let geminiQuotaSpent = false;

/**
 * Сетевой/прокси предохранитель: после нескольких подряд таймаутов или обрывов
 * соединения до получения любого HTTP-ответа API останавливаем шаги Gemini,
 * не помечая при этом суточную квоту исчерпанной.
 */
const GEMINI_NET_STREAK_LIMIT = 5;
let geminiNetStreak = 0;
export let geminiTransportDown = false;

/** Сбросить счётчик сетевых отказов при любом успешном ответе модели. */
export function noteGeminiSuccess() {
	geminiNetStreak = 0;
}

/**
 * Модели, которые уже отказали в этом запуске (кончились сутки, перегрузка 503
 * или модель закрыта для ключа). Не даёт каскаду --fallback=any метаться по кругу
 * между двумя перегруженными моделями вместо спуска строго по убыванию силы.
 */
const skippedModels = new Set();

/** Является ли отказ проблемой именно конкретной модели, а не всего ключа. */
function isModelUnavailableError(error, model) {
	if (error.status === 401) {
		return false;
	}

	return error.status === 404
		|| error.status === 403
		|| usage(model).unavailable;
}

/**
 * Перейти на следующую по силе живую модель, если запуску разрешён --fallback.
 *
 * @param {string} step от чьего имени писать в лог
 * @param {string} model модель, которой отказали
 * @param {string} reason короткое объяснение для лога
 * @returns {boolean} перешли ли на другую: false — продолжать нечем
 */
function stepDownModel(step, model, reason) {
	if (!fallback) {
		return false;
	}

	// Полос две и работников в каждой несколько: отказ по одному и тому же лимиту
	// прилетает разом с нескольких сторон. Переключает первый, кто добежал,
	// а остальные видят, что модель уже не та, которой им отказали, — и молчат.
	// Иначе один кончившийся лимит перебрал бы весь список запасных подряд
	if (model !== activeModel()) {
		return true;
	}

	skippedModels.add(model);
	const next = nextSpareModel(model, { any: fallbackAny, exclude: skippedModels });

	if (!next) {
		return false;
	}

	useModel(next);
	say(step, `${model}: ${reason} — перехожу на ${next}. ${usageLine(next)}`);

	return true;
}

/**
 * Кончились суточные запросы: перейти на запасную модель или свернуть полосу.
 *
 * Зовётся оттуда, где раньше стояло просто «geminiQuotaSpent = true». Разница
 * в одном: сперва спрашивается, есть ли чем продолжать (см. nextSpareModel
 * в models.js), и только если нечем — ночь на этом кончается.
 *
 * @param {string} step от чьего имени писать в лог
 * @param {string} model модель, которой этот запрос отказали
 * @returns {boolean} перешли ли на другую: false — полоса сворачивается
 */
function switchModel(step, model) {
	return stepDownModel(step, model, 'суточные запросы кончились');
}

/**
 * Что делать с ошибкой модели, прилетевшей в полосу.
 *
 * Обычная ошибка (сеть, оборванный ответ) полосу не трогает: следующий пак
 * вполне может разобраться. Ошибка, после которой следующий получит то же самое,
 * сворачивает полосу — кроме одного случая: кончившиеся суточные запросы или
 * недоступность конкретной модели можно пережить, перейдя на следующую по силе.
 *
 * @param {string} step от чьего имени писать в лог
 * @param {Error} error что пришло
 * @param {string} model модель, которой отказали
 */
export function noteGeminiFailure(step, error, model) {
	if (isTransportError(error)) {
		geminiNetStreak++;

		if (geminiNetStreak >= GEMINI_NET_STREAK_LIMIT && !geminiTransportDown) {
			geminiTransportDown = true;
			say(step, `сеть/прокси Gemini недоступны (${geminiNetStreak} сетевых отказов подряд: ${error.message}) — `
				+ 'останавливаю разметку, суточная квота не затронута.');
		}

		return;
	}

	// Получен осмысленный ответ API (даже с ошибкой) — транспорт жив
	geminiNetStreak = 0;

	if (!isFatalGeminiError(error)) {
		return;
	}

	// Кончились сутки или модель закрыта/недоступна: если есть чем продолжать,
	// полоса не сворачивается вовсе — просто дальше спрашивается следующая
	if (error.quota === true && switchModel(step, model)) {
		return;
	}

	if (isModelUnavailableError(error, model) && stepDownModel(step, model, 'недоступна для ключа')) {
		return;
	}

	geminiQuotaSpent = geminiQuotaSpent || error.quota === true;
	say(step, stopReason(error));
}

/**
 * Модель перегружена, недоступна или выбрала сутки: перейти на следующую по силе,
 * если запуску это разрешено (--fallback), — и тогда шаг спрашивает про те же
 * паки ещё раз.
 *
 * Нужно свежему обходу (начинает с самой мощной модели — Gemini 4 Helium — и при
 * сбое/квоте спускается строго по убыванию: Hydrogen → 3.8 Flash → ... → Lite).
 *
 * @returns {boolean} перешли ли на другую модель
 */
export function overloadSwitch(step, error, model) {
	if (error.quota === true) {
		return switchModel(step, model);
	}

	if (isModelUnavailableError(error, model)) {
		return stepDownModel(step, model, 'недоступна');
	}

	if (error.overloaded !== true) {
		return false;
	}

	return stepDownModel(step, model, 'перегружена');
}

/** Что написать, сворачивая полосу. Кончившиеся лимиты — не поломка. */
function stopReason(error) {
	return error.quota === true
		? `у ${activeModel()} кончились суточные лимиты. Оставшиеся паки разберутся при следующем запуске: `
			+ 'шаг и так берёт только те, у которых разметки нет.'
		: 'останавливаю шаг: следующий пак получит ту же ошибку.';
}

/** Общая проверка перед шагом с моделью. Возвращает false, если спрашивать некого. */
export function geminiReady(step) {
	if (!hasGemini()) {
		say(step, 'пропускаю, нет ключа Gemini (data/gemini-key.txt или GEMINI_API_KEY)');
		return false;
	}

	if (geminiQuotaSpent) {
		say(step, 'пропускаю, лимиты Gemini кончились');
		return false;
	}

	if (geminiTransportDown) {
		say(step, 'пропускаю, сеть/прокси Gemini недоступны');
		return false;
	}

	// Если стартовая модель уже закрыта для ключа или выбрала лимит за сегодня —
	// при включённом --fallback спускаемся сразу к сильнейшей живой модели
	while (true) {
		const current = activeModel();
		const left = usage(current);

		if (left.unavailable) {
			if (stepDownModel(step, current, `закрыта для ключа (${left.refusal ?? 'без объяснений'})`)) {
				continue;
			}

			say(step, `пропускаю: модель ${current} закрыта для этого ключа (${left.refusal ?? 'без объяснений'})`);
			return false;
		}

		if (left.spentOut || (left.exact && left.left !== null && left.left <= 0)) {
			if (switchModel(step, current)) {
				continue;
			}

			say(step, `пропускаю: у ${current} лимиты на сегодня уже кончились (${usageLine(current)})`);
			geminiQuotaSpent = true;
			return false;
		}

		return true;
	}
}
