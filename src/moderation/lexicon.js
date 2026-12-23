// Шаг 1 модерации: текстовый анализ content.xml и аудиотранскриптов без модели.
//
// Две задачи (nsfw-moderation.md, раздел 6, шаг 1 и раздел 17.5):
//   1. Оценить риск каждой темы (0..3), чтобы:
//      — проверять медиа от самого опасного к обычному;
//      — не слать рисковые темы (>= 2) в decision-2 (избегать бинарного деления на блоках);
//      — считать явную пометку автора (риск 3) независимым вторым источником;
//      — выбирать темы для аудио-транскрибации (риск >= 1).
//   2. Найти кандидатов `hate` (слова ненависти, за которые банит Twitch) в текстах
//      вопросов/ответов и в расшифровке речи. Каждое срабатывание словаря затем
//      подтверждается контекстным запросом decision-2 (чтобы цитаты, названия книг
//      и эрудиция не давали ложных срабатываний).
//
// Node-специфичных импортов нет.

const LOOKALIKE = {
	a: 'а', b: 'ь', c: 'с', e: 'е', h: 'н', k: 'к', m: 'м',
	o: 'о', p: 'р', t: 'т', x: 'х', y: 'у', z: 'з', 3: 'з', 0: 'о',
};

const CYRILLIC = /[а-яё]/;
const LATIN = /[a-z]/;

const unmask = word => (CYRILLIC.test(word) && LATIN.test(word)
	? word.replace(/[a-z30]/g, ch => LOOKALIKE[ch] ?? ch)
	: word);

/** Приведение строки к виду для сверки со словарём (регистр, ё→е, снятие латинских двойников). */
export function normalizeText(text) {
	return String(text ?? '')
		.toLowerCase()
		.replace(/ё/g, 'е')
		.replace(/@/g, 'а')
		.split(/([^\p{L}\p{N}+]+)/u)
		.map(unmask)
		.join('');
}

/**
 * Явная пометка автора о взрослом контенте (риск 3 — независимый источник).
 * Исключаем очевидные эрудит-шутки вроде «в ссср секса не было».
 */
const RISK_3_RULES = [
	/(?<![а-я0-9])18\s*\+|\+\s*18(?![а-я0-9])/,
	/(?<![a-z])(?:nsfw|r-?18|rule\s*34|onlyfans|brazzers|pornhub|xvideos|nhentai|hanime)(?![a-z])/,
	/(?:хентай|хэнтай|hentai|ahegao|ахегао)/,
	/(?:порн|porn|порев)/,
	/(?<![а-я])(?:гуро|расчлененк)(?![а-я])|(?<![a-z])gore(?![a-z])/,
	/(?<![а-я])(?:голы[ейх]|голая|обнаженк|сиськ|нюдс|для взрослых|пошл(?:ое|ые|ятин|о\b))/,
	/(?<![a-z])(?:nudes?|naked|hentai)(?![a-z])/,
	/(?<![а-я])(?:секс(?!офон|тет|тил|уальн(?:ая\s+революц|ое\s+воспитани))|эроти(?:к|ч))/,
	/(?<![a-z])sex(?![a-z])/,
];

/** Безопасные устойчивые фразы, снимающие ложный риск 3 у слова «секс». */
const SAFE_SEX_PHRASE = /в\s+ссср\s+секса\s+не\s+было|секс\s+в\s+большом\s+городе|секс\s+пистолз|sex\s+pistols|sex\s+education|половое\s+воспитание/i;

/** Пограничные темы (риск 2): этти, косплей, купальники, хоррор/увечья. */
const RISK_2_RULES = [
	/(?:этти|ecchi|фансервис|fanservice|панцу|pantsu|бдсм|bdsm)/,
	/(?:коспле[йяию]|cosplay)/,
	/(?:купальник|бикини|bikini|чулк|ляжк|бель[ея]|стринг)/,
	/(?:фаталити|fatality|mortal\s*kombat|труп(?:ы|ов|а\b)|расчлен|боди-?хоррор)/,
	/(?<![а-я])(?:хоррор|ужас(?:ы|тик)|жесть|шок-?контент|маньяк|вайфу|waifu|тян(?:ки|очки|ка|ок)?(?![а-я]))/,
	/(?<![a-z])(?:horror|milf|femboy|lewd)(?![a-z])/,
	/(?<![а-я])(?:милф|фембой|трап\s+или\s+тян)/,
];

/** Лёгкий сигнал (риск 1): мат, «всратое», «треш» — повод проверить аудио на hate. */
const RISK_1_RULES = [
	/(?<![а-я])(?:всрат|треш|трэш|кринж|рофл|черн(?:ый|ого|ух)|юмор\s+18|аморальн|осуждаю|банворд|твич|twitch|запретк)/,
	/(?<![а-я])(?:нахуй|пизд|блят|ебат|хуйн|сук[аи])/,
];

/**
 * Слова ненависти (Twitch Hateful Conduct — уровень prohibited).
 * Каждая находка проверяется контекстным запросом decision-2 (отсев цитат и названий).
 */
const HATE_RULES = [
	{ tag: 'homophobic_ru', pattern: /(?<![а-я])(?:пидор|пидар|пидр(?:а|у|ы|ом|ил)?|педик|педрил|гомик|гомосек)/g },
	{ tag: 'homophobic_en', pattern: /(?<![a-z])(?:faggot|faggots|fag(?![a-z])|dyke(?![a-z]))/g },
	{ tag: 'racial_n_ru', pattern: /(?<![а-я])(?:нигг(?:ер|а|у|ы|ом)?|нигер(?:а|у|ы|ом)?|негритос)/g },
	{ tag: 'racial_n_en', pattern: /(?<![a-z])(?:nigger|niggers|nigga|niggas|n1gg)/g },
	{ tag: 'ethnic_ru', pattern: /(?<![а-я])(?:хохл(?!ом)[а-я]*|хохол(?![а-я])|москал[а-я]*|жид(?![кнео])[а-я]{0,4}(?![а-я])|хач(?:ик|ей|ам|и(?![а-я]))|чурк(?:а|и|у|ой|ам|ами|ах)(?![а-я])|узкоглаз|черножоп)/g },
	{ tag: 'ableist_en', pattern: /(?<![a-z])(?:retarded|retard(?![a-z]))/g },
	{ tag: 'nazi_slur', pattern: /(?<![а-я])(?:зиг\s+хайль|хайль\s+гитлер)|(?<![a-z])(?:heil\s+hitler|sieg\s+heil|white\s+power)/g },
];

/** Оценить риск одной темы (0..3) по названиям раунда и темы. */
export function classifyThemeRisk(roundName, themeName) {
	const raw = `${roundName ?? ''} ${themeName ?? ''}`.trim();
	const norm = normalizeText(raw);

	if (!norm) {
		return 0;
	}

	if (!SAFE_SEX_PHRASE.test(norm) && RISK_3_RULES.some(rule => rule.test(norm))) {
		return 3;
	}

	if (RISK_2_RULES.some(rule => rule.test(norm))) {
		return 2;
	}

	if (RISK_1_RULES.some(rule => rule.test(norm))) {
		return 1;
	}

	return 0;
}

/** Найти все срабатывания словаря `hate` в произвольном тексте (вопрос, ответ или транскрипт). */
export function scanHateText(text) {
	const norm = normalizeText(text);

	if (!norm) {
		return [];
	}

	const hits = [];

	for (const { tag, pattern } of HATE_RULES) {
		pattern.lastIndex = 0;
		let match;

		while ((match = pattern.exec(norm)) !== null) {
			const start = Math.max(0, match.index - 40);
			const end = Math.min(norm.length, match.index + match[0].length + 40);
			hits.push({
				tag,
				word: match[0],
				snippet: norm.slice(start, end).trim(),
			});

			if (hits.length >= 10) {
				return hits;
			}
		}
	}

	return hits;
}

/**
 * Полный текстовый разбор пака из content.xml (без вызова модели):
 *   — риск каждой темы `round:theme` → 0..3;
 *   — список кандидатов `hate` с привязкой к вопросу/теме/файлу.
 *
 * @param {{round: number, roundName: string, theme: number, themeName: string,
 *   question: number, text?: string, answer?: string, file?: string}[]} entries
 *   записи mediaMap (или вопросов content.xml)
 * @param {string} [packName]
 */
export function scanPackText(entries, packName = '') {
	const themeRisk = new Map();
	const themeMeta = new Map();
	const hateCandidates = [];
	const seenHate = new Set();

	const packRisk = classifyThemeRisk('', packName);

	for (const item of entries) {
		const tKey = `${item.round}:${item.theme}`;

		if (!themeRisk.has(tKey)) {
			let risk = classifyThemeRisk(item.roundName, item.themeName);
			// Если сам пак назван 18+, не поднимаем все темы до 3, но ставим минимум 1
			// (для проверки аудио и порядка очереди)
			if (risk === 0 && packRisk >= 3) {
				risk = 1;
			}
			themeRisk.set(tKey, risk);
			themeMeta.set(tKey, {
				round: item.round,
				roundName: item.roundName,
				theme: item.theme,
				themeName: item.themeName,
				risk,
				samples: [],
			});
		}

		const meta = themeMeta.get(tKey);
		if (meta.samples.length < 4 && (item.text || item.answer)) {
			const s = [item.text, item.answer].filter(Boolean).join(' → ').slice(0, 120);
			if (s) meta.samples.push(s);
		}

		// Повышаем риск темы до 1, если в вопросах/именах файлов есть явные маркеры
		const qText = [item.themeName, item.text, item.answer, item.file].filter(Boolean).join(' ');
		const qKey = `${item.round}:${item.theme}:${item.question}`;

		if (!seenHate.has(qKey)) {
			const hits = scanHateText(qText);

			if (hits.length > 0) {
				seenHate.add(qKey);
				hateCandidates.push({
					round: item.round,
					roundName: item.roundName,
					theme: item.theme,
					themeName: item.themeName,
					question: item.question,
					side: item.side ?? 'question',
					file: item.file ?? '',
					text: String(item.text ?? '').slice(0, 300),
					answer: String(item.answer ?? '').slice(0, 200),
					hits,
				});
			}
		}
	}

	return {
		packRisk,
		themeRisk,
		themeMeta,
		hateCandidates,
	};
}
