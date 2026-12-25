// Чтение предрасчитанных «Самых частых вопросов» из library_common_questions
// для страницы /stats (< 1 мс, без сканирования pack_prints в рантайме VPS).
//
// Только Node (SQLite): зовётся из src/library-stats.js и недостижим из Worker.
// Таблица наполняется фоновым шагом src/indexer/common-questions.js.

import { jsonOrDefault } from './keys.js';

function hasTable(db, name) {
	return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name));
}

const ROULETTE_RE = /(?:красн\w*.*ч[её]рн|ч[её]рн\w*.*красн|ставк\w*\s+на\s+(?:красн|ч[её]рн|зеро)|рулетк|казино|зеро)/iu;
const UNSAFE_THEME_RE = /(?:тюремн|зек|параш|18\+|порно|хентай)/iu;

function isRouletteQuestion(row) {
	const txt = `${row.text ?? ''} ${row.answer ?? ''} ${row.top_theme ?? ''}`;
	return ROULETTE_RE.test(txt) && /^(?:красное|ч[её]рное|зеро|красное\s+или\s+ч[её]рное|ч[её]рное\s+или\s+красное)/iu.test(String(row.answer ?? '').trim());
}

/**
 * Прочитать витрину «Самые частые вопросы» и сводку повторяемости из SQLite.
 * Возвращает null, если таблицы нет или в ней ещё нет гидратированных записей.
 */
export function computeTopQuestions(db) {
	if (!hasTable(db, 'library_common_questions')) {
		return null;
	}

	let summary = null;

	try {
		const row = db.prepare(`SELECT value FROM app_settings WHERE key = 'common_questions_summary'`).get();
		summary = jsonOrDefault(row?.value, null);
	} catch {
		// app_settings может не быть в старых копиях
	}

	const textRows = db.prepare(`
		SELECT fp, media_bytes, authors_count, packs_count, recent_180, first_ts,
			top_theme, sample_packs, text, answer
		FROM library_common_questions
		WHERE kind = 'text' AND hidden = 0 AND obscene = 0
			AND text IS NOT NULL AND TRIM(text) <> ''
			AND answer IS NOT NULL AND TRIM(answer) <> ''
		ORDER BY authors_count DESC, packs_count DESC
		LIMIT 50
	`).all().filter(r => !UNSAFE_THEME_RE.test(r.top_theme || '')).slice(0, 30);

	const mediaRows = db.prepare(`
		SELECT fp, media_bytes, authors_count, packs_count, recent_180, first_ts,
			top_theme, sample_packs, text, answer, media_kind, media_name
		FROM library_common_questions
		WHERE kind = 'media' AND hidden = 0 AND obscene = 0
			AND answer IS NOT NULL AND TRIM(answer) <> ''
		ORDER BY authors_count DESC, packs_count DESC
		LIMIT 25
	`).all().filter(r => !UNSAFE_THEME_RE.test(r.top_theme || '')).slice(0, 15);

	if (textRows.length === 0 && mediaRows.length === 0 && !summary) {
		return null;
	}

	const formatYear = ts => {
		if (!Number.isFinite(ts) || ts <= 0) {
			return null;
		}
		const y = new Date(ts).getUTCFullYear();
		return y >= 2016 && y <= 2035 ? y : null;
	};

	const mapRow = (row, isMedia) => {
		const samples = jsonOrDefault(row.sample_packs, []).slice(0, 3);
		const trending = row.packs_count > 0 && (row.recent_180 / row.packs_count) >= 0.4;

		return {
			fp: row.fp,
			authors: row.authors_count,
			packs: row.packs_count,
			recent180: row.recent_180,
			trending,
			firstYear: formatYear(row.first_ts),
			theme: row.top_theme || '',
			text: row.text || '',
			answer: row.answer || '',
			samples,
			...(isMedia
				? {
					mediaKind: row.media_kind || 'image',
					mediaName: row.media_name || '',
					mediaBytes: row.media_bytes || 0,
				}
				: {
					roulette: isRouletteQuestion(row),
				}),
		};
	};

	return {
		summary,
		text: textRows.map(r => mapRow(r, false)),
		media: mediaRows.map(r => mapRow(r, true)),
	};
}
