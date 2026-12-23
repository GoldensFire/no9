// Read-only загрузка контекста паков из `data/sibase.db` для аудита плагиата (шаг М5):
// метаданные паков (`toPackMeta`), связки ВК ↔ Steam, ручные связки и иммунитет
// владельца (без записи в `sibase.db` и без захвата её на блокировку).
//
// Использует ровно те же правила старшинства (`earlier`), авторства (`samePerson`),
// окна неизвестности (`inTheDark`) и иммунитета, что и `src/indexer/plagiarism.js`.
// Только Node (в cf/src/** не импортируется).

import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import { buildAuthorKey, jsonOrDefault } from '../keys.js';
import { toPackMeta } from '../plagiarism.js';
import { pullPlagiarismImmunity, readPlagiarismImmunity } from '../../scripts/deploy/immunity.js';
import { pullSteamAuthorLinks, readSteamAuthorLinks } from '../../scripts/deploy/steam-mod.js';

function resolveImmunePackIds(db, immunity, vkToSteam) {
	const ids = new Set();

	if (!immunity?.enabled) {
		return ids;
	}

	const vkIds = immunity.vkIds ?? [];
	const steamIds = immunity.steamIds ?? [];
	const authorKeys = immunity.authorKeys ?? [];
	const steamCreators = new Set(steamIds);

	if (vkIds.length > 0) {
		const places = vkIds.map(() => '?').join(', ');
		const vkUrls = vkIds.map(id => `https://vk.com/id${id}`);

		for (const row of db.prepare(`SELECT DISTINCT package_id AS id FROM pack_authors WHERE canon_account IN (${places})`).all(...vkIds)) {
			ids.add(row.id);
		}

		for (const row of db.prepare(`SELECT id FROM packages WHERE status = 'ok' AND TRIM(vk_author_url) IN (${places})`).all(...vkUrls)) {
			ids.add(row.id);
		}

		for (const url of vkUrls) {
			for (const creatorId of vkToSteam.get(url) ?? []) {
				steamCreators.add(creatorId);
			}
		}
	}

	if (steamIds.length > 0) {
		const places = steamIds.map(() => '?').join(', ');

		for (const row of db.prepare(`SELECT DISTINCT package_id AS id FROM pack_authors WHERE canon_steam IN (${places})`).all(...steamIds)) {
			ids.add(row.id);
		}
	}

	if (steamCreators.size > 0) {
		const creatorList = [...steamCreators];
		const creatorPlaces = creatorList.map(() => '?').join(', ');

		for (const row of db.prepare(`
			SELECT DISTINCT target_package_id AS id FROM pack_steam
			WHERE state = 'ok' AND creator_id IN (${creatorPlaces})
		`).all(...creatorList)) {
			ids.add(row.id);
		}
	}

	if (authorKeys.length > 0) {
		const places = authorKeys.map(() => '?').join(', ');

		for (const row of db.prepare(`
			SELECT DISTINCT package_id AS id FROM pack_authors
			WHERE author_key IN (${places})
				OR canon_key IN (SELECT canon_key FROM pack_authors WHERE author_key IN (${places}))
		`).all(...authorKeys, ...authorKeys)) {
			ids.add(row.id);
		}
	}

	return ids;
}

/**
 * Прочитать названия тем пака из `packages.rounds` в виде Map<`${round}:${theme}`, string>.
 */
function parseThemeNames(roundsRaw) {
	const rounds = jsonOrDefault(roundsRaw, []);
	const map = new Map();

	if (!Array.isArray(rounds)) {
		return map;
	}

	rounds.forEach((round, roundIndex) => {
		const themes = Array.isArray(round?.themes) ? round.themes : [];
		themes.forEach((theme, themeIndex) => {
			const name = typeof theme === 'string' ? theme : String(theme?.name ?? '');
			if (name) {
				map.set(`${roundIndex}:${themeIndex}`, name);
			}
		});
	});

	return map;
}

/**
 * Загрузить метаданные паков (`Map<packId, meta>`) для заданных ID (или всех живых паков).
 *
 * Возвращает:
 *   - `metas`: Map<number, object> — объекты для `earlier` / `samePerson` / `inTheDark`,
 *     плюс `exactDonors: Set<number>`, `themeNames: Map<string, string>`, `questionCount: number`.
 *   - `immuneIds`: Set<number>
 */
export async function loadAuditPackMetas({ packIds = null, pullRemote = false } = {}) {
	const db = new DatabaseSync(config.dbPath, { readOnly: true });

	try {
		const bridgeRows = db.prepare(`
			SELECT DISTINCT TRIM(p.vk_author_url) AS vk_url, TRIM(ps.creator_id) AS creator_id
			FROM pack_steam ps
			JOIN packages p ON p.id = ps.target_package_id
			WHERE ps.state = 'ok' AND p.status IN ('ok', 'staged')
				AND p.vk_author_url IS NOT NULL AND TRIM(p.vk_author_url) <> ''
				AND ps.creator_id IS NOT NULL AND TRIM(ps.creator_id) <> ''
		`).all();

		const creatorToVk = new Map();

		for (const row of bridgeRows) {
			const set = creatorToVk.get(row.creator_id) ?? new Set();
			set.add(row.vk_url);
			creatorToVk.set(row.creator_id, set);
		}

		const vkToSteam = new Map();

		for (const [creatorId, vkUrls] of creatorToVk) {
			if (vkUrls.size !== 1) continue;
			const [vkUrl] = vkUrls;
			const set = vkToSteam.get(vkUrl) ?? new Set();
			set.add(creatorId);
			vkToSteam.set(vkUrl, set);
		}

		const manualLinks = pullRemote ? await pullSteamAuthorLinks() : readSteamAuthorLinks();
		const steamAuthorLinks = new Map();

		for (const link of manualLinks) {
			if (!link.creatorId || !link.targetValue) continue;

			if (link.targetKind === 'vk_url') {
				const set = vkToSteam.get(link.targetValue) ?? new Set();
				set.add(link.creatorId);
				vkToSteam.set(link.targetValue, set);
			} else {
				const key = link.targetKind === 'canon_key' ? link.targetValue : buildAuthorKey(link.targetValue);
				if (key) {
					const set = steamAuthorLinks.get(link.creatorId) ?? new Set();
					set.add(key);
					steamAuthorLinks.set(link.creatorId, set);
				}
			}
		}

		const immunity = pullRemote ? await pullPlagiarismImmunity() : readPlagiarismImmunity();
		const immuneIds = resolveImmunePackIds(db, immunity, vkToSteam);

		const cleanIds = Array.isArray(packIds) && packIds.length > 0
			? [...new Set(packIds.map(n => Math.trunc(Number(n))).filter(n => Number.isFinite(n) && n > 0))]
			: null;

		const whereSql = cleanIds
			? `WHERE p.id IN (${cleanIds.map(() => '?').join(',')})`
			: "WHERE p.status IN ('ok', 'staged') AND p.copy_of IS NULL";

		const rows = db.prepare(`
			SELECT p.id, p.name, p.file_name, p.source_key, p.url, p.size, p.status, p.copy_of,
				p.vk_ts, p.file_ts, p.vk_author, p.vk_author_url, p.authors_key,
				p.question_count, p.plagiarism_kind, p.plagiarism_sources, p.rounds,
				(SELECT MIN(ps.created_at) FROM pack_steam ps
					WHERE ps.target_package_id = p.id AND ps.state = 'ok' AND ps.created_at > 0) AS steam_created_at,
				(SELECT GROUP_CONCAT(DISTINCT ps.creator_id) FROM pack_steam ps
					WHERE ps.target_package_id = p.id AND ps.state = 'ok'
						AND ps.creator_id IS NOT NULL AND ps.creator_id <> '') AS steam_creators,
				(SELECT CASE WHEN COUNT(*) = 1 THEN MIN(pa.canon_key) END FROM pack_authors pa
					WHERE pa.package_id = p.id) AS canon_key
			FROM packages p
			${whereSql}
			ORDER BY p.id
		`).all(...(cleanIds ?? []));

		const metas = new Map();

		for (const row of rows) {
			const meta = toPackMeta(row, vkToSteam, immuneIds, steamAuthorLinks);
			const sources = jsonOrDefault(row.plagiarism_sources, []);
			const exactDonors = new Set(
				Array.isArray(sources) ? sources.map(s => Number(s?.id)).filter(Number.isFinite) : [],
			);
			metas.set(row.id, {
				...meta,
				sourceKey: row.source_key ?? '',
				urlPack: row.url ?? '',
				size: Number(row.size) || 0,
				fileName: row.file_name ?? '',
				questionCount: Number(row.question_count) || 0,
				plagiarismKind: row.plagiarism_kind ?? null,
				exactDonors,
				themeNames: parseThemeNames(row.rounds),
			});
		}

		return { metas, immuneIds };
	} finally {
		db.close();
	}
}
