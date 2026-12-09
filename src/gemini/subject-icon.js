// Подбор и визуальная проверка иконок для тем «Пак целиком про одно» через
// сильнейшую доступную модель Gemini.
//
// Отдельно от src/indexer/subject-icons.js по границе ответственности: здесь
// только разговор с Gemini (выбор лучшей модели, план поиска источников и
// визуальный отбор по превью 64×64 + 22×22 + 16×16). Скачивание кандидатов
// и сборка AVIF живут в src/indexer/subject-icons.js.

import { ask } from './api.js';
import { MODELS, usage } from '../models.js';

/**
 * Сильнейшая из известных моделей Gemini, у которой на сегодня ещё есть квота.
 *
 * MODELS отсортирован по возрастанию ранга (Flash-Lite < Flash < Flagship вроде
 * Gemini 4 Hydrogen, см. src/gemini-models.js), поэтому идём с конца: сначала
 * флагман, затем старшие Flash, и только если у всех кончились сутки — Lite.
 *
 * @param {Set<string>} [exclude] модели, которые уже отказали в этом шаге
 * @returns {string|null}
 */
export function bestGeminiModel(exclude = new Set()) {
	const ranked = [...MODELS].sort((a, b) => b.rank - a.rank);

	for (const model of ranked) {
		if (exclude.has(model.id)) {
			continue;
		}

		const state = usage(model.id);

		if (state.unavailable || state.spentOut) {
			continue;
		}

		if (state.left !== null && state.left <= 0) {
			continue;
		}

		return model.id;
	}

	return null;
}

/**
 * Выполнить запрос на лучшей доступной модели Gemini.
 * Если у флагмана кончилась квота, он закрыт для ключа или перегружен —
 * переходит на следующую по силе модель.
 *
 * @returns {Promise<{value: any, model: string}>}
 */
async function askBest(prompt, schema, options = {}) {
	const skipped = new Set();

	while (true) {
		const model = bestGeminiModel(skipped);

		if (!model) {
			const error = new Error('нет доступных моделей Gemini с оставшейся квотой');
			error.noModels = true;
			throw error;
		}

		try {
			const result = await ask(prompt, schema, { ...options, model });
			return { value: result.value, model };
		} catch (error) {
			if (error.quota || error.overloaded || error.status === 404 || error.status === 403 || error.status === 400) {
				skipped.add(model);
				continue;
			}

			throw error;
		}
	}
}

const PLAN_SCHEMA = {
	type: 'OBJECT',
	properties: {
		kind: {
			type: 'STRING',
			enum: ['game', 'anime', 'media', 'music', 'brand', 'sport', 'generic'],
		},
		hasLogo: { type: 'BOOLEAN' },
		englishName: { type: 'STRING' },
		steamQuery: { type: 'STRING' },
		appStoreQuery: { type: 'STRING' },
		fandomWiki: { type: 'STRING' },
		simpleIconSlug: { type: 'STRING' },
		commonsQuery: { type: 'STRING' },
		officialSite: { type: 'STRING' },
		reason: { type: 'STRING' },
	},
	required: ['kind', 'hasLogo', 'englishName', 'reason'],
};

/**
 * Спросить лучшую модель Gemini, является ли тема конкретной франшизой/брендом
 * с собственным узнаваемым логотипом, и где именно искать квадратную эмблему.
 */
export async function planSubjectIcon(displayName, slug) {
	const prompt = [
		`Тема пака для «Своей игры»: "${displayName}" (slug: "${slug}").`,
		'Нужна официальная, чёткая 1:1 эмблема/иконка, которая хорошо читается даже в размере 16×16 px.',
		'',
		'1. Определи kind:',
		'   - game / anime / media (фильм, сериал, мультфильм, комикс) / music (группа, артист) / brand (бренд, язык программирования, город) / sport — если это конкретная сущность с официальным логотипом или узнаваемой эмблемой.',
		'   - generic — если это общая тема, жанр, эпоха, учебный предмет, праздник, солянка, категория без единого официального логотипа (например: «История», «Кулинария», «Русский рэп», «Киноактёры», «Психология»). Для generic ставь hasLogo=false.',
		'2. Если hasLogo=true, заполни поля поиска (пустую строку там, где источник не подходит):',
		'   - englishName: официальное английское название (или оригинальное латиницей).',
		'   - steamQuery: точное название игры в Steam (только для игр или франшиз с игрой в Steam).',
		'   - appStoreQuery: название официального приложения/игры в App Store (если есть).',
		'   - fandomWiki: поддомен на fandom.com (только имя до .fandom.com, например "madeinabyss", "hollowknight", "berserk", без URL).',
		'   - simpleIconSlug: slug в Simple Icons (латиница без пробелов, например "python", "valorant", только для известных брендов/игр/IT).',
		'   - commonsQuery: короткий запрос для поиска эмблемы/знака (не широкого текстового логотипа!) на Wikimedia Commons.',
		'   - officialSite: официальный домен без https:// (например "miabyss.com", "haxball.com"), только если точно уверен.',
		'   - reason: кратко (3–8 слов по-русски), какая эмблема идеально подойдёт.',
	].join('\n');

	return askBest(prompt, PLAN_SCHEMA);
}

const JUDGE_SCHEMA = {
	type: 'OBJECT',
	properties: {
		ok: { type: 'BOOLEAN' },
		bestIndex: { type: 'INTEGER' },
		reason: { type: 'STRING' },
	},
	required: ['ok', 'bestIndex', 'reason'],
};

/**
 * Показать лучшей модели Gemini склейку кандидатов (для каждого: 64×64 на тёмном,
 * 64×64 на светлом, 22×22 и 16×16 на тёмном) и попросить выбрать лучший или
 * отвергнуть все, если ни один не читается на 16×16 или не относится к теме.
 *
 * @param {string} displayName
 * @param {Array<{label: string, source: string}>} candidates
 * @param {Buffer} previewPng
 */
export async function judgeSubjectIcon(displayName, candidates, previewPng) {
	const list = candidates
		.map((item, index) => `  #${index + 1}: ${item.source}`)
		.join('\n');

	const prompt = [
		`На изображении показаны кандидаты иконки для темы «${displayName}» (нумерация #1..#${candidates.length} сверху вниз).`,
		'В каждой строке слева направо: 64×64 на тёмном фоне, 64×64 на светлом фоне, и реальные размеры показа 22×22 и 16×16 на тёмном фоне.',
		'',
		'Кандидаты:',
		list,
		'',
		'Оцени СТРОГО по правилам:',
		'1. Иконка должна точно и однозначно относиться к «' + displayName + '» (не чужая игра/бренд, не случайный арт, не посторонний персонаж).',
		'2. На 16×16 и 22×22 она обязана быть ЧЁТКОЙ и узнаваемой: отвергай мелкие широкие текстовые надписи, мыло, тёмные пятна, сливающиеся с фоном, и картинки с надписью «WIKI».',
		'3. Она должна быть видна и на тёмном, и на светлом фоне.',
		'',
		'Если есть достойный кандидат — верни ok=true и bestIndex (1-based номер лучшего).',
		'Если ни один не годится — верни ok=false и bestIndex=0.',
		'В reason кратко (до 12 слов по-русски) поясни выбор или причину отказа.',
	].join('\n');

	return askBest(prompt, JUDGE_SCHEMA, {
		images: [{ mimeType: 'image/png', data: previewPng.toString('base64') }],
	});
}
