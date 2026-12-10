// Серия: «Ночные посиделки №80», «Ночные посиделки №81 (Remaster pack №23)» —
// паки одного автора с одним названием и разными номерами.
//
// Общий модуль для Worker и домашнего сервера: Node-специфичного здесь нет
// и быть не может (см. AGENTS.md).
//
// Зачем он нужен сразу в двух местах:
//   - колонка похожих на странице пака (cf/src/library/similar.js): поднимает
//     соседние части в «Ещё от автора» и собирает вкладку «Из той же серии»;
//   - отбор библиотеки (cf/src/library/filters.js и src/server/filters.js):
//     страница всех паков серии (?author=…&series=…) обязана отбирать ровно
//     те же самые паки, что и вкладка в колонке.

/**
 * Снять хвостовые примечания в скобках: «Ночные посиделки №81 (Remaster pack №23)»
 * → «Ночные посиделки №81», «Кубок вызова-2 (2001)» → «Кубок вызова-2».
 *
 * Скобки в начале названия («(Аниме) пак №1») не трогаем: там обычно стоит
 * сама тематика, а не пометка про ремастер или год. И снимаем только пока
 * снаружи остаётся осмысленная основа — не меньше трёх букв.
 */
function stripTrailingNotes(name) {
	let text = String(name ?? '').trim();

	while (true) {
		const trimmed = text.replace(/\s*(?:\([^()]*\)|\[[^[\]]*\])\s*$/, '').trim();

		if (trimmed === text) {
			break;
		}

		const letters = (trimmed.match(/\p{L}/gu) ?? []).length;

		if (letters < 3) {
			break;
		}

		text = trimmed;
	}

	return text;
}

/**
 * Слова-маркеры выпуска: всегда игнорируются в ключе серии и вычищаются
 * вместе с меняющимся номером выпуска.
 */
const ALWAYS_MARKER_RE = /^(?:часть|part|vol|ver|v|выпуск|ep|episode)$/iu;

/** Короткие маркеры («ч.1», «pt.3»), которые считаются маркером выпуска только рядом с цифрой. */
const CONTEXT_MARKER_RE = /^(?:pt|ч)$/iu;

/** Порядковые окончания, приклеенные к числу («1й», «2-й», «3-я»). */
const ORDINAL_SUFFIX_RE = /^(?:й|я|е|ой|ий|ый|ая|ое)$/iu;

/**
 * Разбить название (после снятия хвостовых скобок) на значимые слова (те же,
 * из которых строится seriesKey) и промежутки (слоты) между ними.
 *
 * `slots.length === words.length + 1`:
 *   - `slots[0]` — всё до первого значимого слова (ведущий номер `#125 `, `47. `);
 *   - `slots[i]` — всё между `words[i - 1]` и `words[i]` (встроенный номер `-1 `, `№3 `);
 *   - `slots[words.length]` — всё после последнего слова (хвостовой номер, дата, версия).
 *
 * У всех паков одной серии последовательность `words` (в нижнем регистре с ё→е)
 * и число слотов совпадают 1-в-1, поэтому по группе названий можно точно отличить
 * меняющийся номер выпуска от постоянных чисел, входящих в само название серии
 * («29 минут 15 секунд», «Pomeha21», «Mafia 2», «2004 Юбилей»).
 */
function splitSeriesSlots(raw, { keepNotes = false } = {}) {
	const base = keepNotes ? String(raw ?? '').trim() : stripTrailingNotes(raw);
	const words = [];
	const slots = [];
	const wordRe = /\p{L}+/gu;
	let lastEnd = 0;
	let match;

	while ((match = wordRe.exec(base)) !== null) {
		const word = match[0];
		const norm = word.toLowerCase().replace(/ё/g, 'е');
		const before = base.slice(lastEnd, match.index);
		const rest = base.slice(match.index + word.length);
		const after = rest.slice(0, 8);
		const isOrdinal = ORDINAL_SUFFIX_RE.test(word) && /\d-?$/.test(before);
		const isContextMarker = CONTEXT_MARKER_RE.test(norm)
			&& (/\d[\s.\-_]*$/.test(before) || /^[\s.\-_№#]*\d/.test(after));
		// Предлог «от» перед хвостовой датой («ТелеСИ от 24.02.2024», «... пак №1 от 26.08.2018 v. 1.0»)
		const isDatePrep = norm === 'от'
			&& /^\s+\d{1,2}\.\d{1,2}\.\d{2,4}(?:[\s.,/_-]*(?:v\.?|ver\.?)?\s*\d+(?:\.\d+)*)*[\s\p{Extended_Pictographic}\uFE0F\u200D!?.…]*$/iu.test(rest);

		if (ALWAYS_MARKER_RE.test(norm) || isOrdinal || isContextMarker || isDatePrep) {
			continue;
		}

		slots.push(base.slice(lastEnd, match.index));
		words.push({ raw: word, norm });
		lastEnd = match.index + word.length;
	}

	slots.push(base.slice(lastEnd));
	return { base, words, slots };
}

/**
 * Название без номера: «Солянка № 5 от GoldensFire» → «солянка от goldensfire»,
 * «Ночные посиделки №81 (Remaster pack №23)» → «ночные посиделки»,
 * «#125 Большая Солянка (Remastered)» → «большая солянка».
 * Короче трёх букв — не серия: «Пак 3» и «Пак 7» у одного автора бывают про
 * совсем разное.
 */
export function seriesKey(name, options) {
	const { words } = splitSeriesSlots(name, options);
	const key = words.map(item => item.norm).join(' ').trim();

	return key.length >= 3 ? key : null;
}

/**
 * Отобрать из паков автора те, что относятся к запрошенной серии (`?series=…`).
 *
 * Если название серии само оканчивается скобками («Музпак (солянка)»,
 * «Ryukishi07 (First Mirage Executioner)»), сначала сверяем с сохранением скобок,
 * и только если ничего не нашлось (например, в ссылке передано полное имя пака
 * с «(Remastered)») — по обычному seriesKey со снятыми примечаниями.
 */
export function filterSeriesRows(rows, series) {
	const wanted = seriesKey(series);
	const wantedFull = seriesKey(series, { keepNotes: true });

	if (!wanted && !wantedFull) {
		return [];
	}

	if (wantedFull && wantedFull !== wanted) {
		const exact = (rows ?? []).filter(row => seriesKey(row.name) === wantedFull);

		if (exact.length > 0) {
			return exact;
		}
	}

	return wanted ? (rows ?? []).filter(row => seriesKey(row.name) === wanted) : [];
}

/** Числовая сигнатура слота: все числа в нём по порядку. */
function slotNumbers(slot) {
	return (slot.match(/\d+(?:\.\d+)?/g) ?? []).join('|');
}

/** Позиции всех чисел в слоте. */
function slotNumberTokens(slot) {
	const out = [];
	const re = /\d+(?:\.\d+)?/g;
	let match;

	while ((match = re.exec(slot)) !== null) {
		out.push({ start: match.index, end: match.index + match[0].length, text: match[0] });
	}

	return out;
}

/**
 * Номер в серии — последнее число в основе названия (до хвостовых скобок вроде
 * «(Remaster pack №23)» или «(2001)»). Нет числа — нет и номера.
 */
export function seriesNumber(name) {
	const base = stripTrailingNotes(name);
	const found = /(\d+(?:\.\d+)?)(?!.*\d)/.exec(base) ?? /(\d+(?:\.\d+)?)(?!.*\d)/.exec(String(name ?? ''));

	return found ? Number(found[1]) : null;
}

/** Та же ли это серия, что у пака с таким названием. */
export function sameSeries(name, other) {
	const key = seriesKey(name);

	return key !== null && key === seriesKey(other);
}

/**
 * Есть ли у группы паков с общим seriesKey настоящая нумерация.
 *
 * Защита от тёзок без номеров и повторяющихся чисел в никах/годах:
 * у части авторов десятки разных паков названы одинаково («Вопросы SIGame»,
 * «1 ноября 2016», «Эрудиция Zenit4ikHS»). У них числа либо отсутствуют,
 * либо идентичны во всех паках группы. Настоящая серия требует, чтобы хотя бы
 * в одной позиции числа реально различались между выпусками.
 */
export function isRealSeries(names) {
	if (!Array.isArray(names) || names.length < 2) {
		return false;
	}

	const parsed = names.map(splitSeriesSlots);
	const slotCount = parsed[0].slots.length;

	for (let i = 0; i < slotCount; i++) {
		const sigs = new Set();
		let hasDigits = false;

		for (const item of parsed) {
			if (item.slots.length !== slotCount) {
				continue;
			}

			const sig = slotNumbers(item.slots[i]);

			if (sig) {
				hasDigits = true;
			}

			sigs.add(sig);
		}

		if (hasDigits && sigs.size >= 2) {
			return true;
		}
	}

	// Запасной случай: номера выпусков вынесены в хвостовые скобки — например
	// «"100 самых влиятельных людей в истории" (1/2)» и «(2/2)», «Свояк Коньяк 2017 (1 пак)»
	// и «(2 пак)». Игнорируем 4-значные годы вроде «(2025 Fixed)», чтобы фикс одного
	// и того же пака не превращался в серию.
	const tailSigs = new Set();
	let hasTailNum = false;

	for (const raw of names) {
		const text = String(raw ?? '').trim();
		const base = stripTrailingNotes(text);
		const tail = text.slice(base.length);
		const nums = (tail.match(/\d+(?:\.\d+)?/g) ?? []).filter(num => !/^(?:19|20)\d{2}$/.test(num));

		if (nums.length > 0) {
			hasTailNum = true;
		}

		tailSigs.add(nums.join('|'));
	}

	return hasTailNum && tailSigs.size >= 2;
}

/**
 * Человеческое название серии из имени одного пака (когда под рукой нет
 * остальных выпусков группы):
 *   «Ночные посиделки №81 (Remaster pack №23)» → «Ночные посиделки»
 *   «#125 Большая Солянка (Remastered)» → «Большая Солянка»
 *   «Шёпот пламени №16 🔥» → «Шёпот пламени»
 *   «29 минут 15 секунд #10» → «29 минут 15 секунд»
 *   «Солянка № 5 от GoldensFire» → «Солянка от GoldensFire»
 */
export function cleanSeriesTitle(name) {
	let text = stripTrailingNotes(name);

	// Эмодзи и декоративные символы на хвосте («Шёпот пламени №16 🔥»)
	text = text.replace(/[\s\p{Extended_Pictographic}\uFE0F\u200D!?.…]+$/gu, '').trim();

	// Ведущий явный номер выпуска: «#125 Большая Солянка», «№2 - Солянка», «47. Грязные танцы»
	const withoutLead = text
		.replace(/^(?:[№#]\s*\d+(?:\.\d+)?|\d+\.)(?:[\s\-–—:.,/]+|$)/iu, '')
		.trim();

	if ((withoutLead.match(/\p{L}/gu) ?? []).length >= 3) {
		text = withoutLead;
	}

	// Хвостовой номер выпуска: «№80», «#10», «-2», «часть 3», «pt.3», «ч.2», «v2», «1/2», « 31»
	const withoutTail = text
		.replace(/(?:[\s\-–—:.,/_]*)(?:(?:часть|part|pt\.?|vol\.?|ver\.?|v\.?|выпуск|ep\.?|episode|ч\.?)\s*)?(?:[№#]+\s*)?\d+(?:[./]\d+)*\s*$/iu, '')
		.trim();

	if ((withoutTail.match(/\p{L}/gu) ?? []).length >= 3) {
		text = withoutTail;
	}

	// Встроенный номер с явным знаком («Солянка № 5 от GoldensFire», «Чилловый кинопак№3 By Pomeha21»)
	const withoutMid = text
		.replace(/(?:^|\s*)(?:(?:часть|part|pt\.?|vol\.?|ver\.?|v\.?|выпуск|ep\.?|episode)\s+)?[№#]+\s*\d+(?:\.\d+)?(?=\s|$)/iu, ' ')
		.trim();

	if ((withoutMid.match(/\p{L}/gu) ?? []).length >= 3) {
		text = withoutMid;
	}

	text = text
		.replace(/^[\s\-–—:.,№#]+|[\s\-–—:.,№#_]+$/g, '')
		.replace(/\s+/g, ' ')
		.trim();

	return (text.match(/\p{L}/gu) ?? []).length >= 2 ? text : stripTrailingNotes(name).trim();
}

/**
 * Сколько начальных и конечных чисел в переменном слоте ОБЩИЕ для всех паков
 * серии — их нужно сохранить, вырезав только меняющийся номер выпуска:
 *   ['3', '3 #1', '3 #3']          → prefix=1 («b1trat3»)
 *   [' 3-1', ' 3-2', ' 3-3']       → prefix=1 («Domovina 3»)
 *   [' 2026 v0.6', ' 2026 v0.5']   → prefix=1 («Хеллоун 2026»)
 *   [' 18+', ' 18+ 2']             → prefix=1 («… от 0 до 18+»)
 *   [' 2 999', ' 999']             → suffix=1 («666 Music 999»)
 */
function commonSlotEdges(slotValues) {
	const tokenLists = slotValues.map(slotNumberTokens);

	if (tokenLists.some(list => list.length === 0)) {
		return { prefix: 0, suffix: 0 };
	}

	// Даты вида DD.MM.YYYY / DD.MM.YY удаляются целиком, даже если год совпадает
	if (slotValues.some(val => /(?:^|[^\d])\d{1,2}\.\d{1,2}\.\d{2,4}(?:[^\d]|$)/.test(val))) {
		return { prefix: 0, suffix: 0 };
	}

	const minLen = Math.min(...tokenLists.map(list => list.length));

	let prefix = 0;

	while (prefix < minLen) {
		const val = tokenLists[0][prefix].text;

		if (!tokenLists.every(list => list[prefix].text === val)) {
			break;
		}

		// Не оставлять числитель дроби («1/2» vs «1/4»)
		if (slotValues.some((str, idx) => str[tokenLists[idx][prefix].end] === '/')) {
			break;
		}

		prefix++;
	}

	let suffix = 0;

	while (suffix < minLen - prefix) {
		const val = tokenLists[0][tokenLists[0].length - 1 - suffix].text;

		if (!tokenLists.every(list => list[list.length - 1 - suffix].text === val)) {
			break;
		}

		// Не оставлять знаменатель дроби («1/2», «2/2»), часть версии («v1.3») или номера («#3»)
		if (slotValues.some((str, idx) => {
			const tok = tokenLists[idx][tokenLists[idx].length - 1 - suffix];
			const before = str.slice(0, tok.start);
			const prev = before.slice(-1);

			return prev === '/' || prev === '.' || prev === '_'
				|| /(?:^|[^\p{L}])(?:v|ver|vol|pt|part|часть|ч|выпуск|ep|episode)\.?\s*$/iu.test(before)
				|| /[№#]\s*$/.test(before);
		})) {
			break;
		}

		suffix++;
	}

	return { prefix, suffix };
}

/** Очистить вырезаемый фрагмент переменного слота от чисел, маркерных слов и номерных знаков. */
function cleanVariableChunk(chunk, { isLeading, isTrailing }) {
	let s = chunk;

	if (isTrailing) {
		s = s.replace(/[\s\p{Extended_Pictographic}\uFE0F\u200D!?.…]+$/gu, '');
	}

	s = s
		.replace(/(?<!\p{L})от\s+\d{1,2}\.\d{1,2}\.\d{2,4}/giu, ' ')
		.replace(/\d+(?:[.,/_-]\d+)*(?:%|-?(?:й|я|е|ой|ий|ый|ая|ое)(?!\p{L}))?/giu, ' ')
		.replace(/(?<!\p{L})(?:часть|part|pt|vol|ver|v|выпуск|ep|episode|ч)\.?(?!\p{L})/giu, ' ')
		.replace(/[№#]+/g, ' ')
		.replace(/\(\s*\)|\[\s*\]/g, ' ');

	if (isLeading) {
		s = s.replace(/^[\s\-–—:.,/_|+]+/, '');
		s = s.replace(/[\s\-–—:.,/_+]+$/, '');
		s = s.replace(/^(?:\(\s*\)|\[\s*\])\s*/, '');
		return s;
	}

	if (isTrailing) {
		const emoticon = /([;:]\)+)\s*$/.exec(s)?.[1] ?? '';

		if (emoticon) {
			s = s.slice(0, s.lastIndexOf(emoticon));
		}

		s = s.replace(/[\s\-–—:.,/_|+]+$/, '');
		s = s.replace(/\s*(?:\(\s*\)|\[\s*\])$/, '');

		// Если после чистки осталась осмысленная хвостовая декорация вроде « ===», сохраняем пробел перед ней
		if (/^\s+\S/.test(s) && !/^[\s\-–—:.,/_+]+$/.test(s)) {
			s = ` ${s.trim()}`;
		} else {
			s = s.replace(/^[\s\-–—:.,/_+]+/, '');
		}

		return s + emoticon;
	}

	// Внутренний фрагмент между двумя значимыми словами: сохраняем структурные знаки
	if (/[()[\]|:"«»]|\/\//.test(s)) {
		return s
			.replace(/\s*\/\/\s*/g, ' // ')
			.replace(/\s*([([«])\s*/g, ' $1')
			.replace(/\s*([)\]»])\s*/g, '$1 ')
			.replace(/\s*:\s*/g, ': ')
			.replace(/\s*\|\s*/g, ' | ')
			.replace(/(?<!\/)[–—.,_]+/g, ' ')
			.replace(/\s+-\s+/g, ' - ')
			.replace(/(?<=\S)-(?=\s)|(?<=\s)-(?=\S)|^-+|-+$/g, ' ')
			.replace(/\s+/g, ' ');
	}

	return ' ';
}

/** Очистить переменный слот, сохраняя общие для всей серии числа по его краям. */
function stripVariableSlot(slot, index, totalSlots, edges) {
	const isLeading = index === 0;
	const isTrailing = index === totalSlots - 1;
	const tokens = slotNumberTokens(slot);

	if ((edges.prefix > 0 || edges.suffix > 0) && tokens.length >= edges.prefix + edges.suffix) {
		let keepStart = 0;
		let keepEnd = slot.length;

		if (edges.prefix > 0) {
			const lastPre = tokens[edges.prefix - 1];
			keepStart = lastPre.end + (slot[lastPre.end] === '+' ? 1 : 0);
		}

		if (edges.suffix > 0) {
			const firstSuf = tokens[tokens.length - edges.suffix];
			keepEnd = firstSuf.start;
		}

		const head = slot.slice(0, keepStart);
		const mid = slot.slice(keepStart, keepEnd);
		const tail = slot.slice(keepEnd);

		if (edges.prefix > 0 && edges.suffix === 0) {
			const cleanedTail = cleanVariableChunk(mid, { isLeading: false, isTrailing });
			return head + (cleanedTail === ' ' ? (isTrailing ? '' : ' ') : cleanedTail);
		}

		if (edges.prefix === 0 && edges.suffix > 0) {
			const cleanedHead = cleanVariableChunk(mid, { isLeading, isTrailing: false });
			return (cleanedHead === ' ' ? (isLeading ? '' : ' ') : cleanedHead) + tail;
		}

		return head + cleanVariableChunk(mid, { isLeading: false, isTrailing: false }) + tail;
	}

	return cleanVariableChunk(slot, { isLeading, isTrailing });
}

/** Собрать название серии из одного пака, вырезав только переменные слоты группы. */
function reconstructSeriesTitle(parsed, variableSlots, slotEdges) {
	const { words, slots } = parsed;
	let out = '';

	for (let i = 0; i < words.length; i++) {
		out += variableSlots.has(i)
			? stripVariableSlot(slots[i], i, slots.length, slotEdges.get(i))
			: slots[i];
		out += words[i].raw;
	}

	const last = words.length;
	out += variableSlots.has(last)
		? stripVariableSlot(slots[last], last, slots.length, slotEdges.get(last))
		: slots[last];

	out = out
		.replace(/[\s\p{Extended_Pictographic}\uFE0F\u200D]+$/gu, '')
		.replace(/^[\s\-–—:.,№#]+/, '')
		.replace(variableSlots.has(last) ? /[\s\-–—:.,№#_]+$/ : /[\s\-–—:.,№#]+$/, '')
		.replace(/\s+([)\]])/g, '$1')
		.replace(/([(\[])\s+/g, '$1')
		.replace(/\s+/g, ' ')
		.trim();

	// Балансируем одинокие незакрытые скобки по краям (не трогая смайлики «;)», «:)»)
	if (out.startsWith('(') && !out.includes(')')) {
		out = out.slice(1).trim();
	}

	if (out.endsWith(')') && !out.includes('(') && !/[;:]\)+$/.test(out)) {
		out = out.slice(0, -1).trim();
	}

	if (out.startsWith('[') && !out.includes(']')) {
		out = out.slice(1).trim();
	}

	if (out.endsWith(']') && !out.includes('[')) {
		out = out.slice(0, -1).trim();
	}

	return out;
}

/**
 * Выбрать самое аккуратное название серии по всем названиям её паков.
 *
 * Сначала сравниваем все паки группы по слотам между словами и находим те позиции,
 * где числа меняются (это номера выпусков, даты, версии — в начале, середине или конце).
 * Вырезаем только меняющиеся числа, сохраняя постоянные числа в самом названии серии
 * («29 минут 15 секунд», «Pomeha21», «Mafia 2»). Затем выбираем самый частый вариант
 * (при ничьей — не ALL-CAPS, с заглавной буквы, короче).
 */
export function seriesTitle(names) {
	const list = (names ?? []).filter(Boolean);

	if (list.length === 0) {
		return '';
	}

	if (list.length === 1) {
		return cleanSeriesTitle(list[0]);
	}

	const parsed = list.map(splitSeriesSlots);
	const slotCount = parsed[0].slots.length;
	const variableSlots = new Set();
	const slotEdges = new Map();

	for (let i = 0; i < slotCount; i++) {
		const sigs = new Set();
		const values = [];
		let hasDigits = false;

		for (const item of parsed) {
			if (item.slots.length !== slotCount) {
				continue;
			}

			const val = item.slots[i];
			values.push(val);
			const sig = slotNumbers(val);

			if (sig) {
				hasDigits = true;
			}

			sigs.add(sig);
		}

		if (hasDigits && sigs.size >= 2) {
			variableSlots.add(i);
			slotEdges.set(i, commonSlotEdges(values));
		}
	}

	const counts = new Map();

	for (const item of parsed) {
		if (item.slots.length !== slotCount) {
			continue;
		}

		const title = reconstructSeriesTitle(item, variableSlots, slotEdges);

		if (!title) {
			continue;
		}

		counts.set(title, (counts.get(title) ?? 0) + 1);
	}

	const isAllCaps = s => {
		const letters = s.match(/\p{L}/gu) ?? [];
		return letters.length >= 3 && s === s.toUpperCase();
	};
	const startsUpper = s => /^\p{Lu}/u.test(s.replace(/^["«([]+/, ''));

	let best = '';
	let bestCount = -1;

	for (const [title, count] of counts) {
		if (count > bestCount) {
			best = title;
			bestCount = count;
			continue;
		}

		if (count === bestCount) {
			const curCaps = isAllCaps(title);
			const bestCaps = isAllCaps(best);

			if (curCaps !== bestCaps) {
				if (!curCaps) {
					best = title;
				}

				continue;
			}

			const curUp = startsUpper(title);
			const bestUp = startsUpper(best);

			if (curUp !== bestUp) {
				if (curUp) {
					best = title;
				}

				continue;
			}

			if (title.length < best.length) {
				best = title;
			}
		}
	}

	return best || cleanSeriesTitle(list[0]);
}

/**
 * Поставить соседние части серии вперёд: следующую первой, предыдущую второй.
 *
 * Следующая — первой, потому что за ней и идут: дочитавший четвёртую ищет
 * пятую. Предыдущая — второй: пришедший из поиска сразу на пятую часто
 * хочет начать с начала.
 *
 * @param {Array<{pack: {name: string}}>} ranked паки автора, уже выстроенные
 * @param {string} name название самого пака
 */
export function seriesFirst(ranked, name) {
	const number = seriesNumber(name);

	if (number === null || seriesKey(name) === null) {
		return ranked;
	}

	const part = wanted => ranked.findIndex(({ pack }) => sameSeries(name, pack.name)
		&& seriesNumber(pack.name) === wanted);

	const next = part(number + 1);
	const previous = part(number - 1);
	const ahead = [next, previous].filter(index => index >= 0).map(index => ranked[index]);

	return [...ahead, ...ranked.filter(item => !ahead.includes(item))];
}

/**
 * Выстроить паки внутри вкладки «Из той же серии» относительно открытого пака.
 *
 * Если у открытого пака есть номер N:
 *   1. сначала продолжение — выпуски > N по возрастанию (N+1, N+2, …);
 *   2. следом более ранние — выпуски < N по убыванию (N−1, N−2, …);
 *   3. в конце — тёзки того же номера (ремастеры) и выпуски без номера по играм.
 *
 * Если у открытого пака номера нет («Свояк» при «Свояк 2», «Свояк 3»):
 *   пронумерованные по возрастанию, затем без номера по играм.
 *
 * @param {Array<{pack: {id: number, name: string, games?: number}}>} items
 * @param {string} sourceName
 */
export function orderSeries(items, sourceName) {
	const current = seriesNumber(sourceName);

	const annotated = items.map(item => ({
		item,
		num: seriesNumber(item.pack.name),
		games: item.pack.games ?? 0,
		id: item.pack.id ?? 0,
	}));

	const rankOf = entry => {
		if (current === null) {
			return entry.num !== null ? 0 : 1;
		}

		if (entry.num !== null && entry.num > current) {
			return 0;
		}

		if (entry.num !== null && entry.num < current) {
			return 1;
		}

		return 2;
	};

	annotated.sort((one, two) => {
		const groupDiff = rankOf(one) - rankOf(two);

		if (groupDiff !== 0) {
			return groupDiff;
		}

		const group = rankOf(one);

		if (group === 0) {
			return one.num - two.num || two.games - one.games || two.id - one.id;
		}

		if (group === 1 && current !== null) {
			return two.num - one.num || two.games - one.games || two.id - one.id;
		}

		return two.games - one.games || two.id - one.id;
	});

	return annotated.map(entry => entry.item);
}

/**
 * Собрать все настоящие серии одного автора из списка его паков:
 * [{ name, key, packs, games }], от самых крупных серий к мелким.
 *
 * Используется профилем автора (cf/src/library/author.js и src/server/pages.js).
 *
 * @param {Array<{id: number, name?: string, file_name?: string, started_games?: number, stats_twins?: number}>} rows
 */
export function groupAuthorSeries(rows) {
	const groups = new Map();

	for (const row of rows ?? []) {
		const rawName = row.name || row.file_name || '';
		const sKey = seriesKey(rawName);

		if (!sKey) {
			continue;
		}

		let group = groups.get(sKey);

		if (!group) {
			group = { key: sKey, names: [], ids: new Set(), games: 0 };
			groups.set(sKey, group);
		}

		if (group.ids.has(row.id)) {
			continue;
		}

		group.ids.add(row.id);
		group.names.push(rawName);

		const twins = Math.max(1, Number(row.stats_twins) || 1);
		const games = Number(row.started_games) || 0;

		if (games > 0) {
			group.games += games / twins;
		}
	}

	const list = [];

	for (const group of groups.values()) {
		if (!isRealSeries(group.names)) {
			continue;
		}

		const title = seriesTitle(group.names);

		if (!title) {
			continue;
		}

		list.push({
			name: title,
			key: group.key,
			packs: group.ids.size,
			games: Math.round(group.games),
		});
	}

	return list.sort((a, b) => b.packs - a.packs || b.games - a.games || a.name.localeCompare(b.name, 'ru'));
}

/**
 * Построить справочник серий по всем пакам библиотеки:
 * `${ownerKey}\0${sKey}` → { name, count, author, authorSlug }.
 *
 * `ownerKey` — кусок адреса страницы автора (slug), если он есть, иначе canon_key:
 * у всех написаний одного автора в author-packs.txt один и тот же slug, поэтому
 * lookupPackSeries находит серию без лишних запросов к базе.
 *
 * @param {Array<{package_id: number, name?: string, file_name?: string, canon_key: string, slug?: string, canon_name?: string}>} rows
 */
export function buildSeriesIndex(rows) {
	const groups = new Map();

	for (const row of rows ?? []) {
		const rawName = row.name || row.file_name || '';
		const sKey = seriesKey(rawName);
		const owner = row.slug || row.canon_key;

		if (!sKey || !owner) {
			continue;
		}

		const gKey = `${owner}\0${sKey}`;
		let group = groups.get(gKey);

		if (!group) {
			group = {
				owner,
				sKey,
				slug: row.slug || '',
				author: row.canon_name || '',
				names: [],
				ids: new Set(),
			};
			groups.set(gKey, group);
		}

		if (!group.ids.has(row.package_id)) {
			group.ids.add(row.package_id);
			group.names.push(rawName);
		}
	}

	const index = new Map();

	for (const [gKey, group] of groups) {
		if (!isRealSeries(group.names)) {
			continue;
		}

		const title = seriesTitle(group.names);

		if (!title) {
			continue;
		}

		index.set(gKey, {
			name: title,
			count: group.ids.size,
			author: group.author,
			authorSlug: group.slug,
		});
	}

	return index;
}

/**
 * Найти серию конкретного пака по его названию и списку сведённых авторов.
 *
 * Если у пака несколько соавторов и серия найдена у нескольких, выбирается
 * самая крупная (при равенстве — у первого автора).
 *
 * @param {string} packName название пака
 * @param {Array<{key: string, name: string, keys?: string[]}>} people результат mergeWrittenAuthors
 * @param {Map<string, {c: number, slug: string, name: string}>} counts счёт паков по авторам
 * @param {Map<string, {name: string, count: number, author: string, authorSlug: string}>|null} seriesMap
 */
export function lookupPackSeries(packName, people, counts, seriesMap) {
	if (!seriesMap || seriesMap.size === 0 || !Array.isArray(people) || people.length === 0) {
		return null;
	}

	const sKey = seriesKey(packName);

	if (!sKey) {
		return null;
	}

	let best = null;

	for (const person of people) {
		const canonKey = person.canonKey || person.canon_key || person.key;
		const info = (canonKey && counts?.get(canonKey)) || (person.key && counts?.get(person.key)) || null;
		const found = (info?.slug && seriesMap.get(`${info.slug}\0${sKey}`))
			|| (canonKey && seriesMap.get(`${canonKey}\0${sKey}`))
			|| (person.key && person.key !== canonKey && seriesMap.get(`${person.key}\0${sKey}`))
			|| null;

		if (found && (!best || found.count > best.count)) {
			best = {
				name: found.name,
				count: found.count,
				author: info?.name || found.author || person.name || person.canon_name || '',
				authorSlug: info?.slug || found.authorSlug || '',
			};
		}
	}

	return best;
}
