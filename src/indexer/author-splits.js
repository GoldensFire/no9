// Контуры 0, 1 и 2 разделения авторов с совпадающими подписями (Фаза 2):
//   - Контур 0: детектор ВК-аккаунтов-агрегаторов / «друзей-выкладчиков» (multiUploader);
//   - Контур 1: 5 сигналов «это один автор / перезалив / фикс / команда» (S1–S5),
//     чтобы не дробить единых авторов вроде Chillstream, Totti, Kael, Бурмалда;
//   - Контур 2: разделение системных заглушек (с поглощением в уникальный ник
//     того же аккаунта), голых личных имён и настоящих игровых тёзок (Lord, Батя…).
//
// Работает только дома внутри индексатора (вызывается из src/indexer/authors.js).

import { seriesKey } from '../series.js';
import { decodePrints } from '../plagiarism.js';
import {
	isCommonFirstName,
	isPlaceholderAuthor,
	normalizeDisambigKey,
	shortKeyHash,
} from '../author-disambig.js';
import { say } from './progress.js';

/** Фразы, характерные для «друга-выкладчика», публикующего чужие паки со своего ВК. */
const FRIEND_UPLOAD_RE = /(?:пак(?:и|ет|еты)?\s+(?:моего\s+|своего\s+)?(?:друга|знакомого|приятеля|товарища)|выкладываю\s+(?:два\s+|несколько\s+|новые?\s+)?пак(?:и|а|ов)?\s+(?:моего\s+|своего\s+)?(?:друга|знакомого|приятеля)|от\s+(?:моего\s+|своего\s+)?(?:друга|знакомого|приятеля)|по\s+просьбе\s+(?:друга|знакомого|автора))/iu;

/** Фразы перезалива/фикса чужого пака (используются только в связке с редким ником в S5). */
const REUPLOAD_FIX_RE = /(?:попросил|ужал|исправил|перезалив|перезалил|починил|выкладываю\s+пак(?:и)?\s+от|заменил\s+трек|фикшен|фикс\b|fix\b|без\s+темы|по\s+просьбе|отредактировал|подправил|доработал)/iu;

/** Общие названия серий, совпадение которых НЕ доказывает одного автора (S2). */
const GENERIC_SERIES = new Set([
	'вопросы sigame', 'вопросы', 'солянка', 'музыкальный пак', 'общие знания',
	'мой пак', 'пак', 'музыка', 'аниме', 'игры', 'кино', 'мемы', 'фильмы',
	'сериалы', 'песни', 'музпак', 'муз пак', 'пробный пак', 'первый пак',
	'своя игра', 'кинопак', 'игропак', 'аниме пак', 'анимепак', 'музыкальный',
	'обычная солянка', 'простая солянка', 'большая солянка', 'сборная солянка',
	'новогодний пак', 'пак по музыке', 'пак по фильмам', 'пак по играм', 'пак по аниме',
	'пак солянка', 'соляночный пак', 'обычный пак', 'новый пак', 'тестовый пак',
	'вопросы для своей игры', 'пакет вопросов', 'сборник', 'ассорти', 'разное', 'все обо всем',
]);

/** Общие слова названий, исключённые при проверке ≥2 общих значимых слов (S2). */
const GENERIC_TITLE_WORDS = new Set([
	'вопросы', 'sigame', 'солянка', 'музыкальный', 'музыка', 'общие', 'знания',
	'фильмы', 'сериалы', 'аниме', 'игры', 'кино', 'мемы', 'песни', 'музпак',
	'ремастер', 'remaster', 'remastered', 'pack', 'сигейм', 'своя', 'игра',
	'версия', 'часть', 'выпуск', 'простой', 'обычный', 'большой', 'новый',
	'старый', 'первый', 'второй', 'третий', 'четвертый', 'пятый', 'final',
	'финал', 'edition', 'special', 'music', 'anime', 'games', 'movie', 'movies',
	'кинопак', 'игропак', 'анимепак', 'тестовый', 'пробный', 'сборник', 'пакет',
	'вопросов', 'своей', 'самый', 'очень', 'просто', 'немного', 'много', 'лучший',
	'лучшие', 'новогодний', 'летний', 'зимний', 'весенний', 'осенний', 'повтор',
	'игровой', 'классический', 'медиапак', 'мультижанр', 'зарубежный', 'русский',
	'русская', 'русские', 'российские', 'советские', 'разное', 'всего', 'очередной',
	'для', 'про', 'под', 'над', 'без', 'или', 'как', 'что', 'где', 'это', 'вот',
	'part', 'vol', 'season', 'сезон', 'эпизод', 'episode', 'round', 'раунд',
	'вопросами', 'картинками', 'треками', 'видео', 'аудио', 'текстовый', 'лёгкий',
	'легкий', 'сложный', 'средний', 'hard', 'easy', 'medium', 'light', 'good',
	'middle', 'большая', 'обычная', 'простая', 'сборная', 'новая', 'старая',
]);

/** Значимые слова названия длиной ≥4 букв вне стоп-листа (для S2). */
function significantTitleWords(raw) {
	const words = new Set();
	const text = String(raw ?? '').toLowerCase().replace(/ё/g, 'е');

	for (const match of text.matchAll(/\p{L}{4,}/gu)) {
		const word = match[0];

		if (!GENERIC_TITLE_WORDS.has(word)) {
			words.add(word);
		}
	}

	return words;
}

/** Осмысленный ключ серии (без шаблонных «вопросы sigame», «солянка» и т. п.). */
function meaningfulSeries(pack) {
	const key = seriesKey(pack.pack_name || pack.file_name || '');

	if (!key || GENERIC_SERIES.has(key)) {
		return null;
	}

	return key;
}

/** Похожа ли пара подписей на опечатку в 1 букву (та же мерка, что в authors.js). */
function nearDuplicateKey(one, two) {
	if (Math.min(one.length, two.length) < 6 || Math.abs(one.length - two.length) > 1 || one === two) {
		return false;
	}

	let head = 0;

	while (head < one.length && head < two.length && one[head] === two[head]) {
		head++;
	}

	let tail = 0;

	while (tail < one.length - head && tail < two.length - head
		&& one[one.length - 1 - tail] === two[two.length - 1 - tail]) {
		tail++;
	}

	const left = one.length - head - tail;
	const right = two.length - head - tail;

	if (left <= 1 && right <= 1) {
		return true;
	}

	return left === 2 && right === 2
		&& one[head] === two[head + 1] && one[head + 1] === two[head];
}

/**
 * Контур 0: найти ВК-аккаунты-агрегаторы и «друзей-выкладчиков» (multiUploader).
 *
 * Аккаунт помечается как multiUploader, если на его живых одиночных не-перезаливах
 * собралось ≥4 несвязанных не-заглушечных/не-именных подписей (не опечаток друг друга),
 * И выполнено хотя бы одно из условий:
 *   - ≥2 из этих подписей встречаются в живых одиночных паках других ВК-аккаунтов;
 *   - ≥2 пака с этого аккаунта содержат в комментарии явные маркеры «пак друга/знакомого».
 */
export function detectMultiUploaders(packRows) {
	/** account -> Set<author_key> (живые одиночные не-перезаливы, не заглушки и не имена). */
	const keysByAccount = new Map();
	/** author_key -> Set<account> (живые одиночные не-перезаливы). */
	const accountsByKey = new Map();
	/** account -> Set<package_id> с маркером выкладки пака друга/знакомого. */
	const friendPacksByAccount = new Map();

	for (const row of packRows) {
		if (!row.is_live || row.reupload || row.shared || !row.account) {
			continue;
		}

		if (FRIEND_UPLOAD_RE.test(row.comment_text ?? '')) {
			let set = friendPacksByAccount.get(row.account);

			if (!set) {
				set = new Set();
				friendPacksByAccount.set(row.account, set);
			}

			set.add(row.package_id);
		}

		if (isPlaceholderAuthor(row.key) || isCommonFirstName(row.key)) {
			continue;
		}

		let accKeys = keysByAccount.get(row.account);

		if (!accKeys) {
			accKeys = new Set();
			keysByAccount.set(row.account, accKeys);
		}

		accKeys.add(row.key);

		let keyAccs = accountsByKey.get(row.key);

		if (!keyAccs) {
			keyAccs = new Set();
			accountsByKey.set(row.key, keyAccs);
		}

		keyAccs.add(row.account);
	}

	const multiUploaders = new Set();

	for (const [account, keySet] of keysByAccount) {
		// Склеиваем очевидные опечатки внутри аккаунта, чтобы человек с тремя
		// написаниями своего ника не показался агрегатором
		const uniqueKeys = [];

		for (const key of keySet) {
			if (!uniqueKeys.some(prev => nearDuplicateKey(prev, key))) {
				uniqueKeys.push(key);
			}
		}

		if (uniqueKeys.length < 4) {
			continue;
		}

		let sharedWithOtherVk = 0;

		for (const key of uniqueKeys) {
			if ((accountsByKey.get(key)?.size ?? 0) >= 2) {
				sharedWithOtherVk++;
			}
		}

		const friendPacks = friendPacksByAccount.get(account)?.size ?? 0;

		if (sharedWithOtherVk >= 2 || friendPacks >= 2) {
			multiUploaders.add(account);
		}
	}

	return multiUploaders;
}

/**
 * Собрать карту `pack_id -> число разных ВК-аккаунтов во всей базе`,
 * чтобы отсекать шаблонные GUID из Контура 1 (сигнал S3).
 */
function buildPackIdVkCounts(packRows) {
	const byPackId = new Map();

	for (const row of packRows) {
		if (row.reupload) {
			continue;
		}

		const pid = (row.pack_id ?? '').trim();

		if (!pid || !row.account) {
			continue;
		}

		let set = byPackId.get(pid);

		if (!set) {
			set = new Set();
			byPackId.set(pid, set);
		}

		set.add(row.account);
	}

	const counts = new Map();

	for (const [pid, set] of byPackId) {
		counts.set(pid, set.size);
	}

	return counts;
}

/** Прочитать отпечатки вопросов для набора паков (лениво, только для кандидатов Контура 1). */
function loadPrintsMap(database, packageIds) {
	const map = new Map();
	const ids = [...new Set(packageIds)];

	if (ids.length === 0) {
		return map;
	}

	const CHUNK = 400;

	for (let at = 0; at < ids.length; at += CHUNK) {
		const slice = ids.slice(at, at + CHUNK);
		const marks = slice.map(() => '?').join(', ');
		const rows = database.prepare(
			`SELECT package_id, prints, COALESCE(version, 1) AS version FROM pack_prints WHERE package_id IN (${marks})`
		).all(...slice);

		for (const row of rows) {
			if (!row.prints) {
				continue;
			}

			try {
				const { byPrint } = decodePrints(row.prints, row.version ?? 1);

				if (byPrint.size > 0) {
					map.set(row.package_id, new Set(byPrint.keys()));
				}
			} catch {
				// Битые отпечатки игнорируем
			}
		}
	}

	return map;
}

/** Есть ли между двумя наборами паков пересечение вопросов ≥ 15% (при ≥ 5 отпечатках). */
function hasPrintsOverlap(packsA, packsB, printsMap) {
	for (const a of packsA) {
		const setA = printsMap.get(a.package_id);

		if (!setA || setA.size < 5) {
			continue;
		}

		for (const b of packsB) {
			if (a.package_id === b.package_id) {
				continue;
			}

			const setB = printsMap.get(b.package_id);

			if (!setB || setB.size < 5) {
				continue;
			}

			const [small, big] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
			const threshold = Math.max(3, Math.ceil(small.size * 0.15));
			let hits = 0;

			for (const fp of small) {
				if (big.has(fp)) {
					hits++;

					if (hits >= threshold) {
						return true;
					}
				}
			}
		}
	}

	return false;
}

/** Первые 3 слова названия (нормализованные) для проверки общей шапки серии («аниме от дебика»). */
function titlePrefix3(raw) {
	const words = [...String(raw ?? '').toLowerCase().replace(/ё/g, 'е').matchAll(/\p{L}{2,}/gu)].map(m => m[0]);

	if (words.length < 3) {
		return null;
	}

	const prefix = words.slice(0, 3).join(' ');
	return GENERIC_SERIES.has(prefix) ? null : prefix;
}

/** Содержит ли название или комментарий явную подпись «от <ник>» / «by <ник>». */
function hasAuthorSignatureInTitle(packs, normKey) {
	if (normKey.length < 5) {
		return false;
	}

	const escaped = normKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const re = new RegExp(`(?:^|\\s)(?:от|by)\\s+${escaped}(?![\\p{L}\\p{N}_])`, 'iu');
	return packs.some(p => re.test(String(p.pack_name || p.file_name || '').toLowerCase().replace(/ё/g, 'е')));
}

/**
 * Проверить 5 сигналов Контура 1 между доминирующей веткой A и минорной веткой B.
 * Возвращает имя сработавшего сигнала ('S1'..'S5') или null (разные люди).
 */
function checkSameAuthorSignal({
	authorKey,
	branchA,
	branchB,
	allPacksA,
	allPacksB,
	multiUploaders,
	packIdVkCounts,
	printsMap,
	coAuthorPairs,
}) {
	// S1. Прямой ответ автору ветки A в комментарии ВК ветки B (или наоборот)
	if (branchA.vkId) {
		const replyRe = new RegExp(`\\[id${branchA.vkId}[|:]`, 'i');

		if (allPacksB.some(p => replyRe.test(p.comment_text ?? ''))) {
			return 'S1';
		}
	}

	if (branchB.vkId) {
		const replyRe = new RegExp(`\\[id${branchB.vkId}[|:]`, 'i');

		if (allPacksA.some(p => replyRe.test(p.comment_text ?? ''))) {
			return 'S1';
		}
	}

	// S3a. Общий уникальный pack_id (встречается ≤ у 2 ВК-аккаунтов во всей базе)
	const packIdsA = new Set();

	for (const p of allPacksA) {
		const pid = (p.pack_id ?? '').trim();

		if (pid && (packIdVkCounts.get(pid) ?? 99) <= 2) {
			packIdsA.add(pid);
		}
	}

	for (const p of allPacksB) {
		const pid = (p.pack_id ?? '').trim();

		if (pid && packIdsA.has(pid)) {
			return 'S3';
		}
	}

	// S3b. Пересечение отпечатков вопросов ≥ 15%
	if (hasPrintsOverlap(allPacksA, allPacksB, printsMap)) {
		return 'S3';
	}

	// S2. Общая осмысленная серия, общий 3-словный префикс названия,
	// подпись «от <ник>» / «by <ник>» в названиях обеих веток (для ников ≥5 букв)
	// или ≥ 2 общих значимых слова в названии
	const normKey = normalizeDisambigKey(authorKey);
	const seriesA = new Set();
	const prefix3A = new Set();
	const wordsA = [];

	for (const p of allPacksA) {
		const sk = meaningfulSeries(p);

		if (sk) {
			seriesA.add(sk);
		}

		const p3 = titlePrefix3(p.pack_name || p.file_name);

		if (p3) {
			prefix3A.add(p3);
		}

		const w = significantTitleWords(p.pack_name || p.file_name);

		if (w.size >= 2) {
			wordsA.push(w);
		}
	}

	for (const p of allPacksB) {
		const sk = meaningfulSeries(p);

		if (sk && seriesA.has(sk)) {
			return 'S2';
		}

		const p3 = titlePrefix3(p.pack_name || p.file_name);

		if (p3 && prefix3A.has(p3)) {
			return 'S2';
		}

		const wB = significantTitleWords(p.pack_name || p.file_name);

		if (wB.size >= 2) {
			for (const wA of wordsA) {
				let common = 0;

				for (const word of wB) {
					if (wA.has(word)) {
						common++;

						if (common >= 2) {
							return 'S2';
						}
					}
				}
			}
		}
	}

	if (hasAuthorSignatureInTitle(allPacksA, normKey) && hasAuthorSignatureInTitle(allPacksB, normKey)) {
		return 'S2';
	}

	// S4. Устойчивое соавторство: аккаунты A и B вместе фигурируют в ≥2 совместных паках
	const pairKey = branchA.account < branchB.account
		? `${branchA.account}\0${branchB.account}`
		: `${branchB.account}\0${branchA.account}`;

	if ((coAuthorPairs.get(pairKey) ?? 0) >= 2) {
		return 'S4';
	}

	// S5. Редкий/составной ник (≥8 символов или с пробелом) + агрегатор или маркер фикса/перезалива
	if (normKey.length >= 8 || normKey.includes(' ')) {
		if (multiUploaders.has(branchB.account)) {
			return 'S5';
		}

		if (allPacksB.some(p => REUPLOAD_FIX_RE.test(p.comment_text ?? ''))) {
			return 'S5';
		}
	}

	return null;
}

/**
 * Выбрать лучшее написание для набора строк одного канона:
 * сначала по числу живых паков, затем всех; при равенстве — короче и раньше по алфавиту.
 */
function pickSpelling(rows, fallback = '') {
	const live = new Map();
	const all = new Map();

	for (const row of rows) {
		all.set(row.name, (all.get(row.name) ?? 0) + 1);

		if (row.is_live) {
			live.set(row.name, (live.get(row.name) ?? 0) + 1);
		}
	}

	const pool = live.size > 0 ? live : all;

	if (pool.size === 0) {
		return fallback;
	}

	return [...pool.entries()]
		.sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || a[0].localeCompare(b[0]))[0][0];
}

/** Сравнить две ветки для выбора главного тёзки: больше живых паков, больше игр, раньше первый пак, меньше ID. */
function compareBranches(a, b) {
	return (b.livePacks - a.livePacks)
		|| (b.liveGames - a.liveGames)
		|| ((a.firstTs || Infinity) - (b.firstTs || Infinity))
		|| String(a.id).localeCompare(String(b.id));
}

const isValidSteam64 = value => /^7656\d{13}$/.test(String(value ?? '').trim());

/**
 * Применить Контуры 1 и 2 к базе внутри открытой транзакции `mergeAuthors()`.
 *
 * Что делает:
 *   1) Системные заглушки (`User`, `Я`, `Admin`, `Asus`, `PC`, `123`…):
 *      безусловно делит по ВК / Steam; если у того же не-агрегаторского аккаунта
 *      есть ровно 1 собственный уникальный профиль — поглощает в него; иначе
 *      отводит в `vk:<id>` / `steam:<id>`.
 *   2) Многоаккаунтные не-заглушки (личные имена и игровые тёзки):
 *      - для голых личных имён поглощает ветки с крупным уникальным профилем
 *        на том же ВК (`uniquePacks >= 2 && uniquePacks >= 3 * firstNamePacks`);
 *      - для не-имён прогоняет Контур 1 (S1–S5): склеенные ветки остаются в одном
 *        `canon_key`, а основному автору возвращается `canon_account` (перезаливщикам — NULL);
 *      - оставшиеся разные ветки делит на главный `canon_key = author_key` и
 *        вторичные `author_key#vk:<vk_id>` / `author_key#steam:<steam_id>`.
 *   3) Совместные паки (`shared`) разделённых подписей приписывает нужной ветке.
 */
export function resolveAuthorSplits({
	database,
	packRows,
	multiUploaders,
	uniqueProfileByVk,
	uniqueProfileBySteam,
	accountNumber,
}) {
	/** author_key -> все строки pack_authors для этой подписи. */
	const rowsByKey = new Map();
	/** package_id -> все строки pack_authors для этого пака (нужно для S4 и shared-развязки). */
	const rowsByPack = new Map();

	for (const row of packRows) {
		let kList = rowsByKey.get(row.key);

		if (!kList) {
			kList = [];
			rowsByKey.set(row.key, kList);
		}

		kList.push(row);

		let pList = rowsByPack.get(row.package_id);

		if (!pList) {
			pList = [];
			rowsByPack.set(row.package_id, pList);
		}

		pList.push(row);
	}

	// Посчитать пары ВК-аккаунтов, которые регулярно соавторствуют (для S4):
	// если аккаунт X выкладывает совместный пак, где один из соавторов принадлежит
	// уникальному профилю аккаунта Y — считаем совместную работу (X, Y)
	const ownerVkByKey = new Map();

	for (const [vkUrl, prof] of uniqueProfileByVk) {
		for (const k of prof.keys) {
			ownerVkByKey.set(k, vkUrl);
		}
	}

	const coAuthorPairs = new Map();

	for (const list of rowsByPack.values()) {
		if (list.length < 2) {
			continue;
		}

		const poster = list[0].account;

		if (!poster || list[0].reupload) {
			continue;
		}

		const partners = new Set();

		for (const row of list) {
			const ownerVk = ownerVkByKey.get(row.key);

			if (ownerVk && ownerVk !== poster) {
				partners.add(ownerVk);
			}
		}

		for (const partner of partners) {
			const pairKey = poster < partner ? `${poster}\0${partner}` : `${partner}\0${poster}`;
			coAuthorPairs.set(pairKey, (coAuthorPairs.get(pairKey) ?? 0) + 1);
		}
	}

	const packIdVkCounts = buildPackIdVkCounts(packRows);

	// Предварительно собрать все package_id кандидатов Контура 1, чтобы загрузить
	// pack_prints одним батчем, а не на каждый ключ отдельно
	const contour1Keys = [];
	const printsNeeded = [];

	for (const [key, rows] of rowsByKey) {
		if (isPlaceholderAuthor(key) || isCommonFirstName(key)) {
			continue;
		}

		const liveVk = new Set();

		for (const row of rows) {
			if (row.is_live && !row.reupload && !row.shared && row.account) {
				liveVk.add(row.account);
			}
		}

		if (liveVk.size >= 2) {
			contour1Keys.push(key);

			for (const row of rows) {
				if (!row.reupload && row.account && liveVk.has(row.account)) {
					printsNeeded.push(row.package_id);
				}
			}
		}
	}

	const printsMap = loadPrintsMap(database, printsNeeded);

	const updateRow = database.prepare(`
		UPDATE pack_authors
		SET canon_key = ?, canon_name = ?, canon_account = ?, canon_steam = ?
		WHERE package_id = ? AND author_key = ?
	`);

	const stats = {
		placeholdersAbsorbed: 0,
		placeholdersIsolated: 0,
		firstNamesAbsorbed: 0,
		contour1Protected: 0,
		vkKeysSplit: 0,
		vkBranchesCreated: 0,
		steamKeysSplit: 0,
		report: [],
	};

	for (const [key, rows] of rowsByKey) {
		const isPlaceholder = isPlaceholderAuthor(key);
		const isFirstName = !isPlaceholder && isCommonFirstName(key);

		// Группируем живые одиночные не-перезаливы по ВК и по Steam-only
		const vkBranches = new Map();
		const steamBranches = new Map();
		const allRowsByVk = new Map();

		for (const row of rows) {
			if (row.reupload) {
				continue;
			}

			if (row.account) {
				let accRows = allRowsByVk.get(row.account);

				if (!accRows) {
					accRows = [];
					allRowsByVk.set(row.account, accRows);
				}

				accRows.push(row);
			}

			if (!row.is_live || row.shared) {
				continue;
			}

			if (row.account) {
				let branch = vkBranches.get(row.account);

				if (!branch) {
					branch = {
						account: row.account,
						vkId: accountNumber(row.account),
						id: accountNumber(row.account) || row.account,
						rows: [],
						livePacks: 0,
						liveGames: 0,
						firstTs: Infinity,
					};
					vkBranches.set(row.account, branch);
				}

				branch.rows.push(row);
				branch.livePacks++;
				branch.liveGames += row.games ?? 0;

				if (row.vk_ts && row.vk_ts < branch.firstTs) {
					branch.firstTs = row.vk_ts;
				}
			} else if (row.is_steam && row.steam_creator) {
				let branch = steamBranches.get(row.steam_creator);

				if (!branch) {
					branch = {
						steamCreator: row.steam_creator,
						id: row.steam_creator,
						rows: [],
						livePacks: 0,
						liveGames: 0,
						firstTs: Infinity,
					};
					steamBranches.set(row.steam_creator, branch);
				}

				branch.rows.push(row);
				branch.livePacks++;
				branch.liveGames += row.games ?? 0;

				if (row.vk_ts && row.vk_ts < branch.firstTs) {
					branch.firstTs = row.vk_ts;
				}
			}
		}

		// ————— Ветка 2.1: Системные заглушки (User, Я, Admin, Asus, PC, 123…) —————
		if (isPlaceholder) {
			const vkTarget = new Map();
			const steamTarget = new Map();

			for (const [vkUrl, branch] of vkBranches) {
				const vkId = branch.vkId;
				const unique = !multiUploaders.has(vkUrl) ? uniqueProfileByVk.get(vkUrl) : null;

				if (unique) {
					vkTarget.set(vkUrl, {
						canonKey: unique.canonKey,
						canonName: unique.canonName,
						canonAccount: vkId,
						canonSteam: null,
					});
					stats.placeholdersAbsorbed++;
				} else {
					const suffix = vkId || shortKeyHash(vkUrl, 8);
					vkTarget.set(vkUrl, {
						canonKey: `vk:${suffix}`,
						canonName: pickSpelling(branch.rows, key),
						canonAccount: multiUploaders.has(vkUrl) ? null : vkId,
						canonSteam: null,
					});
					stats.placeholdersIsolated++;
				}
			}

			for (const [creator, branch] of steamBranches) {
				const unique = uniqueProfileBySteam.get(creator);

				if (unique) {
					steamTarget.set(creator, {
						canonKey: unique.canonKey,
						canonName: unique.canonName,
						canonAccount: null,
						canonSteam: isValidSteam64(creator) ? creator : null,
					});
					stats.placeholdersAbsorbed++;
				} else {
					steamTarget.set(creator, {
						canonKey: `steam:${creator}`,
						canonName: pickSpelling(branch.rows, key),
						canonAccount: null,
						canonSteam: isValidSteam64(creator) ? creator : null,
					});
					stats.placeholdersIsolated++;
				}
			}

			const fallbackName = pickSpelling(rows, key);

			for (const row of rows) {
				let dest = null;

				if (row.account && vkTarget.has(row.account)) {
					dest = vkTarget.get(row.account);
				} else if (row.account) {
					const vkId = accountNumber(row.account);
					const unique = !multiUploaders.has(row.account) ? uniqueProfileByVk.get(row.account) : null;

					if (unique) {
						dest = { canonKey: unique.canonKey, canonName: unique.canonName, canonAccount: row.shared || row.reupload ? null : vkId, canonSteam: null };
					} else {
						const suffix = vkId || shortKeyHash(row.account, 8);
						dest = { canonKey: `vk:${suffix}`, canonName: row.name || fallbackName, canonAccount: null, canonSteam: null };
					}
				} else if (row.is_steam && row.steam_creator && steamTarget.has(row.steam_creator)) {
					dest = steamTarget.get(row.steam_creator);
				} else if (row.is_steam && row.steam_creator) {
					dest = {
						canonKey: `steam:${row.steam_creator}`,
						canonName: row.name || fallbackName,
						canonAccount: null,
						canonSteam: row.shared || row.reupload || !isValidSteam64(row.steam_creator) ? null : row.steam_creator,
					};
				} else {
					dest = { canonKey: key, canonName: fallbackName, canonAccount: null, canonSteam: null };
				}

				updateRow.run(
					dest.canonKey,
					dest.canonName,
					row.shared || row.reupload ? null : dest.canonAccount,
					row.shared || row.reupload ? null : dest.canonSteam,
					row.package_id,
					key,
				);
			}

			continue;
		}

		// ————— Ветка 2.2 / 2.3: Личные имена и игровые тёзки с ≥2 живыми ВК —————
		if (vkBranches.size >= 2) {
			const sortedVk = [...vkBranches.values()].sort(compareBranches);
			const absorbedByUnique = new Map();
			const remainingVk = [];

			// Для голых личных имён (Александр, Андрей, Евгений…): если у того же
			// не-агрегаторского ВК есть крупный уникальный профиль (≥2 паков и в ≥3 раза
			// больше паков под личным именем) — прикрепляем эту ветку к нему
			if (isFirstName) {
				for (const branch of sortedVk) {
					const unique = !multiUploaders.has(branch.account) ? uniqueProfileByVk.get(branch.account) : null;

					if (unique && unique.packs >= 2 && unique.packs >= 3 * branch.livePacks) {
						absorbedByUnique.set(branch.account, {
							canonKey: unique.canonKey,
							canonName: unique.canonName,
							canonAccount: branch.vkId,
							canonSteam: null,
						});
						stats.firstNamesAbsorbed++;
					} else {
						remainingVk.push(branch);
					}
				}
			} else {
				remainingVk.push(...sortedVk);
			}

			// Если после поглощения осталась 0 или 1 ВК-ветка — конфликта больше нет
			if (remainingVk.length <= 1) {
				const sole = remainingVk[0] ?? null;
				const soleCanon = sole
					? {
						canonKey: key,
						canonName: pickSpelling(sole.rows, key),
						canonAccount: multiUploaders.has(sole.account) ? null : sole.vkId,
						canonSteam: null,
					}
					: null;

				for (const row of rows) {
					const absorbed = row.account ? absorbedByUnique.get(row.account) : null;

					if (absorbed) {
						updateRow.run(absorbed.canonKey, absorbed.canonName, row.shared || row.reupload ? null : absorbed.canonAccount, null, row.package_id, key);
					} else if (soleCanon) {
						updateRow.run(soleCanon.canonKey, soleCanon.canonName, row.shared || row.reupload ? null : soleCanon.canonAccount, null, row.package_id, key);
					}
				}

				continue;
			}

			// Контур 1 (только для не-имён): проверяем 5 сигналов против доминирующей ветки A
			const dominant = remainingVk[0];
			const dominantAllRows = allRowsByVk.get(dominant.account) ?? dominant.rows;
			const keptWithDominant = new Map(); // account -> signal ('S1'..'S5')
			const splitBranches = [];

			if (!isFirstName) {
				for (let i = 1; i < remainingVk.length; i++) {
					const minor = remainingVk[i];
					const minorAllRows = allRowsByVk.get(minor.account) ?? minor.rows;
					const signal = checkSameAuthorSignal({
						authorKey: key,
						branchA: dominant,
						branchB: minor,
						allPacksA: dominantAllRows,
						allPacksB: minorAllRows,
						multiUploaders,
						packIdVkCounts,
						printsMap,
						coAuthorPairs,
					});

					if (signal) {
						keptWithDominant.set(minor.account, signal);
					} else {
						splitBranches.push(minor);
					}
				}
			} else {
				splitBranches.push(...remainingVk.slice(1));
			}

			const dominantGroupRows = [
				...dominant.rows,
				...[...keptWithDominant.keys()].flatMap(acc => vkBranches.get(acc)?.rows ?? []),
			];
			const dominantName = pickSpelling(dominantGroupRows, key);
			const dominantAccount = multiUploaders.has(dominant.account) ? null : dominant.vkId;

			// Все минорные ветки распознаны Контуром 1 как один автор → не делим,
			// а основному автору возвращаем canon_account (перезаливщикам — NULL)
			if (splitBranches.length === 0 && absorbedByUnique.size === 0) {
				stats.contour1Protected++;
				stats.report.push({
					kind: 'protected',
					key,
					name: dominantName,
					dominant: { vkId: dominant.vkId, packs: dominant.livePacks, games: dominant.liveGames },
					merged: [...keptWithDominant.entries()].map(([acc, sig]) => ({
						vkId: vkBranches.get(acc)?.vkId,
						packs: vkBranches.get(acc)?.livePacks,
						signal: sig,
					})),
				});

				for (const row of rows) {
					const isOwnAccount = row.account === dominant.account;
					const isTeam = row.account && keptWithDominant.get(row.account) === 'S4';
					const accNum = (isOwnAccount && !row.shared && !row.reupload && !isTeam) ? dominantAccount : null;
					updateRow.run(key, dominantName, accNum, null, row.package_id, key);
				}

				continue;
			}

			// Разделяем: главный остаётся на canon_key = author_key,
			// остальные ветки получают author_key#vk:<vk_id>
			stats.vkKeysSplit++;
			const targetByVk = new Map();
			targetByVk.set(dominant.account, {
				canonKey: key,
				canonName: dominantName,
				canonAccount: dominantAccount,
				canonSteam: null,
			});

			for (const [acc] of keptWithDominant) {
				targetByVk.set(acc, {
					canonKey: key,
					canonName: dominantName,
					canonAccount: null, // перезаливщик не получает права владельца
					canonSteam: null,
				});
			}

			for (const [acc, absorbed] of absorbedByUnique) {
				targetByVk.set(acc, absorbed);
			}

			const splitSummary = [];

			for (const branch of splitBranches) {
				const suffix = branch.vkId || shortKeyHash(branch.account, 6);
				const splitCanon = `${key}#vk:${suffix}`;
				const splitName = pickSpelling(branch.rows, dominantName);
				targetByVk.set(branch.account, {
					canonKey: splitCanon,
					canonName: splitName,
					canonAccount: multiUploaders.has(branch.account) ? null : branch.vkId,
					canonSteam: null,
				});
				stats.vkBranchesCreated++;
				splitSummary.push({
					canonKey: splitCanon,
					vkId: branch.vkId,
					packs: branch.livePacks,
					games: branch.liveGames,
				});
			}

			// Steam-only ветки у уже разделённой ВК-подписи — тоже на свои #steam:<id>
			const targetBySteam = new Map();

			for (const [creator, branch] of steamBranches) {
				const splitCanon = `${key}#steam:${creator}`;
				targetBySteam.set(creator, {
					canonKey: splitCanon,
					canonName: pickSpelling(branch.rows, dominantName),
					canonAccount: null,
					canonSteam: isValidSteam64(creator) ? creator : null,
				});
			}

			stats.report.push({
				kind: 'split',
				key,
				name: dominantName,
				dominant: { canonKey: key, vkId: dominant.vkId, packs: dominant.livePacks, games: dominant.liveGames },
				branches: splitSummary,
				steamBranches: targetBySteam.size,
			});

			// Карта «соавтор -> ветка» для приписки совместных паков, выложенных не самой веткой
			const branchByCoauthorKey = new Map();

			for (const row of rows) {
				if (!row.shared || row.reupload || !row.account || !targetByVk.has(row.account)) {
					continue;
				}

				const dest = targetByVk.get(row.account);

				for (const peer of rowsByPack.get(row.package_id) ?? []) {
					if (peer.key !== key && !branchByCoauthorKey.has(peer.key)) {
						branchByCoauthorKey.set(peer.key, dest);
					}
				}
			}

			for (const row of rows) {
				let dest = null;

				if (row.account && targetByVk.has(row.account)) {
					dest = targetByVk.get(row.account);
				} else if (row.is_steam && !row.account && row.steam_creator && targetBySteam.has(row.steam_creator)) {
					dest = targetBySteam.get(row.steam_creator);
				} else if (row.shared) {
					// Ищем соавтора, уже встречавшегося с одной из веток
					for (const peer of rowsByPack.get(row.package_id) ?? []) {
						if (peer.key !== key && branchByCoauthorKey.has(peer.key)) {
							dest = branchByCoauthorKey.get(peer.key);
							break;
						}
					}
				}

				if (!dest) {
					// Посторонний мёртвый/неизвестный аккаунт на разделённой подписи:
					// живой перезалив/общий пак уходит доминирующему без canon_account,
					// чужой мёртвый — на свой служебный #vk:
					if (!row.is_live && row.account && !row.reupload) {
						const otherNum = accountNumber(row.account);
						dest = {
							canonKey: `${key}#vk:${otherNum || 'dead'}`,
							canonName: row.name || dominantName,
							canonAccount: null,
							canonSteam: null,
						};
					} else {
						dest = {
							canonKey: key,
							canonName: dominantName,
							canonAccount: null,
							canonSteam: null,
						};
					}
				}

				updateRow.run(
					dest.canonKey,
					dest.canonName,
					row.shared || row.reupload ? null : dest.canonAccount,
					row.shared || row.reupload ? null : dest.canonSteam,
					row.package_id,
					key,
				);
			}

			continue;
		}

		// ————— Ветка 2.4: Чистый Steam-only конфликт (нет ВК, но ≥2 живых Steam creator_id) —————
		if (vkBranches.size === 0 && steamBranches.size >= 2) {
			const sortedSteam = [...steamBranches.values()].sort(compareBranches);
			const dominant = sortedSteam[0];
			const dominantName = pickSpelling(dominant.rows, key);
			const targetBySteam = new Map();

			targetBySteam.set(dominant.steamCreator, {
				canonKey: key,
				canonName: dominantName,
				canonAccount: null,
				canonSteam: isValidSteam64(dominant.steamCreator) ? dominant.steamCreator : null,
			});

			for (let i = 1; i < sortedSteam.length; i++) {
				const branch = sortedSteam[i];
				targetBySteam.set(branch.steamCreator, {
					canonKey: `${key}#steam:${branch.steamCreator}`,
					canonName: pickSpelling(branch.rows, dominantName),
					canonAccount: null,
					canonSteam: isValidSteam64(branch.steamCreator) ? branch.steamCreator : null,
				});
			}

			stats.steamKeysSplit++;

			for (const row of rows) {
				const dest = (row.steam_creator && targetBySteam.get(row.steam_creator)) || {
					canonKey: key,
					canonName: dominantName,
					canonAccount: null,
					canonSteam: null,
				};

				updateRow.run(
					dest.canonKey,
					dest.canonName,
					null,
					row.shared || row.reupload ? null : dest.canonSteam,
					row.package_id,
					key,
				);
			}

			continue;
		}

		// ————— Ветка 2.5: Голое личное имя с 1 ВК + посторонний Steam-only —————
		if (isFirstName && vkBranches.size === 1 && steamBranches.size >= 1) {
			for (const row of rows) {
				if (row.is_steam && !row.account && row.steam_creator) {
					const branch = steamBranches.get(row.steam_creator);

					if (branch) {
						updateRow.run(
							`${key}#steam:${row.steam_creator}`,
							pickSpelling(branch.rows, key),
							null,
							row.shared || row.reupload || !isValidSteam64(row.steam_creator) ? null : row.steam_creator,
							row.package_id,
							key,
						);
					}
				}
			}
		}
	}

	say('authors', `Контуры 0–2: агрегаторов ВК ${multiUploaders.size}, `
		+ `заглушек поглощено ${stats.placeholdersAbsorbed} / изолировано ${stats.placeholdersIsolated}, `
		+ `имён поглощено ${stats.firstNamesAbsorbed}, `
		+ `единых авторов защищено ${stats.contour1Protected}, `
		+ `разделено ВК-ключей ${stats.vkKeysSplit} (+${stats.vkBranchesCreated} веток), `
		+ `Steam-ключей ${stats.steamKeysSplit}`);

	return stats;
}
