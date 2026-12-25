// Очередь паков на модерацию (nsfw-moderation.md, раздел 10 и этап 4).
//
// Читает список паков из data/sibase.db в режиме readOnly (не держит базу
// и не мешает ночному обходу). Копии (copy_of IS NOT NULL) пропускаются —
// копия наследует приговор оригинала по packKey.
//
// Порядок очереди (без --packs, этап 4 и раздел 10.1):
//   1. Новые паки (выложены за последние freshDays без приговора) и перезалитые (file_ts > checked_at);
//   2. Паки с пометками 18+ в названиях тем (риск 3);
//   3. Паки с obscene = 1;
//   4. Остальные от свежих к старым (id DESC).
//
// Только Node (в cf/src/** не импортируется).

import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import { jsonOrDefault, packKey } from '../keys.js';
import { classifyThemeRisk } from './lexicon.js';
import { MOD_CONFIG } from './config.js';
import { ALGO_VERSION, FIRST_PASS_VERSION, MEME_ALGO_VERSION } from './version.js';

/** Доля `other:memes` из уже посчитанной в базе колонки other_kinds. */
export function otherMemesShareOf(row) {
	const list = jsonOrDefault(row?.other_kinds, []);

	if (!Array.isArray(list)) {
		return 0;
	}

	const hit = list.find(item => item?.key === 'memes');
	return hit ? Math.max(0, Math.min(1, Number(hit.share) || 0)) : 0;
}

/** Максимальный риск тем пака по сохранённому JSON `packages.rounds`. */
function roundsMaxRisk(roundsRaw) {
	const rounds = jsonOrDefault(roundsRaw, []);
	let best = 0;

	for (const round of Array.isArray(rounds) ? rounds : []) {
		for (const theme of Array.isArray(round?.themes) ? round.themes : []) {
			const name = typeof theme === 'string' ? theme : String(theme?.name ?? '');
			const r = classifyThemeRisk(round?.name ?? '', name);

			if (r > best) {
				best = r;
			}

			if (best >= 3) {
				return 3;
			}
		}
	}

	return best;
}

/** Извлечь версию первого прохода из summary (для старых записей без поля = 1). */
function firstPassVersionOf(modRow) {
	const summary = jsonOrDefault(modRow?.summary, null);
	if (summary && Number.isFinite(Number(summary.firstPassVer))) {
		return Number(summary.firstPassVer);
	}
	return Number(modRow?.algo_ver) >= 1 ? 1 : 0;
}

/**
 * Проверить, актуален ли уже сохранённый приговор пака (можно ли пропустить без сети).
 *
 * Правила разделов 10.2–10.3:
 *   — перезалитый пак (file_ts > checked_at или recheck = 1) перепроверяется по content_key;
 *   — при росте ALGO_VERSION переспрашиваются review и находки, а чистые (`clean`) —
 *     только если сменился источник первого прохода (FIRST_PASS_VERSION) или передан recheckClean.
 */
export function isPackUpToDate(modRow, memeRow, {
	needMemes = true,
	memesOnly = false,
	force = false,
	fileTs = null,
	recheck = 0,
	recheckClean = false,
} = {}) {
	if (force) {
		return false;
	}

	if (memesOnly) {
		if (!memeRow || Number(memeRow.algo_ver) < MEME_ALGO_VERSION || memeRow.media_share == null) {
			return false;
		}
		if (Number(recheck) === 1) {
			return false;
		}
		if (fileTs && memeRow.checked_at && Number(fileTs) > Number(memeRow.checked_at)) {
			return false;
		}
		return true;
	}

	if (!modRow) {
		return false;
	}

	const finalStates = new Set(['clean', 'review', 'mature', 'prohibited']);

	if (!finalStates.has(modRow.state)) {
		return false;
	}

	// Файл пака перезалили или обход пометил recheck — надо сверить content_key (раздел 10.2)
	if (Number(recheck) === 1) {
		return false;
	}

	if (fileTs && modRow.checked_at && Number(fileTs) > Number(modRow.checked_at)) {
		return false;
	}

	if (Number(modRow.algo_ver) < ALGO_VERSION) {
		if (modRow.state !== 'clean') {
			return false;
		}
		if (recheckClean || firstPassVersionOf(modRow) < FIRST_PASS_VERSION) {
			return false;
		}
	} else if (modRow.state === 'clean' && firstPassVersionOf(modRow) < FIRST_PASS_VERSION) {
		return false;
	}

	if (needMemes) {
		if (!memeRow || Number(memeRow.algo_ver) < MEME_ALGO_VERSION || memeRow.media_share == null) {
			return false;
		}
	}

	return true;
}

/**
 * Собрать очередь паков на прогон.
 *
 * @param {ReturnType<import('./store.js').openModerationStore>} store
 * @param {{packIds?: number[]|null, limit?: number, force?: boolean, needMemes?: boolean, freshDays?: number}} [options]
 */
export function selectModerationQueue(store, {
	packIds = null,
	limit = 0,
	force = false,
	needMemes = true,
	memesOnly = false,
	order = 'default',
	freshDays = MOD_CONFIG.freshDays,
	recheckClean = false,
} = {}) {
	const db = new DatabaseSync(config.dbPath, { readOnly: true });

	try {
		const modMap = store.allPackModerations();
		const memeMap = store.allPackMemes();

		// В GitHub Actions moderation.db живёт на своей полке отдельно от VPS,
		// поэтому добираем уже готовые медиа-мемы из копии sibase.db, чтобы не
		// прогонять по второму кругу то, что VPS уже посчитал.
		try {
			for (const m of db.prepare(
				'SELECT pack_key, media_share, algo_ver, checked_at FROM pack_memes WHERE media_share IS NOT NULL',
			).all()) {
				const existing = memeMap.get(m.pack_key);
				if (!existing || existing.media_share == null || Number(m.checked_at || 0) > Number(existing.checked_at || 0)) {
					memeMap.set(m.pack_key, { ...(existing ?? {}), ...m });
				}
			}
		} catch {
			// Старая копия базы без таблицы pack_memes
		}

		if (Array.isArray(packIds) && packIds.length > 0) {
			const cleanIds = [...new Set(packIds.map(n => Math.trunc(Number(n))).filter(n => Number.isFinite(n) && n > 0))];

			if (cleanIds.length === 0) {
				return [];
			}

			const rows = db.prepare(`
				SELECT p.id, p.copy_of, p.source_key, p.name, p.file_name, p.url, p.size, p.obscene,
					p.vk_ts, p.file_ts, p.indexed_at, p.recheck, p.question_count, p.theme_count,
					p.primary_topic, p.other_kinds, p.rounds,
					COALESCE(s.started_games * 1.0 / MAX(COALESCE(p.stats_twins, 1), 1), -1) AS popular_games,
					COALESCE((SELECT MAX(ps.subscriptions) FROM pack_steam ps WHERE ps.target_package_id = p.id AND ps.state = 'ok'), 0) AS steam_subs
				FROM packages p
				LEFT JOIN stats s ON s.package_id = p.id
				WHERE p.id IN (${cleanIds.map(() => '?').join(',')})
			`).all(...cleanIds);

			const byId = new Map(rows.map(r => [r.id, r]));
			return cleanIds
				.map(id => byId.get(id))
				.filter(Boolean)
				.map(row => ({
					...row,
					packKey: packKey(row),
					otherMemesShare: otherMemesShareOf(row),
					existingMod: modMap.get(packKey(row)) ?? null,
					existingMeme: memeMap.get(packKey(row)) ?? null,
				}));
		}

		const rows = db.prepare(`
			SELECT p.id, p.copy_of, p.source_key, p.name, p.file_name, p.url, p.size, p.obscene,
				p.vk_ts, p.file_ts, p.indexed_at, p.recheck, p.question_count, p.theme_count,
				p.primary_topic, p.other_kinds, p.rounds,
				COALESCE(s.started_games * 1.0 / MAX(COALESCE(p.stats_twins, 1), 1), -1) AS popular_games,
				COALESCE((SELECT MAX(ps.subscriptions) FROM pack_steam ps WHERE ps.target_package_id = p.id AND ps.state = 'ok'), 0) AS steam_subs
			FROM packages p
			LEFT JOIN stats s ON s.package_id = p.id
			WHERE p.status = 'ok' AND p.copy_of IS NULL
			ORDER BY p.id DESC
		`).all();

		const now = Date.now();
		const freshCutoff = freshDays > 0 ? now - freshDays * 24 * 3600 * 1000 : Infinity;
		const effectiveOrder = order === 'popular' || (memesOnly && order === 'default') ? 'popular' : 'default';
		const queue = [];

		for (const row of rows) {
			const key = packKey(row);
			const mod = modMap.get(key) ?? null;
			const meme = memeMap.get(key) ?? null;

			// Зависший в checking меньше суток назад — не трогаем, может работать другой процесс
			if (!memesOnly && !force && mod?.state === 'checking' && now - Number(mod.checked_at || 0) < MOD_CONFIG.staleCheckingMs) {
				continue;
			}

			if (isPackUpToDate(mod, meme, {
				needMemes,
				memesOnly,
				force,
				fileTs: row.file_ts,
				recheck: row.recheck,
				recheckClean,
			})) {
				continue;
			}

			const seenTs = Math.max(Number(row.vk_ts || 0), Number(row.indexed_at || 0));
			const isFreshNew = !mod && seenTs >= freshCutoff;
			const isChanged = Boolean(
				mod && (
					Number(row.recheck) === 1
					|| (row.file_ts && mod.checked_at && Number(row.file_ts) > Number(mod.checked_at))
				),
			);
			const isAlgoRecheck = Boolean(mod && Number(mod.algo_ver) < ALGO_VERSION && mod.state !== 'clean');
			const themeRisk = effectiveOrder === 'popular' ? 0 : roundsMaxRisk(row.rounds);
			let priority = 1;
			if (isFreshNew || isChanged) priority = 4;
			else if (themeRisk >= 3 || isAlgoRecheck) priority = 3;
			else if (Number(row.obscene) === 1) priority = 2;

			queue.push({
				...row,
				packKey: key,
				otherMemesShare: otherMemesShareOf(row),
				existingMod: mod,
				existingMeme: meme,
				themeRisk,
				priority,
			});
		}

		if (effectiveOrder === 'popular') {
			queue.sort((a, b) => (Number(b.popular_games) - Number(a.popular_games))
				|| (Number(b.steam_subs) - Number(a.steam_subs))
				|| (b.id - a.id));
		} else {
			queue.sort((a, b) => (b.priority - a.priority) || ((b.themeRisk || 0) - (a.themeRisk || 0)) || (b.id - a.id));
		}
		return limit > 0 ? queue.slice(0, limit) : queue;
	} finally {
		db.close();
	}
}
