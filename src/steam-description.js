// Очистка описания пака из Мастерской Steam от автошаблона SIGame и BBCode.
//
// По умолчанию SIGame/SIQuester при публикации пака в Мастерскую генерирует
// шаблон: шапка со статистикой («Число вопросов / Аудио / Изображение / Текст /
// Видео / html / Теги» или английский эквивалент «Question count / Audio /
// Image / Text / Video / Tags») и следом список всех раундов и тем ([h1]…[/h1]
// или обычным текстом).
//
// Если автор ничего своего не дописал — описание целиком отбрасывается (null).
// Если автор дописал текст до, между или после шаблона — шаблон вырезается,
// а написанное вручную остаётся чистым текстом (без BBCode, с сохранением URL).
//
// Общий код с Worker и индексатором: никаких node:-импортов.

const STATS_COUNT_RE = /^(?:число\s+вопросов|количество\s+вопросов|кількість\s+питань|question\s+count|questions)\s*:\s*\d+\s*$/i;
const STATS_MEDIA_RE = /^(?:аудио|аудіо|audio|изображени[ея]|зображення|images?|текст|text|видео|відео|video|html|голос|voice)\s*:\s*\d+\s*$/i;
const STATS_TAGS_RE = /^(?:теги|теґи|tags)\s*:.*$/i;
const H1_LINE_RE = /^\[h1\](.+?)\[\/h1\]\s*$/i;
const PLAIN_ROUND_RE = /^(?:раунд\s*\d+|\d+\s*[-–]?\s*й?\s*раунд|финал|final|round\s*\d+|суперфинал|\d+)\b/i;

function normLine(text) {
	return String(text ?? '')
		.toLowerCase()
		.replace(/ё/g, 'е')
		.replace(/\s+/g, ' ')
		.trim();
}

/** Извлечь нормализованные множества названий раундов и тем из packages.rounds. */
function extractRoundSets(rounds) {
	let parsed = rounds;

	if (typeof parsed === 'string') {
		try {
			parsed = JSON.parse(parsed);
		} catch {
			parsed = null;
		}
	}

	if (!Array.isArray(parsed) || parsed.length === 0) {
		return null;
	}

	const roundNames = new Set();
	const themeNames = new Set();

	for (const round of parsed) {
		const rName = normLine(round?.name);

		if (rName) {
			roundNames.add(rName);
		}

		for (const theme of round?.themes ?? []) {
			const tName = normLine(typeof theme === 'string' ? theme : theme?.name);

			if (tName) {
				themeNames.add(tName);
			}
		}
	}

	return roundNames.size > 0 || themeNames.size > 0 ? { roundNames, themeNames } : null;
}

/** Проверить, похоже ли имя строки на тему из пака (точное или усечённое в конце). */
function matchesTheme(norm, themeNames) {
	if (!norm || !themeNames) {
		return false;
	}

	if (themeNames.has(norm)) {
		return true;
	}

	// Steam режет длинные описания на 8000 символов — последняя тема может быть обрезана
	if (norm.length >= 6) {
		for (const theme of themeNames) {
			if (theme.startsWith(norm)) {
				return true;
			}
		}
	}

	return false;
}

/**
 * Вырезать автогенерированный блок статистики SIGame («Число вопросов: … / Теги: …»).
 * Одиночную строку «Число вопросов: 120», написанную вручную без медиа/тегов, не трогает.
 */
function stripStatsHeader(lines) {
	const kept = [];
	let stripped = false;
	let i = 0;

	while (i < lines.length) {
		if (STATS_COUNT_RE.test(lines[i].trim())) {
			let j = i + 1;
			let extraStats = 0;

			while (j < lines.length) {
				const t = lines[j].trim();

				if (STATS_MEDIA_RE.test(t) || STATS_TAGS_RE.test(t)) {
					extraStats++;
					j++;
				} else {
					break;
				}
			}

			if (extraStats >= 1) {
				stripped = true;
				i = j;
				continue;
			}
		}

		kept.push(lines[i]);
		i++;
	}

	return { lines: kept, stripped };
}

/** Разбить строки на блоки по пустым строкам и по заголовкам [h1]…[/h1]. */
function splitBlocks(lines) {
	const blocks = [];
	let current = [];

	const flush = () => {
		if (current.length > 0) {
			blocks.push(current);
			current = [];
		}
	};

	for (const rawLine of lines) {
		const trimmed = rawLine.trim();

		if (!trimmed) {
			flush();
			continue;
		}

		if (H1_LINE_RE.test(trimmed) && current.length > 0) {
			flush();
		}

		current.push(rawLine);
	}

	flush();
	return blocks;
}

/** Решить, является ли блок автогенерированным списком раунда и тем пака. */
function isAutoRoundBlock(block, sets, hadStatsHeader) {
	const trimmed = block.map(line => line.trim()).filter(Boolean);

	if (trimmed.length === 0) {
		return true;
	}

	const h1 = H1_LINE_RE.exec(trimmed[0]);

	if (h1) {
		const rest = trimmed.slice(1);

		// Одиночный [h1]…[/h1] без списка тем — это авторский заголовок/примечание, не раунд
		if (rest.length === 0) {
			return false;
		}

		const headNorm = normLine(h1[1]);

		if (sets) {
			const themeHits = rest.filter(line => matchesTheme(normLine(line), sets.themeNames)).length;
			const ratio = themeHits / rest.length;

			if (sets.roundNames.has(headNorm) && (themeHits >= 1 || rest.length <= 2)) {
				return true;
			}

			if (ratio >= 0.5 || themeHits >= 3) {
				return true;
			}

			return false;
		}

		// Фолбэк, если раунды ещё не разобраны (первый проход steam-scan до parse)
		if (hadStatsHeader && rest.length >= 1) {
			const hasUrl = rest.some(line => /https?:\/\//i.test(line));
			const avgLen = rest.reduce((sum, line) => sum + line.length, 0) / rest.length;

			if (!hasUrl && avgLen <= 55) {
				return true;
			}
		}

		return false;
	}

	// Обычный текст без [h1] (ранние версии шаблона: «РАУНД 1\nТема 1\nТема 2…»)
	if (sets && trimmed.length >= 2) {
		const headNorm = normLine(trimmed[0]);
		const rest = trimmed.slice(1);
		const themeHits = rest.filter(line => matchesTheme(normLine(line), sets.themeNames)).length;

		if ((sets.roundNames.has(headNorm) || PLAIN_ROUND_RE.test(trimmed[0]))
			&& (themeHits / rest.length >= 0.5 || themeHits >= 3)) {
			return true;
		}

		// На случай, если заголовок раунда обрезан/удалён, а список тем остался целиком
		if (trimmed.length >= 3) {
			const allHits = trimmed.filter(line => matchesTheme(normLine(line), sets.themeNames)).length;

			if (allHits / trimmed.length >= 0.75) {
				return true;
			}
		}
	}

	return false;
}

/** Снять Steam BBCode, оставив читаемый текст и кликабельные URL. */
function stripBbcode(text) {
	return text
		// [url=https://...]подпись[/url] → подпись (URL) или просто URL
		.replace(/\[url=([^\]]+)\]([\s\S]*?)\[\/url\]/gi, (_, rawUrl, rawLabel) => {
			const url = String(rawUrl ?? '').trim().replace(/^["']|["']$/g, '');
			const label = String(rawLabel ?? '').replace(/\[\/?[a-z0-9=*_-]+\]/gi, '').trim();

			if (!label || label.replace(/\/+$/, '') === url.replace(/\/+$/, '')) {
				return url;
			}

			return `${label} (${url})`;
		})
		.replace(/\[url\]([\s\S]*?)\[\/url\]/gi, (_, url) => String(url ?? '').trim())
		// Маркированные списки
		.replace(/\[\*\]\s*/g, '• ')
		// Убираем теги форматирования, сохраняя содержимое
		.replace(/\[\/?(?:h[1-6]|b|i|u|strike|s|spoiler|noparse|code|list|olist|hr|table|tr|th|td)\s*\]/gi, '')
		.replace(/\[quote(?:=[^\]]*)?\]|\[\/quote\s*\]/gi, '')
		.replace(/\[img\][\s\S]*?\[\/img\s*\]/gi, '');
}

/**
 * Очистить сырое описание из Мастерской Steam.
 * Возвращает чистую строку (до 4000 символов) или null, если кроме шаблона ничего нет.
 *
 * @param {string|null|undefined} raw описание из Steam API
 * @param {Array|string|null} [rounds] раунды пака (packages.rounds) для точного распознавания тем
 * @returns {string|null}
 */
export function cleanSteamDescription(raw, rounds = null) {
	const input = String(raw ?? '').replace(/\r\n?/g, '\n');

	if (!input.trim()) {
		return null;
	}

	const sets = extractRoundSets(rounds);
	const { lines: afterStats, stripped: hadStatsHeader } = stripStatsHeader(input.split('\n'));
	const blocks = splitBlocks(afterStats);
	const keptBlocks = [];

	for (const block of blocks) {
		if (!isAutoRoundBlock(block, sets, hadStatsHeader)) {
			keptBlocks.push(block.join('\n'));
		}
	}

	if (keptBlocks.length === 0) {
		return null;
	}

	const cleaned = stripBbcode(keptBlocks.join('\n\n'))
		// Убираем невидимые пробелы-заполнители Steam (U+180E, U+180C, U+200B, U+FEFF)
		.replace(/[\u180B-\u180E\u200B-\u200D\uFEFF]/g, '')
		.split('\n')
		.map(line => line.replace(/[ \t]+$/g, ''))
		.join('\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();

	if (!cleaned) {
		return null;
	}

	return cleaned.length > 4000 ? `${cleaned.slice(0, 3999).trimEnd()}…` : cleaned;
}
