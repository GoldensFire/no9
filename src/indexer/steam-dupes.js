// Дубликаты в Мастерской Steam от одного аккаунта (creator_id).
//
// Покрывает оба слоя засорения Мастерской (см. steam-moderation-plan.md, раздел 3):
//   1. exact        — уже склеенные copies.js (один target_package_id), побайтовые (sha1)
//                     или >= 95% пересечения вопросов от одного creator_id;
//   2. near         — несклеенные почти-дубли (status = 'ok' у обоих): >= 10 общих редких
//                     вопросов, похожее название (после снятия суффиксов версий v2/2.0/фикс)
//                     и minOverlap >= 55% (или Jaccard >= 45%);
//   3. near_renamed — переименованные почти-дубли одного аккаунта: >= 10 общих редких
//                     вопросов, minOverlap >= 80% и Jaccard >= 65%.
//
// Все совпадения внутри одного creator_id объединяются в связные группы (DSU),
// и в каждой группе помечается рекомендуемый к сохранению элемент (keep = 1).
// Результат пишется в таблицу pack_steam_dupes, которая уезжает в D1 через export-d1.js.

import { db } from '../db.js';
import { decodePrints } from '../plagiarism.js';
import { say } from './progress.js';

/** Сколько разных владельцев делает вопрос «фольклором» (не участвует в поиске дублей). */
const FOLKLORE_OWNERS = 5;

/** Пороги почти-дубликатов одного аккаунта (утверждены в разделе 9.3 плана). */
const MIN_COMMON_QUESTIONS = 10;
const EXACT_OVERLAP_MIN = 0.95;
const NEAR_NAME_SIM_MIN = 0.65;
const NEAR_MIN_OVERLAP = 0.55;
const NEAR_JACCARD_MIN = 0.45;
const RENAMED_MIN_OVERLAP = 0.80;
const RENAMED_JACCARD_MIN = 0.65;

const TEMPLATE_NAMES = new Set([
	'',
	'вопросы sigame',
	'свояк',
	'мой пак',
	'своя игра',
	'sigame',
	'пак',
	'новый пак',
	'без названия',
	'солянка',
]);

const CYR_TO_LAT = {
	а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y',
	к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u',
	ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '',
	э: 'e', ю: 'yu', я: 'ya',
};

const normLabel = text => String(text ?? '')
	.toLowerCase()
	.replace(/ё/g, 'е')
	.replace(/[^\p{L}\p{N}]+/gu, ' ')
	.trim();

/**
 * Снять с названия служебные хвосты версий и перезаливов:
 * «Пакет из пятерочки 5.0 (фикс)» → «пакет из пятерочки».
 *
 * Применяется только в паре с порогом по отпечаткам вопросов (>= 10 вопр., >= 55%),
 * поэтому разные выпуски серии («Солянка #1» и «Солянка #2») с 0–3% общих вопросов
 * никогда не склеиваются.
 */
function stripVersionLabel(text) {
	let s = String(text ?? '')
		.toLowerCase()
		.replace(/ё/g, 'е')
		.replace(/\.siq$/i, '')
		// Скобочные пометки версий и фиксов в конце или середине
		.replace(/[([](?:v\.?\s*\d+(?:\.\d+)*|ver\.?\s*\d+(?:\.\d+)*|\d+(?:\.\d+)+|fix|fixed|фикс|upd|update|апдейт|new|новый|final|финал|перезалив|reupload|remaster|remastered|beta|alpha|test|тест|испр\w*|правка|edit\w*|v\d+|#\d+|№\d+|\d+)[)\]]/giu, ' ')
		// Версии с точкой («2.0», «v1.3», «версия 2»)
		.replace(/\b(?:ver(?:sion)?|версия|вер|v)\.?\s*\d+(?:\.\d+)*\b/giu, ' ')
		.replace(/\b\d+\.\d+(?:\.\d+)*\b/gu, ' ')
		// Служебные слова-хвосты перезаливов
		.replace(/\b(?:fix|fixed|фикс|пофикшен\w*|upd|update|апдейт|обнов\w*|new|новый|новая|новое|final|финал\w*|перезалив|reupload|remaster(?:ed)?|ремастер|beta|alpha|тест|test|исправлен\w*|правка|edited|edit|part|pt|часть|выпуск)\b/giu, ' ')
		.replace(/[^\p{L}\p{N}]+/gu, ' ')
		.trim();

	// Одиночный хвостовой номер выпуска/версии («пак 2», «пак 3») — только если до него есть текст
	const withoutTailNum = s.replace(/\s+\d+$/, '').trim();

	if (withoutTailNum.length >= 3) {
		s = withoutTailNum;
	}

	return s;
}

const translitLabel = text => text.replace(/[а-я]/g, ch => CYR_TO_LAT[ch] ?? ch);

function trigramDice(a, b) {
	if (!a || !b) {
		return 0;
	}

	if (a === b) {
		return 1;
	}

	const grams = s => {
		const out = new Set();

		for (let i = 0; i <= s.length - 3; i++) {
			out.add(s.slice(i, i + 3));
		}

		return out;
	};

	const ga = grams(a);
	const gb = grams(b);

	if (ga.size === 0 || gb.size === 0) {
		return 0;
	}

	let common = 0;

	for (const g of ga) {
		if (gb.has(g)) {
			common++;
		}
	}

	return (2 * common) / (ga.size + gb.size);
}

function tokenJaccard(a, b) {
	const ta = new Set(a.split(' ').filter(Boolean));
	const tb = new Set(b.split(' ').filter(Boolean));

	if (ta.size === 0 || tb.size === 0) {
		return 0;
	}

	let common = 0;

	for (const token of ta) {
		if (tb.has(token)) {
			common++;
		}
	}

	return common / (ta.size + tb.size - common);
}

function strippedSimilarity(rawA, rawB) {
	const a = stripVersionLabel(rawA);
	const b = stripVersionLabel(rawB);

	if (!a || !b) {
		return 0;
	}

	if (a === b) {
		return TEMPLATE_NAMES.has(a) ? 0.5 : 1;
	}

	const ta = translitLabel(a);
	const tb = translitLabel(b);

	if (ta === tb) {
		return TEMPLATE_NAMES.has(a) ? 0.5 : 1;
	}

	let score = Math.max(
		trigramDice(a, b),
		trigramDice(ta, tb),
		tokenJaccard(a, b),
		tokenJaccard(ta, tb),
	);

	// Префиксное совпадение нешаблонного названия («Своя Игра АПЛ» и «Своя Игра АПЛ со второго раунда»)
	const [short, long] = a.length <= b.length ? [a, b] : [b, a];

	if (short.length >= 4 && !TEMPLATE_NAMES.has(short)) {
		if (long.startsWith(`${short} `) || long.endsWith(` ${short}`) || long.includes(` ${short} `)) {
			score = Math.max(score, 0.85);
		}
	}

	return score;
}

function bestNameSimilarity(a, b) {
	const namesA = [a.name, a.title].filter(Boolean);
	const namesB = [b.name, b.title].filter(Boolean);
	let best = 0;

	for (const left of namesA) {
		for (const right of namesB) {
			best = Math.max(best, strippedSimilarity(left, right));
		}
	}

	return best;
}

function countCommon(setA, setB) {
	const [small, big] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
	let common = 0;

	for (const fp of small) {
		if (big.has(fp)) {
			common++;
		}
	}

	return common;
}

class Dsu {
	constructor(size) {
		this.parent = Array.from({ length: size }, (_, i) => i);
	}

	find(x) {
		while (this.parent[x] !== x) {
			this.parent[x] = this.parent[this.parent[x]];
			x = this.parent[x];
		}

		return x;
	}

	union(a, b) {
		const ra = this.find(a);
		const rb = this.find(b);

		if (ra !== rb) {
			this.parent[rb] = ra;
		}
	}
}

/** Приоритет классификации дубля: точная копия сильнее почти-дубля. */
const KIND_RANK = { exact: 3, near: 2, near_renamed: 1 };

/**
 * Сравнить два живых Steam-пака одного creator_id.
 * Возвращает `{ kind, common, overlapShare, nameSim }` или `null`, если это не дубли.
 */
function classifyPair(a, b) {
	const nameSim = bestNameSimilarity(a, b);
	const sameVersion = a.printsVersion === b.printsVersion && a.rarePrints.size > 0 && b.rarePrints.size > 0;
	const common = sameVersion ? countCommon(a.rarePrints, b.rarePrints) : 0;
	const minSize = sameVersion ? Math.min(a.rarePrints.size, b.rarePrints.size) : 0;
	const maxSize = sameVersion ? Math.max(a.rarePrints.size, b.rarePrints.size) : 0;
	const minOverlap = minSize > 0 ? common / minSize : 0;
	const maxOverlap = maxSize > 0 ? common / maxSize : 0;
	const jaccard = sameVersion && (a.rarePrints.size + b.rarePrints.size - common) > 0
		? common / (a.rarePrints.size + b.rarePrints.size - common)
		: 0;

	// Слой А: уже склеены copies.js, совпадает SHA-1 или >= 95% пересечения вопросов
	if (a.targetPackageId === b.targetPackageId
		|| (a.sha1 !== '' && a.sha1 === b.sha1)
		|| (sameVersion && maxSize > 0 && maxOverlap >= EXACT_OVERLAP_MIN && (common >= 5 || maxSize < 5))) {
		return {
			kind: 'exact',
			common: sameVersion ? common : Math.min(a.questionCount || 0, b.questionCount || 0),
			overlapShare: sameVersion && minSize > 0 ? minOverlap : 1,
			nameSim,
		};
	}

	if (!sameVersion || common < MIN_COMMON_QUESTIONS) {
		return null;
	}

	// Слой Б (правило А): похожее название + >= 55% меньшего или Jaccard >= 45%
	if (nameSim >= NEAR_NAME_SIM_MIN && (minOverlap >= NEAR_MIN_OVERLAP || jaccard >= NEAR_JACCARD_MIN)) {
		return {
			kind: 'near',
			common,
			overlapShare: minOverlap,
			nameSim,
		};
	}

	// Слой Б (правило Б): переименованный почти-дубль — >= 80% меньшего и Jaccard >= 65%
	if (minOverlap >= RENAMED_MIN_OVERLAP && jaccard >= RENAMED_JACCARD_MIN) {
		return {
			kind: 'near_renamed',
			common,
			overlapShare: minOverlap,
			nameSim,
		};
	}

	return null;
}

/**
 * Какой элемент группы рекомендовать оставить (keep = 1).
 *
 * Приоритет:
 *   1. Зеркало живого ВК-пака (is_primary = 1);
 *   2. Явный лидер по подпискам (>= 20 и максимум в группе) при актуальном составе (>= 70% от макс. вопросов);
 *   3. Живой выживший status = 'ok' поверх status = 'copy';
 *   4. Самый свежий по updated_at / created_at, затем больше подписок.
 */
function pickKeeper(group) {
	const maxQ = Math.max(...group.map(item => item.questionCount || 0), 1);
	const maxSubs = Math.max(...group.map(item => item.subscriptions || 0), 0);

	return group.slice().sort((a, b) => {
		const aVk = a.targetUrl !== '' && a.targetStatus === 'ok' ? 1 : 0;
		const bVk = b.targetUrl !== '' && b.targetStatus === 'ok' ? 1 : 0;

		if (aVk !== bVk) {
			return bVk - aVk;
		}

		if (aVk && a.isPrimary !== b.isPrimary) {
			return b.isPrimary - a.isPrimary;
		}

		const aLeader = maxSubs >= 20 && a.subscriptions === maxSubs && (a.questionCount || 0) >= maxQ * 0.7 ? 1 : 0;
		const bLeader = maxSubs >= 20 && b.subscriptions === maxSubs && (b.questionCount || 0) >= maxQ * 0.7 ? 1 : 0;

		if (aLeader !== bLeader) {
			return bLeader - aLeader;
		}

		const aOk = a.status === 'ok' ? 1 : 0;
		const bOk = b.status === 'ok' ? 1 : 0;

		if (aOk !== bOk) {
			return bOk - aOk;
		}

		const aTs = a.updatedAt || a.createdAt || 0;
		const bTs = b.updatedAt || b.createdAt || 0;

		if (aTs !== bTs) {
			return bTs - aTs;
		}

		if (a.subscriptions !== b.subscriptions) {
			return b.subscriptions - a.subscriptions;
		}

		return b.packageId - a.packageId;
	})[0];
}

const round3 = value => Math.round(value * 1000) / 1000;

/**
 * Пересчитать таблицу pack_steam_dupes целиком по текущему состоянию базы.
 * Сети не касается; на 5+ тыс. элементов Мастерской отрабатывает за <1 секунду.
 */
export function markSteamDupes() {
	const rows = db.prepare(`
		SELECT ps.package_id, ps.steam_id, ps.target_package_id, ps.sha1, ps.creator_id,
			ps.title, ps.subscriptions, ps.created_at, ps.updated_at, ps.is_primary,
			p.name, p.file_name, p.status, p.url, p.question_count, p.vk_ts,
			t.url AS target_url, t.status AS target_status,
			q.prints, COALESCE(q.version, 1) AS prints_version
		FROM pack_steam ps
		JOIN packages p ON p.id = ps.package_id
		LEFT JOIN packages t ON t.id = ps.target_package_id
		LEFT JOIN pack_prints q ON q.package_id = ps.package_id
		WHERE ps.state = 'ok'
			AND ps.creator_id IS NOT NULL AND ps.creator_id <> ''
			AND p.status IN ('ok', 'copy')
		ORDER BY ps.creator_id, ps.package_id
	`).all();

	const byCreator = new Map();

	for (const row of rows) {
		const list = byCreator.get(row.creator_id);

		if (list) {
			list.push(row);
		} else {
			byCreator.set(row.creator_id, [row]);
		}
	}

	// Отсеиваем аккаунты с одним живым паком — дублей внутри них быть не может
	const multiCreators = [];
	const watchedPrints = new Set();

	for (const [creatorId, list] of byCreator) {
		if (list.length < 2) {
			continue;
		}

		const items = list.map(row => {
			const prints = new Set(decodePrints(row.prints, row.prints_version).byPrint.keys());

			for (const fp of prints) {
				watchedPrints.add(fp);
			}

			return {
				packageId: row.package_id,
				steamId: String(row.steam_id),
				targetPackageId: row.target_package_id,
				sha1: row.sha1 ?? '',
				creatorId,
				name: row.name ?? row.file_name ?? '',
				title: row.title ?? '',
				status: row.status,
				url: row.url ?? '',
				targetUrl: row.target_url ?? '',
				targetStatus: row.target_status ?? '',
				isPrimary: row.is_primary === 1 ? 1 : 0,
				subscriptions: row.subscriptions ?? 0,
				questionCount: row.question_count ?? 0,
				createdAt: row.created_at ?? row.vk_ts ?? 0,
				updatedAt: row.updated_at ?? row.created_at ?? row.vk_ts ?? 0,
				printsVersion: row.prints_version,
				prints,
				rarePrints: prints,
			};
		});

		multiCreators.push({ creatorId, items });
	}

	// Считаем фольклор по разным владельцам среди всех живых ok-паков базы:
	// собственные 5 перезаливов одного creator_id дают df = 1 и не отфильтровываются
	const folklore = new Set();

	if (watchedPrints.size > 0) {
		const ownersByPrint = new Map();
		const allOk = db.prepare(`
			SELECT p.id, p.vk_author_url, p.authors_key, ps.creator_id,
				q.prints, COALESCE(q.version, 1) AS prints_version
			FROM pack_prints q
			JOIN packages p ON p.id = q.package_id
			LEFT JOIN pack_steam ps ON ps.package_id = p.id
			WHERE p.status = 'ok'
		`);

		for (const row of allOk.iterate()) {
			const owner = row.creator_id
				? `s:${row.creator_id}`
				: (row.vk_author_url ? `v:${row.vk_author_url}` : (row.authors_key ? `a:${row.authors_key}` : `p:${row.id}`));

			for (const fp of decodePrints(row.prints, row.prints_version).byPrint.keys()) {
				if (!watchedPrints.has(fp) || folklore.has(fp)) {
					continue;
				}

				let owners = ownersByPrint.get(fp);

				if (!owners) {
					owners = new Set();
					ownersByPrint.set(fp, owners);
				}

				owners.add(owner);

				if (owners.size >= FOLKLORE_OWNERS) {
					folklore.add(fp);
					ownersByPrint.delete(fp);
				}
			}
		}

		for (const { items } of multiCreators) {
			for (const item of items) {
				if (item.prints.size === 0) {
					continue;
				}

				const rare = new Set();

				for (const fp of item.prints) {
					if (!folklore.has(fp)) {
						rare.add(fp);
					}
				}

				item.rarePrints = rare;
			}
		}
	}

	const output = [];
	let groupCount = 0;
	let exactGroups = 0;
	let nearGroups = 0;
	let renamedGroups = 0;
	const affectedCreators = new Set();

	for (const { creatorId, items } of multiCreators) {
		const dsu = new Dsu(items.length);
		const edges = new Map();

		for (let i = 0; i < items.length; i++) {
			for (let j = i + 1; j < items.length; j++) {
				const match = classifyPair(items[i], items[j]);

				if (!match) {
					continue;
				}

				dsu.union(i, j);
				edges.set(`${i}:${j}`, match);
			}
		}

		const components = new Map();

		for (let i = 0; i < items.length; i++) {
			const root = dsu.find(i);
			const list = components.get(root);

			if (list) {
				list.push(i);
			} else {
				components.set(root, [i]);
			}
		}

		for (const indices of components.values()) {
			if (indices.length < 2) {
				continue;
			}

			const group = indices.map(i => items[i]);
			const keeper = pickKeeper(group);
			const keeperIdx = indices.find(i => items[i].packageId === keeper.packageId);

			groupCount++;
			affectedCreators.add(creatorId);

			// Классификация каждого элемента относительно рекомендуемого (keeper)
			const itemKinds = new Map();
			let groupKind = 'near_renamed';
			let hasExact = false;
			let hasNear = false;

			for (const idx of indices) {
				if (idx === keeperIdx) {
					continue;
				}

				const lo = Math.min(idx, keeperIdx);
				const hi = Math.max(idx, keeperIdx);
				let match = edges.get(`${lo}:${hi}`) ?? classifyPair(items[idx], keeper);

				// Если связь транзитивная через промежуточный пак, считаем метрики к keeper напрямую
				// и берём сильнейший вид ребра, которым элемент попал в группу
				if (!match) {
					let bestEdgeKind = 'near_renamed';

					for (const other of indices) {
						if (other === idx) {
							continue;
						}

						const edge = edges.get(`${Math.min(idx, other)}:${Math.max(idx, other)}`);

						if (edge && KIND_RANK[edge.kind] > KIND_RANK[bestEdgeKind]) {
							bestEdgeKind = edge.kind;
						}
					}

					const sameVersion = items[idx].printsVersion === keeper.printsVersion
						&& items[idx].rarePrints.size > 0 && keeper.rarePrints.size > 0;
					const common = sameVersion ? countCommon(items[idx].rarePrints, keeper.rarePrints) : 0;
					const minSize = sameVersion ? Math.min(items[idx].rarePrints.size, keeper.rarePrints.size) : 0;

					match = {
						kind: bestEdgeKind,
						common,
						overlapShare: minSize > 0 ? common / minSize : 0,
						nameSim: bestNameSimilarity(items[idx], keeper),
					};
				}

				itemKinds.set(idx, match);

				if (match.kind === 'exact') {
					hasExact = true;
				} else if (match.kind === 'near') {
					hasNear = true;
				}
			}

			if (hasExact) {
				groupKind = 'exact';
				exactGroups++;
			} else if (hasNear) {
				groupKind = 'near';
				nearGroups++;
			} else {
				renamedGroups++;
			}

			for (const idx of indices) {
				const item = items[idx];
				const isKeep = idx === keeperIdx;
				const info = isKeep ? null : itemKinds.get(idx);

				output.push({
					package_id: item.packageId,
					group_id: keeper.packageId,
					creator_id: creatorId,
					kind: isKeep ? groupKind : info.kind,
					group_size: group.length,
					keep: isKeep ? 1 : 0,
					overlap_q: isKeep ? (item.questionCount || null) : info.common,
					overlap_share: isKeep ? 1 : round3(info.overlapShare),
					name_sim: isKeep ? 1 : round3(info.nameSim),
				});
			}
		}
	}

	const insert = db.prepare(`
		INSERT INTO pack_steam_dupes
			(package_id, group_id, creator_id, kind, group_size, keep, overlap_q, overlap_share, name_sim)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	`);

	db.exec('BEGIN');

	try {
		db.exec('DELETE FROM pack_steam_dupes');

		for (const row of output) {
			insert.run(
				row.package_id,
				row.group_id,
				row.creator_id,
				row.kind,
				row.group_size,
				row.keep,
				row.overlap_q,
				row.overlap_share,
				row.name_sim,
			);
		}

		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}

	say(
		'copies',
		`Steam-дубликаты (1 аккаунт): ${groupCount} групп, ${output.length} айтемов у ${affectedCreators.size} аккаунтов`
		+ ` (exact: ${exactGroups}, near: ${nearGroups}, renamed: ${renamedGroups}).`,
	);

	return { groups: groupCount, items: output.length, creators: affectedCreators.size };
}
