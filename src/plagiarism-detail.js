// Сборка компактного JSON-разбора плагиата (схема v2) — общая для шага
// выгрузки в R2 (src/indexer/plagiarism-details.js) и локального сервера
// (src/server/plagiarism-diff.js).

import crypto from 'node:crypto';
import { db, jsonOrDefault } from './db.js';
import { splitAuthors } from './keys.js';
import { MUTE, questionFingerprint } from './plagiarism.js';
import { packSlug } from './slug.js';

// v2: у каждого вопроса появился dq — тот же вопрос у донора целиком.
// Смена номера сама ставит в очередь перевыгрузки все разборы в R2
// (см. needsJson в src/indexer/plagiarism-details.js)
export const DETAIL_SCHEMA_VERSION = 2;

const loadDonorRow = db.prepare(`
	SELECT p.id, p.name, p.file_name, p.rounds, p.authors, p.authors_key, p.vk_author,
		p.vk_ts, p.file_ts, p.vk_topic, p.vk_comment, p.status,
		(SELECT ps.steam_id FROM pack_steam ps
			WHERE ps.target_package_id = p.id AND ps.state = 'ok'
			ORDER BY ps.is_primary DESC, ps.created_at ASC LIMIT 1) AS steam_id,
		(SELECT MIN(ps.created_at) FROM pack_steam ps
			WHERE ps.target_package_id = p.id AND ps.state = 'ok' AND ps.created_at > 0) AS steam_ts
	FROM packages p
	WHERE p.id = ?
`);

/**
 * Детерминированный хэш вердикта пака: меняется только когда изменился сам
 * пак (indexed_at) или расклад украденных вопросов / их доноров / мест.
 */
export function computeVerdictHash(packRow, verdict) {
	const hash = crypto.createHash('sha1');
	hash.update(`v${DETAIL_SCHEMA_VERSION}|${packRow.id}|${packRow.indexed_at ?? 0}|${verdict.kind}|${verdict.questions}\n`);

	const items = (verdict.matches ?? []).map(m => {
		const here = (m.places ?? []).map(p => `${p.round}:${p.theme}`).sort().join(',');
		const there = (m.donorPlaces ?? []).map(p => `${p.round}:${p.theme}`).sort().join(',');
		return `${m.fp.toString(16)}|${m.donorId}|${here}|${there}`;
	}).sort();

	for (const line of items) {
		hash.update(line);
		hash.update('\n');
	}

	return hash.digest('hex');
}

/** Раскладывает массив раундов/тем в два плоских словаря имён. */
export function extractRoundThemeNames(rounds) {
	const roundNames = [];
	const themeNames = [];

	(rounds ?? []).forEach((round, ri) => {
		roundNames.push(round?.name || `Раунд ${ri + 1}`);
		const themes = [];

		(round?.themes ?? []).forEach((theme, ti) => {
			const name = typeof theme === 'string' ? theme : theme?.name;
			themes.push(name || `Тема ${ti + 1}`);
		});

		themeNames.push(themes);
	});

	return { rounds: roundNames, themes: themeNames };
}

/** Прочитать метаданные и имена раундов/тем донора из локальной SQLite (без скачивания .siq). */
export function loadDonorInfo(donorId, count, cache = null) {
	let row = cache?.get(donorId);

	if (row === undefined) {
		row = loadDonorRow.get(donorId) ?? null;
		cache?.set(donorId, row);
	}

	if (!row) {
		return {
			id: donorId,
			name: `#${donorId}`,
			slug: '',
			n: count,
			authors: [],
			dateTs: null,
			steamId: null,
			vkTopic: null,
			vkComment: null,
			status: 'gone',
			rounds: [],
			themes: [],
		};
	}

	const parsedRounds = jsonOrDefault(row.rounds, []);
	const { rounds, themes } = extractRoundThemeNames(parsedRounds);
	const name = row.name || row.file_name || `Пак #${row.id}`;
	const authors = splitAuthors(jsonOrDefault(row.authors, []));

	if (authors.length === 0 && row.vk_author) {
		authors.push(row.vk_author);
	}

	const dateTs = row.vk_ts || row.steam_ts || row.file_ts || null;

	return {
		id: row.id,
		name,
		slug: packSlug(name),
		n: count,
		authors: authors.slice(0, 3),
		dateTs,
		steamId: row.steam_id || null,
		vkTopic: row.vk_topic || null,
		vkComment: row.vk_comment || null,
		status: row.status || 'ok',
		rounds,
		themes,
	};
}

/** Упаковать один файл вопроса в компактный объект схемы v1. */
export function compactFile(file, previewResolver = null) {
	const out = {
		n: file.name,
		k: file.kind,
		s: file.bytes ?? 0,
		c: file.crc || '',
	};

	if (file.offsite) {
		out.offsite = 1;
	} else if (file.rawPath) {
		out.p = file.rawPath;
	}

	if (previewResolver && !file.offsite && file.crc && file.bytes > 0) {
		const preview = previewResolver(file);

		if (preview) {
			out.preview = preview;
		}
	}

	return out;
}

/** Ответная часть вопроса (answerExtra) в компактном виде или null, если она пуста. */
function compactAnswerExtra(extra, previewResolver) {
	if (!extra) {
		return null;
	}

	const files = (extra.files ?? []).map(f => compactFile(f, previewResolver));

	if (!extra.text && files.length === 0) {
		return null;
	}

	return { text: extra.text || '', files };
}

/**
 * Содержимое вопроса — текст, ответ, файлы с весом и CRC, варианты, ответная
 * часть. Одно и то же и для вопроса вора, и для вопроса донора (поле dq).
 */
export function compactQuestion(q, previewResolver = null) {
	const out = {
		price: q.price ?? '',
		text: q.text ?? '',
		answer: q.answer ?? '',
		files: (q.files ?? []).map(f => compactFile(f, previewResolver)),
		mediaBytes: q.mediaBytes ?? 0,
	};

	if (q.special) {
		out.special = q.special;
	}

	if (q.options && q.options.length > 0) {
		out.options = q.options;
	}

	const answerExtra = compactAnswerExtra(q.answerExtra, previewResolver);

	if (answerExtra) {
		out.answerExtra = answerExtra;
	}

	return out;
}

/** Совпадает ли вес медиафайлов (та же логика, что sameWeight в src/plagiarism.js). */
const sameWeight = (a, b) => a === 0 || b === 0 || a === b;

/**
 * Какой из вопросов донора с тем же отпечатком показать рядом: сначала тот,
 * что стоит на месте из приговора, потом тот, у которого совпал вес файлов.
 */
function pickDonorQuestion(candidates, place, mediaBytes) {
	if (!candidates || candidates.length === 0) {
		return null;
	}

	return candidates.find(c => c.round === place.round && c.theme === place.theme)
		?? candidates.find(c => sameWeight(mediaBytes ?? 0, c.mediaBytes ?? 0))
		?? candidates[0];
}

/**
 * Собрать компактный JSON-объект разбора плагиата для одного пака-вора.
 *
 * Схема v2 = v1 + поле dq у вопроса: тот же вопрос у донора целиком (текст,
 * ответ, файлы). Его нет, если архив донора не открылся, — тогда у донора
 * остаётся только место (dr/dt), как в v1.
 *
 * @param {object} packRow строка packages (id, name, file_name)
 * @param {object} verdict приговор из reviewPlagiarism({ withQuestions: true })
 * @param {object} parsed вывод parseContentXml(..., { entries, detailed: true })
 * @param {{ previewResolver?: (file: object) => string|null, donorCache?: Map,
 *   donorQuestions?: Map<number, Map<bigint, object[]>> }} [opts]
 *   donorQuestions — вопросы доноров по отпечаткам (см. src/indexer/plagiarism-donors.js)
 */
export function buildPlagiarismDetailPayload(packRow, verdict, parsed, {
	previewResolver = null, donorCache = null, donorQuestions = null,
} = {}) {
	const { rounds, themes } = extractRoundThemeNames(parsed.rounds);

	// Индекс отпечатка → запись совпадения из вердикта
	const matchByFp = new Map();

	for (const m of verdict.matches ?? []) {
		matchByFp.set(m.fp, m);
	}

	// Счётчик повторов одного и того же вопроса в паке-воре
	const fpCounts = new Map();

	for (const q of parsed.questions ?? []) {
		const fp = questionFingerprint(q);

		if (fp !== null && fp !== MUTE && matchByFp.has(fp)) {
			fpCounts.set(fp, (fpCounts.get(fp) ?? 0) + 1);
		}
	}

	const donorCounts = new Map();
	const questions = [];

	for (const q of parsed.questions ?? []) {
		const fp = questionFingerprint(q);

		if (fp === null || fp === MUTE) {
			continue;
		}

		const match = matchByFp.get(fp);

		if (!match) {
			continue;
		}

		const donorPlace = match.donorPlaces?.[0] ?? { round: 0, theme: 0 };
		donorCounts.set(match.donorId, (donorCounts.get(match.donorId) ?? 0) + 1);

		const { price, ...content } = compactQuestion(q, previewResolver);

		const item = {
			r: q.round,
			t: q.theme,
			price,
			donor: match.donorId,
			dr: donorPlace.round,
			dt: donorPlace.theme,
			...content,
		};

		const donorQ = pickDonorQuestion(donorQuestions?.get(match.donorId)?.get(fp), donorPlace, q.mediaBytes);

		if (donorQ) {
			item.dr = donorQ.round;
			item.dt = donorQ.theme;
			item.dq = compactQuestion(donorQ, previewResolver);
		}

		const repeat = fpCounts.get(fp) ?? 1;

		if (repeat > 1) {
			item.repeat = repeat;
		}

		questions.push(item);
	}

	// Словарь всех доноров (без обрезки MAX_SOURCES = 12)
	const donors = {};

	for (const src of verdict.allSources ?? verdict.sources ?? []) {
		const count = donorCounts.get(src.id) ?? src.n ?? 0;

		if (count > 0 || donorCounts.has(src.id)) {
			donors[String(src.id)] = loadDonorInfo(src.id, count, donorCache);
		}
	}

	for (const [donorId, count] of donorCounts) {
		if (!donors[String(donorId)]) {
			donors[String(donorId)] = loadDonorInfo(donorId, count, donorCache);
		}
	}

	return {
		v: DETAIL_SCHEMA_VERSION,
		packId: packRow.id,
		packName: packRow.name || packRow.file_name || `Пак #${packRow.id}`,
		totalQuestions: (parsed.questions ?? []).length,
		kind: verdict.kind,
		share: verdict.share,
		stolen: verdict.questions,
		generatedAt: Date.now(),
		rounds,
		themes,
		donors,
		questions,
	};
}

/**
 * Отфильтровать готовый разбор пака-вора для просмотра со стороны обворованного
 * пака-донора (обратный режим ?asDonor=<donorId>&thief=<thiefId>).
 */
export function filterDetailForDonor(payload, donorId) {
	const id = Math.trunc(Number(donorId));
	const filtered = (payload.questions ?? []).filter(q => q.donor === id);
	const donor = payload.donors?.[String(id)] ?? null;

	return {
		...payload,
		asDonor: id,
		donors: donor ? { [String(id)]: donor } : {},
		questions: filtered,
	};
}
