// Разведение тёзок и вторичных адресов авторов: чистые функции без Node-зависимостей.
//
// Файл общий для индексатора, домашнего сервера, сборки статики и Cloudflare Worker
// (достижим по импортам от cf/src/index.js — никаких node:* здесь быть не может,
// см. AGENTS.md).

/**
 * Есть ли в canon_key суффикс разделённого тёзки (`#vk:…`, `#steam:…`)
 * или «чистой» заглушки (`vk:…`, `steam:…`).
 */
export function isSplitCanonKey(canonKey) {
	const key = String(canonKey ?? '');

	return key.includes('#vk:') || key.includes('#steam:')
		|| key.startsWith('vk:') || key.startsWith('steam:');
}

/** Привести ключ/имя к сопоставимому виду: нижний регистр, ё → е, один пробел. */
export function normalizeDisambigKey(value) {
	return String(value ?? '').trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');
}

/**
 * Системные заглушки Windows / SIQuester и безликие подписи.
 *
 * Никогда не должны склеиваться между разными людьми в «общего автора»
 * и не должны попадать в топ `/authors` как самостоятельный автор.
 * Если у того же аккаунта ВК есть свой уникальный профиль — такие паки
 * прикрепляются к нему; иначе получают собственный служебный canon_key
 * (`vk:<id>` / `steam:<id>`).
 */
export const PLACEHOLDER_AUTHORS = new Set([
	'user', 'admin', 'админ', 'администратор', 'пользователь',
	'asus', 'lenovo', 'pc', 'home', 'hp', 'acer', 'msi', 'windows', 'owner', 'desktop', 'ноутбук',
	'я', 'ya', 'да да я', '123', '1', 'пусто', '.', '...', 'a', 'v', 'к',
	'инкогнито', 'тот самый', 'господин ведущий', 'владимир хиль',
	'без имени', 'автор', 'unknown', 'anonymous', 'anon', 'неизвестен', 'хз', 'никто', 'test',
]);

/**
 * Распространённые голые личные имена (RU + EN, ё → е).
 *
 * При совпадении на ≥2 аккаунтах почти всегда обозначают разных людей
 * (в отличие от редких игровых ников), а если у того же ВК-аккаунта есть
 * собственный крупный уникальный ник, одиночный пак под личным именем
 * может быть поглощён им.
 */
export const COMMON_FIRST_NAMES = new Set([
	'ник', 'александр', 'андрей', 'алексей', 'антон', 'артем', 'борис', 'вадим',
	'валентин', 'валерий', 'василий', 'виктор', 'виталий', 'влад', 'владимир', 'владислав',
	'георгий', 'глеб', 'григорий', 'данил', 'данила', 'даниил', 'денис', 'дмитрий',
	'евгений', 'егор', 'иван', 'игорь', 'илья', 'кирилл', 'константин', 'лев', 'леонид',
	'максим', 'марк', 'матвей', 'михаил', 'никита', 'николай', 'олег', 'павел',
	'петр', 'роман', 'руслан', 'семен', 'сергей', 'станислав', 'степан', 'тимур',
	'федор', 'филипп', 'юрий', 'ярослав',
	'саша', 'саня', 'дима', 'женя', 'ваня', 'костя', 'коля', 'миша', 'петя', 'вася',
	'вова', 'толя', 'жора', 'гена', 'слава', 'леша', 'сережа', 'рома', 'тема', 'гоша', 'стас', 'даня',
	'анна', 'анастасия', 'алена', 'алина', 'валерия', 'виктория', 'дарья', 'диана',
	'екатерина', 'елена', 'елизавета', 'ирина', 'кристина', 'ксения', 'марина', 'мария',
	'наталья', 'ольга', 'полина', 'светлана', 'софия', 'софья', 'татьяна', 'юлия', 'яна',
	'аня', 'настя', 'даша', 'катя', 'лена', 'лиза', 'маша', 'наташа', 'оля', 'света',
	'таня', 'юля', 'лера', 'вика', 'соня', 'ксюша',
	'alex', 'alexander', 'alexey', 'andrey', 'andrew', 'anton', 'artem', 'danil', 'daniil',
	'denis', 'dima', 'dmitry', 'dmitriy', 'egor', 'evgeny', 'ilya', 'ivan', 'kirill',
	'maksim', 'max', 'maxim', 'mikhail', 'mike', 'nick', 'nik', 'nikita', 'nikolay',
	'oleg', 'pavel', 'paul', 'roman', 'sergey', 'sergei', 'vadim', 'viktor', 'victor',
	'vlad', 'vladimir', 'vladislav', 'yuri', 'anna', 'kate', 'maria', 'olga', 'elena',
]);

/** Является ли подпись системной заглушкой Windows / SIQuester или безликой пустышкой. */
export function isPlaceholderAuthor(authorKey) {
	return PLACEHOLDER_AUTHORS.has(normalizeDisambigKey(authorKey));
}

/** Является ли подпись распространённым голым личным именем. */
export function isCommonFirstName(authorKey) {
	return COMMON_FIRST_NAMES.has(normalizeDisambigKey(authorKey));
}

/**
 * «Чистая» заглушка без собственного уникального ника: `vk:…`, `steam:…`
 * или неразобранная подпись из `PLACEHOLDER_AUTHORS`.
 * Такие записи не пускаются в общий рейтинг `/authors` (см. Фазу 2).
 */
export function isPurePlaceholderCanonKey(canonKey) {
	const key = String(canonKey ?? '').trim();

	if (!key) {
		return true;
	}

	if (key.startsWith('vk:') || key.startsWith('steam:')) {
		return true;
	}

	const base = key.replace(/#(?:vk|steam):.+$/, '');
	return isPlaceholderAuthor(base);
}

/**
 * Два независимых 32-битных FNV-1a хэша строки, сцеплённых в 16 шестнадцатеричных знаков.
 *
 * Синхронный и без зависимости от node:crypto: работает одинаково в Node,
 * в сборке статики и в Cloudflare Worker. Для вторичного URL автора берутся
 * первые 4 символа (`lord-7f3a`), а запасные 12 символов нужны только на случай
 * маловероятной коллизии в пределах одного базового слага (1 к 65 536).
 */
export function keyHashHex(value) {
	const text = String(value ?? '');
	let h1 = 0x811c9dc5;
	let h2 = 0x84222325;

	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		h1 ^= code;
		h1 = Math.imul(h1, 0x01000193) >>> 0;
		h2 ^= code ^ ((i + 1) & 0xff);
		h2 = Math.imul(h2, 0x01000193) >>> 0;
	}

	// Финальное перемешивание (Murmur3 fmix32), чтобы близкие строки вроде
	// «lord#vk:100» и «lord#vk:101» расходились по всем битам
	h1 ^= h1 >>> 16;
	h1 = Math.imul(h1, 0x85ebca6b) >>> 0;
	h1 ^= h1 >>> 13;
	h1 = Math.imul(h1, 0xc2b2ae35) >>> 0;
	h1 ^= h1 >>> 16;

	h2 ^= h2 >>> 16;
	h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
	h2 ^= h2 >>> 13;
	h2 = Math.imul(h2, 0xc2b2ae35) >>> 0;
	h2 ^= h2 >>> 16;

	return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

/** Короткий детерминированный 4-символьный хэш ключа автора (`7f3a`). */
export const shortKeyHash = (canonKey, len = 4) => keyHashHex(canonKey).slice(0, len);

/**
 * Стабильный вторичный кусок адреса для второго тёзки или коллизии транслита:
 * `batya` + `canonKey` → `batya-7f3a`.
 *
 * Если `taken` передан и базовый 4-символьный вариант уже занят, перебирает
 * следующие окна того же хэша и удлинённые срезы — без порядковых номеров,
 * которые могли бы «перескочить» на другого человека при изменении числа паков.
 *
 * @param {string} baseSlug базовый кусок адреса (`authorSlug(name)`)
 * @param {string} canonKey стабильный ключ человека (`canon_key`)
 * @param {Set<string>|null} taken уже занятые куски адресов
 */
export function secondaryAuthorSlug(baseSlug, canonKey, taken = null) {
	const base = String(baseSlug ?? '').trim();

	if (!base) {
		return '';
	}

	const hex = keyHashHex(canonKey);
	const candidates = [
		`${base}-${hex.slice(0, 4)}`,
		`${base}-${hex.slice(4, 8)}`,
		`${base}-${hex.slice(8, 12)}`,
		`${base}-${hex.slice(12, 16)}`,
		`${base}-${hex.slice(0, 6)}`,
		`${base}-${hex.slice(0, 8)}`,
	];

	if (!taken) {
		return candidates[0];
	}

	for (const candidate of candidates) {
		if (!taken.has(candidate)) {
			return candidate;
		}
	}

	for (let step = 1; ; step++) {
		const candidate = `${base}-${keyHashHex(`${canonKey}#${step}`).slice(0, 6)}`;

		if (!taken.has(candidate)) {
			return candidate;
		}
	}
}
