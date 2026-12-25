// Подсчёт и инкрементальная гидратация «Самых частых вопросов» библиотеки
// в таблицу `library_common_questions` (library-stats-expansion-report-2026-12-23.md §4 и §6.2).
//
// Как работает:
//   1. Два лёгких прохода по pack_prints (status = 'ok') без раздувания кучи:
//      - разделяет текстовые вопросы (mediaBytes = 0) и точные медиавопросы
//        по паре (fp, mediaBytes > 0) — ноль коллизий вроде разных «1.jpg»;
//      - считает уникальных авторов по ведущему canon_key пака (authors <= packs,
//        без накрутки командных мега-коллабов);
//      - сохраняет сводку повторяемости (uniqueFps, repeated2Plus, common5Plus)
//        в app_settings ('common_questions_summary').
//   2. Инкрементальная гидратация строк с text IS NULL:
//      - строит жадное покрытие по безопасным (obscene = 0) пакам-носителям;
//      - открывает только content.xml через withPackArchive (range-запрос
//        ~30–100 КБ без скачивания медиа);
//      - чистит шаблонные приписки (findPackBoilerplate), отсеивает мат/тюремные
//        загадки/заглушки и сохраняет текст, ответ и тип медиа в SQLite.
//
// Только Node (SQLite): в cf/src/** не импортируется.

import { db } from '../db.js';
import { jsonOrDefault } from '../keys.js';
import { isObsceneName } from '../obscene.js';
import { decodePrints, MUTE, PRINTS_VERSION, questionFingerprint, skeleton } from '../plagiarism.js';
import { findPackBoilerplate, isTemplatePrompt } from '../plagiarism/text-extract.js';
import { parseContentXml } from '../siq.js';
import { packSlug } from '../slug.js';
import { computeTopThemes, saveTopThemesCache } from '../library-stats-themes.js';
import { outOfTime } from './options.js';
import { retryNetwork, withPackArchive } from './pipeline.js';
import { say } from './progress.js';

const TEXT_MIN_AUTHORS = 10;
const TEXT_LIMIT = 200;
const MEDIA_MIN_AUTHORS = 5;
const MEDIA_LIMIT = 50;
const RECENT_MS = 180 * 86_400_000;

/** Дополнительный фильтр РСЯ для текстов вопросов: тюремные загадки, жёсткая пошлость и брань. */
const UNSAFE_QUESTION_RE = /(?:два\s+стула|пики\s+точен|пики\s+точён|вилку\s+в\s+глаз|в\s+жопу\s+раз|тюремн\w*\s+загад|на\s+зоне|сидит\s+зек|шконар|параш[аеуи]|баланд[ауы]|кент\w*.*мент|петух\w*\s+на\s+зоне|опущен|пробить\s+фанер|в\s+хату|маляв|конч(?:а|ил|ить|ает)|член(?![а-я])|пенис|сиськ|титьк|письк|клитор|минет|оральн|анальн|мастурб|онанизм|проститут|шлюх|сукин|ёб|еб[ауио]|ху[йяюе]|пизд|бля[дт]|ганд|гондон|залуп|мудак|пидор|пидар|педик|шлюш|ублюд|мраз[ьи]|наркот|героин|кокаин|мефедрон|суицид|самоубий)/iu;

/** Автоматические заглушки и призывы, не являющиеся вопросами-баянами. */
const JUNK_QUESTION_RE = /^(?:поставьте\s+лайк|подпишитесь|спасибо\s+за\s+игру|всем\s+привет|удачи\s+в\s+игре|проверка\s+звука|кот\s+в\s+мешке|вопрос\s+аукцион|вопрос\s+без\s+риска|пропуск|пусто|нет\s+вопроса|тест|test)$/iu;

const IMAGE_EXT_RE = /\.(?:jpe?g|png|webp|gif|avif|bmp|svg)$/i;
const AUDIO_EXT_RE = /\.(?:mp3|ogg|wav|m4a|flac|opus|aac|wma)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|mkv|avi|m4v|ogv)$/i;

/** Имя файла, несущее смысл (не голое «1.jpg» и не случайный хэш). */
function meaningfulMediaName(raw) {
	const base = String(raw ?? '').split('/').pop().trim();

	if (!base) {
		return '';
	}

	const stem = base.replace(/\.[^.]+$/, '').trim();

	if (stem.length < 3 || /^\d+$/.test(stem) || /^[a-f0-9_-]{16,}$/i.test(stem)) {
		return '';
	}

	return base.slice(0, 80);
}

function detectMediaKind(raw) {
	const name = String(raw ?? '').trim();

	if (AUDIO_EXT_RE.test(name)) return 'audio';
	if (VIDEO_EXT_RE.test(name)) return 'video';
	if (IMAGE_EXT_RE.test(name)) return 'image';

	return 'image';
}

function cleanThemeLabel(raw) {
	return String(raw ?? '')
		.replace(/\s+/g, ' ')
		.replace(/^[\s•·—–\-:|#*🔥🎵🎬🎮⚽📚🎨❓❗👉➡️📌⭐✨💀😈🃏🎰]+/u, '')
		.replace(/[\s•·—–\-:|#*]+$/u, '')
		.trim();
}

function stripBoilerplateText(text, boilerplate) {
	const raw = String(text ?? '').trim();

	if (!boilerplate || boilerplate.size === 0) {
		return raw.replace(/\s+/g, ' ').trim();
	}

	const frags = raw.split(/(?:\r?\n+|\s*\|\s*|(?<=[.!?])\s+)/).map(s => s.trim()).filter(Boolean);
	const kept = frags.filter(frag => !boilerplate.has(skeleton(frag)));

	return (kept.length > 0 ? kept.join(' ') : raw).replace(/\s+/g, ' ').trim();
}

function isUnsafeQuestion(text, answer, theme = '') {
	const combined = `${text ?? ''} ${answer ?? ''} ${theme ?? ''}`;
	return isObsceneName(text) || isObsceneName(answer) || isObsceneName(theme) || UNSAFE_QUESTION_RE.test(combined);
}

function ensureTable(database) {
	database.exec(`
		CREATE TABLE IF NOT EXISTS library_common_questions (
			fp TEXT NOT NULL,
			media_bytes INTEGER NOT NULL DEFAULT 0,
			kind TEXT NOT NULL,
			authors_count INTEGER NOT NULL,
			packs_count INTEGER NOT NULL,
			recent_180 INTEGER NOT NULL DEFAULT 0,
			first_ts INTEGER,
			top_theme TEXT NOT NULL DEFAULT '',
			sample_pack_id INTEGER,
			sample_packs TEXT NOT NULL DEFAULT '[]',
			text TEXT,
			answer TEXT,
			media_kind TEXT,
			media_name TEXT,
			obscene INTEGER NOT NULL DEFAULT 0,
			hidden INTEGER NOT NULL DEFAULT 0,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (fp, media_bytes)
		);
		CREATE INDEX IF NOT EXISTS ix_common_q_rank
			ON library_common_questions (kind, hidden, obscene, authors_count DESC, packs_count DESC);
	`);
}

/**
 * Шаг 1: посчитать частоты отпечатков по pack_prints и обновить таблицу
 * library_common_questions (сохраняя уже гидратированные тексты и ручной hidden).
 *
 * Возвращает карту `key -> packIds[]` для кандидатов, которым ещё нужна гидратация.
 */
function scanFrequencies(database) {
	const now = Date.now();
	const recentCutoff = now - RECENT_MS;

	// Ведущий canon_key на пак — 1 голос на автора
	const primaryAuthor = new Map();

	for (const row of database.prepare(`
		SELECT a.package_id, a.canon_key
		FROM pack_authors a
		JOIN packages p ON p.id = a.package_id
		WHERE p.status = 'ok' AND a.canon_key IS NOT NULL AND a.canon_key <> ''
	`).all()) {
		if (!primaryAuthor.has(row.package_id)) {
			primaryAuthor.set(row.package_id, row.canon_key);
		}
	}

	// Метаданные паков (без rounds на первом проходе)
	const packMeta = new Map();

	for (const row of database.prepare(`
		SELECT p.id, p.name, p.file_name, p.url, p.vk_ts, p.obscene, COALESCE(s.started_games, 0) AS games
		FROM packages p
		LEFT JOIN stats s ON s.package_id = p.id
		WHERE p.status = 'ok'
	`).all()) {
		packMeta.set(row.id, {
			id: row.id,
			name: row.name ?? row.file_name ?? `#${row.id}`,
			slug: packSlug(row.name ?? row.file_name ?? `#${row.id}`),
			hasUrl: Boolean(row.url),
			vkTs: Number(row.vk_ts) || 0,
			obscene: row.obscene === 1,
			games: Number(row.games) || 0,
			author: primaryAuthor.get(row.id) ?? `pack:${row.id}`,
		});
	}

	// Проход 1: подсчёт числа паков на каждый (fp, mediaBytes) и сводной статистики повторяемости
	const fpPackCounts = new Map();  // BigInt fp -> число паков (для общей сводки)
	const textCounts = new Map();    // BigInt fp (mediaBytes === 0) -> число паков
	const mediaCounts = new Map();   // `${fpHex}:${bytes}` (mediaBytes > 0) -> число паков
	let totalQuestions = 0;

	const printsStmt = database.prepare(`
		SELECT q.package_id, q.prints, COALESCE(q.version, ${PRINTS_VERSION}) AS version
		FROM pack_prints q
		JOIN packages p ON p.id = q.package_id
		WHERE p.status = 'ok' AND q.prints IS NOT NULL
	`);

	for (const row of printsStmt.iterate()) {
		const { byPrint, weights } = decodePrints(row.prints, row.version);

		for (const [fp, places] of byPrint) {
			totalQuestions += places.length;
			fpPackCounts.set(fp, (fpPackCounts.get(fp) ?? 0) + 1);

			const bytes = weights.get(fp) ?? 0;

			if (bytes === 0) {
				textCounts.set(fp, (textCounts.get(fp) ?? 0) + 1);
			} else {
				const mKey = `${fp.toString(16).padStart(16, '0')}:${bytes}`;
				mediaCounts.set(mKey, (mediaCounts.get(mKey) ?? 0) + 1);
			}
		}
	}

	let uniqueFps = fpPackCounts.size;
	let repeated2Plus = 0;
	let common5Plus = 0;

	for (const cnt of fpPackCounts.values()) {
		if (cnt >= 2) repeated2Plus++;
		if (cnt >= 5) common5Plus++;
	}

	// Освобождаем крупную карту до второго прохода
	fpPackCounts.clear();

	const hotText = new Set();
	for (const [fp, cnt] of textCounts) {
		if (cnt >= TEXT_MIN_AUTHORS) {
			hotText.add(fp);
		}
	}
	textCounts.clear();

	const hotMedia = new Set();
	for (const [mKey, cnt] of mediaCounts) {
		if (cnt >= MEDIA_MIN_AUTHORS) {
			hotMedia.add(mKey);
		}
	}
	mediaCounts.clear();

	// Проход 2: детальная сборка по горячим отпечаткам (~1 500 штук)
	const details = new Map(); // `${fpHex}:${bytes}` -> acc
	const getAcc = (fpHex, bytes, kind) => {
		const key = `${fpHex}:${bytes}`;
		let acc = details.get(key);

		if (!acc) {
			acc = {
				key,
				fpHex,
				bytes,
				kind,
				authors: new Set(),
				packs: [],
				recent180: 0,
				firstTs: null,
				obscenePacks: 0,
				themeCounts: new Map(),
			};
			details.set(key, acc);
		}

		return acc;
	};

	const roundsStmt = database.prepare(`
		SELECT q.package_id, q.prints, COALESCE(q.version, ${PRINTS_VERSION}) AS version, p.rounds
		FROM pack_prints q
		JOIN packages p ON p.id = q.package_id
		WHERE p.status = 'ok' AND q.prints IS NOT NULL
	`);

	for (const row of roundsStmt.iterate()) {
		const meta = packMeta.get(row.package_id);

		if (!meta) {
			continue;
		}

		const { byPrint, weights } = decodePrints(row.prints, row.version);
		let parsedRounds = null;

		for (const [fp, places] of byPrint) {
			const bytes = weights.get(fp) ?? 0;
			let acc = null;

			if (bytes === 0) {
				if (!hotText.has(fp)) continue;
				acc = getAcc(fp.toString(16).padStart(16, '0'), 0, 'text');
			} else {
				const fpHex = fp.toString(16).padStart(16, '0');
				if (!hotMedia.has(`${fpHex}:${bytes}`)) continue;
				acc = getAcc(fpHex, bytes, 'media');
			}

			acc.authors.add(meta.author);
			acc.packs.push(meta.id);
			if (meta.obscene) acc.obscenePacks++;
			if (meta.vkTs >= recentCutoff) acc.recent180++;
			if (meta.vkTs > 0 && (acc.firstTs === null || meta.vkTs < acc.firstTs)) {
				acc.firstTs = meta.vkTs;
			}

			if (row.rounds && places.length > 0) {
				if (parsedRounds === null) {
					parsedRounds = jsonOrDefault(row.rounds, []);
				}
				const place = places[0];
				const rawTheme = parsedRounds?.[place.round]?.themes?.[place.theme]?.name;
				const cleaned = cleanThemeLabel(rawTheme);
				if (cleaned && cleaned.length >= 2 && cleaned.length <= 48 && !isObsceneName(cleaned)) {
					acc.themeCounts.set(cleaned, (acc.themeCounts.get(cleaned) ?? 0) + 1);
				}
			}
		}
	}

	const allAccs = [...details.values()];
	const topText = allAccs
		.filter(a => a.kind === 'text' && a.authors.size >= TEXT_MIN_AUTHORS && a.obscenePacks * 2 <= a.packs.length)
		.sort((a, b) => b.authors.size - a.authors.size || b.packs.length - a.packs.length)
		.slice(0, TEXT_LIMIT);

	const topMedia = allAccs
		.filter(a => a.kind === 'media' && a.authors.size >= MEDIA_MIN_AUTHORS && a.obscenePacks * 2 <= a.packs.length)
		.sort((a, b) => b.authors.size - a.authors.size || b.packs.length - a.packs.length)
		.slice(0, MEDIA_LIMIT);

	const selected = [...topText, ...topMedia];
	const holdersByKey = new Map();

	const upsert = database.prepare(`
		INSERT INTO library_common_questions (
			fp, media_bytes, kind, authors_count, packs_count, recent_180, first_ts,
			top_theme, sample_packs, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (fp, media_bytes) DO UPDATE SET
			kind = excluded.kind,
			authors_count = excluded.authors_count,
			packs_count = excluded.packs_count,
			recent_180 = excluded.recent_180,
			first_ts = excluded.first_ts,
			top_theme = excluded.top_theme,
			sample_packs = excluded.sample_packs,
			updated_at = excluded.updated_at
	`);

	database.exec('BEGIN');
	try {
		for (const acc of selected) {
			let topTheme = '';
			let topThemeCount = 0;

			for (const [name, cnt] of acc.themeCounts) {
				if (cnt > topThemeCount) {
					topThemeCount = cnt;
					topTheme = name;
				}
			}

			// До 3 безопасных (obscene = 0) примеров паков, предпочитая живые и популярные
			const safeHolders = acc.packs
				.map(id => packMeta.get(id))
				.filter(m => m && !m.obscene)
				.sort((a, b) => (Number(b.hasUrl) - Number(a.hasUrl)) || (b.games - a.games) || (b.vkTs - a.vkTs));

			const samplePacks = safeHolders.slice(0, 3).map(m => ({
				id: m.id,
				name: m.name,
				slug: m.slug,
			}));

			upsert.run(
				acc.fpHex,
				acc.bytes,
				acc.kind,
				acc.authors.size,
				acc.packs.length,
				acc.recent180,
				acc.firstTs,
				topTheme,
				JSON.stringify(samplePacks),
				now,
			);

			holdersByKey.set(acc.key, safeHolders.map(m => m.id));
		}

		// Удаляем выпавшие из топа записи (если не помечены hidden вручную)
		if (selected.length > 0) {
			const activeSet = new Set(selected.map(s => s.key));
			const existing = database.prepare(`SELECT fp, media_bytes, hidden FROM library_common_questions`).all();
			const del = database.prepare(`DELETE FROM library_common_questions WHERE fp = ? AND media_bytes = ?`);

			for (const row of existing) {
				if (row.hidden === 0 && !activeSet.has(`${row.fp}:${row.media_bytes}`)) {
					del.run(row.fp, row.media_bytes);
				}
			}
		}

		const summary = {
			totalQuestions,
			uniqueFps,
			repeated2Plus,
			common5Plus,
			textTopCount: topText.length,
			mediaTopCount: topMedia.length,
			updatedAt: now,
		};

		database.prepare(`
			INSERT INTO app_settings (key, value) VALUES ('common_questions_summary', ?)
			ON CONFLICT (key) DO UPDATE SET value = excluded.value
		`).run(JSON.stringify(summary));

		database.exec('COMMIT');
	} catch (error) {
		database.exec('ROLLBACK');
		throw error;
	}

	return {
		holdersByKey,
		packMeta,
		selectedCount: selected.length,
		textCount: topText.length,
		mediaCount: topMedia.length,
		uniqueFps,
		common5Plus,
	};
}

/**
 * Шаг 2: инкрементальная гидратация строк с text IS NULL жадным покрытием
 * по пакам-носителям через range-запрос content.xml.
 */
async function hydrateMissing(database, holdersByKey, packMeta, { maxArchives = 90 } = {}) {
	const missingRows = database.prepare(`
		SELECT fp, media_bytes, kind, top_theme
		FROM library_common_questions
		WHERE hidden = 0 AND (text IS NULL OR answer IS NULL)
		ORDER BY authors_count DESC, packs_count DESC
	`).all();

	if (missingRows.length === 0) {
		return { hydrated: 0, archives: 0, errors: 0 };
	}

	const pending = new Map(); // `${fp}:${bytes}` -> { fp, bytes, kind, topTheme }

	for (const row of missingRows) {
		const key = `${row.fp}:${row.media_bytes}`;
		if (holdersByKey.has(key) && holdersByKey.get(key).length > 0) {
			pending.set(key, { fp: row.fp, bytes: row.media_bytes, kind: row.kind, topTheme: row.top_theme || '' });
		}
	}

	if (pending.size === 0) {
		return { hydrated: 0, archives: 0, errors: 0 };
	}

	const packQuery = database.prepare(`
		SELECT id, source_key, url, name, file_name, size
		FROM packages
		WHERE id = ? AND status = 'ok'
	`);

	const updateRow = database.prepare(`
		UPDATE library_common_questions
		SET text = ?, answer = ?, media_kind = ?, media_name = ?,
			sample_pack_id = ?, obscene = ?, hidden = ?, updated_at = ?
		WHERE fp = ? AND media_bytes = ?
	`);

	const triedPacks = new Set();
	let hydrated = 0;
	let archives = 0;
	let errors = 0;

	while (pending.size > 0 && archives < maxArchives && !outOfTime()) {
		// Жадное покрытие: выбираем пак, который закрывает максимум негидратированных вопросов
		const coverCounts = new Map();

		for (const key of pending.keys()) {
			for (const packId of holdersByKey.get(key) ?? []) {
				if (triedPacks.has(packId)) continue;
				coverCounts.set(packId, (coverCounts.get(packId) ?? 0) + 1);
			}
		}

		if (coverCounts.size === 0) {
			break;
		}

		let bestPackId = null;
		let bestScore = -1;

		for (const [packId, count] of coverCounts) {
			const meta = packMeta.get(packId);
			// Небольшой бонус ВК-пакам (быстрый range-запрос без Steam-сессии)
			const score = count * 10 + (meta?.hasUrl ? 1 : 0);

			if (score > bestScore) {
				bestScore = score;
				bestPackId = packId;
			}
		}

		if (!bestPackId) {
			break;
		}

		triedPacks.add(bestPackId);
		const pack = packQuery.get(bestPackId);

		if (!pack) {
			continue;
		}

		archives++;

		try {
			const parsed = await retryNetwork(() => withPackArchive(pack, async archive => {
				const contentEntry = archive.entries.find(e => e.name.toLowerCase() === 'content.xml')
					?? archive.entries.find(e => e.name.toLowerCase().endsWith('/content.xml'));

				if (!contentEntry) {
					return null;
				}

				const mediaSizes = new Map();
				for (const entry of archive.entries) {
					const base = entry.name.split('/').pop().toLowerCase();
					if (base && !mediaSizes.has(base)) {
						mediaSizes.set(base, entry.size ?? 0);
					}
				}

				const xmlBuffer = await archive.read(contentEntry);
				return parseContentXml(xmlBuffer, mediaSizes);
			}));

			if (!parsed || !Array.isArray(parsed.questions)) {
				continue;
			}

			const boilerplate = findPackBoilerplate(parsed.questions);
			const now = Date.now();

			for (const q of parsed.questions) {
				const fp = questionFingerprint(q);

				if (fp === null || fp === MUTE) {
					continue;
				}

				const fpHex = fp.toString(16).padStart(16, '0');
				const bytes = Math.round(q.mediaBytes ?? 0);
				const key = `${fpHex}:${bytes}`;
				const item = pending.get(key);

				if (!item) {
					continue;
				}

				const combinedRaw = [q.text, q.optionsText].filter(Boolean).join(' ').trim();
				const cleanedText = stripBoilerplateText(combinedRaw, boilerplate);
				const answer = String(q.answer ?? '').replace(/\s+/g, ' ').trim();
				const skel = skeleton(cleanedText);
				const hasMedia = Boolean(String(q.media ?? '').trim());
				const obscene = isUnsafeQuestion(cleanedText, answer, item.topTheme) ? 1 : 0;

				let hidden = 0;

				if (item.kind === 'text') {
					// Отсеиваем пустые / шаблонные заглушки и обрывки короче 10 знаков
					if (!answer || skel.length < 10 || JUNK_QUESTION_RE.test(skel) || isTemplatePrompt(skel, hasMedia)) {
						hidden = 1;
					}
				} else if (!answer) {
					hidden = 1;
				}

				const mediaKind = item.kind === 'media' ? detectMediaKind(q.media) : null;
				const mediaName = item.kind === 'media' ? meaningfulMediaName(q.media) : null;

				updateRow.run(
					cleanedText.slice(0, 600),
					answer.slice(0, 240),
					mediaKind,
					mediaName,
					pack.id,
					obscene,
					hidden,
					now,
					item.fp,
					item.bytes,
				);

				pending.delete(key);
				hydrated++;
			}
		} catch {
			errors++;
		}
	}

	return { hydrated, archives, errors, remaining: pending.size };
}

/** Обновить кеш самых частых тем в app_settings, чтобы /stats.json работал за < 1 мс. */
function refreshTopThemesCache(database) {
	const packMap = new Map();
	for (const row of database.prepare(`
		SELECT id, primary_topic, vk_ts, obscene, content_stat
		FROM packages WHERE status = 'ok'
	`).all()) {
		packMap.set(row.id, {
			...row,
			contentStat: jsonOrDefault(row.content_stat, {}),
		});
	}
	const topThemes = computeTopThemes(database, packMap);
	saveTopThemesCache(database, topThemes);
	return topThemes;
}

/**
 * Основная точка входа шага `commonq` (--common-questions).
 */
export async function refreshCommonQuestions({ database = db, skipHydrate = false, maxArchives = 90 } = {}) {
	ensureTable(database);

	const topThemes = refreshTopThemesCache(database);
	const scan = scanFrequencies(database);

	if (skipHydrate) {
		say('commonq', `темы (${topThemes.all.length} в топе) и частоты обновлены: ${scan.textCount} текстовых + ${scan.mediaCount} медиа (из ${scan.uniqueFps} уникальных, ${scan.common5Plus} в 5+ паках).`);
		return scan;
	}

	const hyd = await hydrateMissing(database, scan.holdersByKey, scan.packMeta, { maxArchives });
	say(
		'commonq',
		`темы (${topThemes.all.length} в топе); частоты: ${scan.textCount} текстовых + ${scan.mediaCount} медиа; `
		+ `гидратировано ${hyd.hydrated} за ${hyd.archives} архивов`
		+ `${hyd.errors ? `, ошибок ${hyd.errors}` : ''}`
		+ `${hyd.remaining ? `, осталось ${hyd.remaining}` : ''}.`,
	);

	return { ...scan, ...hyd };
}
