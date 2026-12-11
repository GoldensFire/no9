// Одноразовое обновление русских имён `packages.vk_author` через VK API `users.get` (lang=ru).
//
// Раньше `callVk()` в `src/vkapi.js` ходил в ВК без `lang: 'ru'`, поэтому 97,9%
// имён ВК в базе записаны латинским транслитом (`Stanislav Bonanchik`, `Evgeny Novikov`).
//
// По умолчанию обновляет только ветки с системными заглушками, голыми личными
// именами и разделёнными тёзками (~1–2 пакетных вызова `users.get`, минимальный
// дифф при следующей выкладке D1). С ключом `--all` обновляет все латинские
// `vk_author` в базе; с ключом `--dry-run` только показывает, что изменится.
//
// Запуск:
//   node scripts/backfill-vk-names.js [--all] [--dry-run]

import { db } from '../src/db.js';
import { fetchVkUsers, hasVkApi } from '../src/vkapi.js';
import {
	isCommonFirstName,
	isPlaceholderAuthor,
	isSplitCanonKey,
} from '../src/author-disambig.js';

const args = new Set(process.argv.slice(2));
const allMode = args.has('--all');
const dryRun = args.has('--dry-run');

const isLatinOnly = text => /[A-Za-z]/.test(text) && !/[А-Яа-яЁё]/.test(text);
const extractVkId = url => /^https:\/\/vk\.com\/id(\d+)$/.exec(String(url ?? '').trim())?.[1] ?? null;

async function main() {
	if (!hasVkApi()) {
		console.error('Нет ключа VK API (data/vk-token.txt или VK_TOKEN).');
		process.exit(1);
	}

	const rows = db.prepare(`
		SELECT p.id, p.vk_author_url, p.vk_author, a.author_key, a.canon_key
		FROM packages p
		LEFT JOIN pack_authors a ON a.package_id = p.id
		WHERE p.vk_author_url LIKE 'https://vk.com/id%'
			AND TRIM(COALESCE(p.vk_author, '')) <> ''
	`).all();

	/** vkId -> { url, currentNames: Set<string> } */
	const targets = new Map();

	for (const row of rows) {
		const vkId = extractVkId(row.vk_author_url);

		if (!vkId || !isLatinOnly(row.vk_author ?? '')) {
			continue;
		}

		if (!allMode) {
			const relevant = isPlaceholderAuthor(row.author_key)
				|| isCommonFirstName(row.author_key)
				|| isSplitCanonKey(row.canon_key);

			if (!relevant) {
				continue;
			}
		}

		let entry = targets.get(vkId);

		if (!entry) {
			entry = { url: row.vk_author_url.trim(), currentNames: new Set(), packageIds: new Set() };
			targets.set(vkId, entry);
		}

		entry.currentNames.add(String(row.vk_author).trim());
		entry.packageIds.add(row.id);
	}

	// Добираем все остальные паки тех же ВК-аккаунтов, чтобы имя vk_author
	// оставалось единым на всех строках аккаунта
	if (targets.size > 0) {
		const urlToEntry = new Map([...targets.values()].map(entry => [entry.url, entry]));

		for (const row of rows) {
			const entry = urlToEntry.get(String(row.vk_author_url ?? '').trim());

			if (entry) {
				entry.packageIds.add(row.id);
			}
		}
	}

	const ids = [...targets.keys()];
	console.log(`Найдено ВК-аккаунтов с латинским vk_author (${allMode ? 'вся база' : 'заглушки, личные имена и тёзки'}): ${ids.length}`);

	if (ids.length === 0) {
		return;
	}

	const russianNames = await fetchVkUsers(ids);
	console.log(`Получено имён от VK API (lang=ru): ${russianNames.size}`);

	let accountsChanged = 0;
	let rowsChanged = 0;
	const examples = [];

	const updateById = db.prepare(`
		UPDATE packages SET vk_author = ?
		WHERE id = ? AND vk_author IS NOT ?
	`);

	if (!dryRun) {
		db.exec('BEGIN');
	}

	try {
		for (const [vkId, entry] of targets) {
			const fresh = russianNames.get(vkId);

			if (!fresh) {
				continue;
			}

			// Если в ВК имя само по себе латиницей и не изменилось — пропускаем
			if (entry.currentNames.size === 1 && entry.currentNames.has(fresh)) {
				continue;
			}

			accountsChanged++;

			if (examples.length < 15) {
				examples.push(`id${vkId}: ${[...entry.currentNames].join(' / ')} → ${fresh}`);
			}

			if (!dryRun) {
				for (const packageId of entry.packageIds) {
					rowsChanged += updateById.run(fresh, packageId, fresh).changes;
				}
			}
		}

		if (!dryRun) {
			db.exec('COMMIT');
		}
	} catch (error) {
		if (!dryRun) {
			db.exec('ROLLBACK');
		}

		throw error;
	}

	console.log(`${dryRun ? '[dry-run] ' : ''}Аккаунтов к обновлению: ${accountsChanged}${dryRun ? '' : `, строк packages обновлено: ${rowsChanged}`}`);

	if (examples.length > 0) {
		console.log('Примеры:');

		for (const line of examples) {
			console.log(`  ${line}`);
		}
	}
}

await main();
