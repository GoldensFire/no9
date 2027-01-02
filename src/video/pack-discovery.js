// Обратный поиск по уникальным названиям популярных паков (Pack-Driven Discovery):
//
// Зачем: на YouTube и VK Видео стримеры часто называют запись прямо именем пака
// («Пак мешанины №3 от Easy game guys», «Экстракт Культур», «Аниме пак №5 от GoldensFire»)
// без слов «Своя игра / SIGame». Обычный поиск по sigame такие ролики никогда не видит.
//
// Как работает:
//   1. Берёт Топ-500 самых популярных паков библиотеки (приоритет — пакам с 0 стримами),
//      чьё название уникально и достаточно длинно (>= 10 знаков, не общеупотребимое слово);
//   2. Ежедневно прогоняет порцию (15–20 названий) через бесплатный InnerTube search (YouTube)
//      и/или VK Видео (catalog.getVideoSearch) с проверкой совпадения названия пака в заголовке;
//   3. Найденные неизвестные видео кладёт в очереди tg_queue_youtube / tg_queue_vkvideo с
//      sigameHint: true (чтобы сканеры смотрели их с requireTitleMatch = false).

import { askRows } from '../../scripts/deploy/d1.js';
import { PACK_KEY_SQL } from '../keys.js';
import { norm } from '../twitch/text.js';
import { searchVideos as vkSearchVideos } from '../vkvideo/api.js';
import { shouldSkipVkVideo } from '../vkvideo/filter.js';
import { cleanVideoId, searchVideos as ytSearchVideos } from '../youtube/api.js';
import { shouldSkipPreview as shouldSkipYoutubePreview, shouldSkipVideo as shouldSkipYoutubeVideo } from '../youtube/plan.js';
import { knownYoutubeVideos } from '../youtube/store.js';
import { MIN_CONFIRMED_LENGTH_S } from './soft-filter.js';
import {
	enqueueTelegramVideos, ensureExtSchema, getKvJson, knownExtVideos, setKvJson,
} from './store.js';

const PACK_TTL_MS = 30 * 864e5;
const sleep = ms => new Promise(res => setTimeout(res, ms));

// Слишком общие названия паков (дадут сплошной мусор при поиске без "Своя игра")
const GENERIC_PACK_RE = /^(?:(?:мой|новый|первый|второй|третий|лучший|обычный|простой|большой|маленький|лёгкий|легкий|сложный|жёсткий|жесткий|изи|изичный|чилловый|рандомный|сборный|общий|обо\s+вс[её]м|сборная|мега|ультра|супер|мини|тест|тестовый|пробный|аниме|музыкальный|муз|кино|игровой|игро|мемный|мемо|мемы|фильмы|сериалы|игры|музыка|история|география|спорт|наука|своя\s+игра|sigame|сигейм|солянка|соляночка|мешанина|микс|пак|пакет|pack|для\s+друзей|для\s+компании|для\s+стрима|для\s+всех|для\s+вас|от\s+подписчиков|ч(?:асть)?|part|выпуск|сезон|vol|v|ver|версия|№|#|\d+|[.,!?\-—()[\]/])+|\s+)+$/i;

const GENERIC_QUERY_WORDS = new Set([
	'пак', 'пакет', 'pack', 'своя', 'игра', 'sigame', 'сигейм', 'солянка', 'для', 'всех',
	'друзей', 'часть', 'part', 'выпуск', 'версия', 'про', 'или', 'без', 'над', 'под', 'это',
	'его', 'она', 'они', 'вас', 'нас', 'мой', 'моя', 'мои', 'новый', 'новая', 'the', 'and', 'for',
]);

function cleanPackTitle(raw) {
	return String(raw || '')
		.replace(/\.siq$/i, '')
		.replace(/[«»"„“]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

/** Проверить, подходит ли название пака для обратного поиска по видеохостингам. */
export function isSearchablePackName(rawName) {
	const clean = cleanPackTitle(rawName);
	if (clean.length < 10 || clean.length > 90) return false;
	if (GENERIC_PACK_RE.test(clean)) return false;
	const tokens = norm(clean).split(' ').filter(w => w.length >= 3 && !GENERIC_QUERY_WORDS.has(w) && !/^\d+$/.test(w));
	// Нужны хотя бы 2 содержательных слова (или 1 длинное уникальное >= 7 знаков)
	return tokens.length >= 2 || tokens.some(w => w.length >= 7);
}

/** Проверить, что заголовок найденного видео действительно относится к этому паку (не левый фильм/песня). */
function titleMatchesPack(videoTitle, packName) {
	const vt = norm(videoTitle);
	if (!vt) return false;
	const pt = norm(packName);
	if (pt && vt.includes(pt)) return true;
	const words = pt.split(' ').filter(w => w.length >= 4 && !GENERIC_QUERY_WORDS.has(w));
	if (!words.length) return false;
	const hits = words.filter(w => vt.includes(w)).length;
	return hits >= Math.min(words.length, words.length >= 3 ? 2 : words.length);
}

/** Построить поисковый запрос для конкретного пака (добавляем «пак», если его нет в названии). */
function buildSearchQuery(packName) {
	const clean = cleanPackTitle(packName);
	if (/(?:пак|pack|сигейм|sigame|своя\s+игра|солянк)/i.test(clean)) {
		return clean;
	}
	return `${clean} пак`;
}

/** Загрузить Топ-N популярных паков с числом живых стримов (приоритет — 0 стримов). */
async function loadTopCandidatePacks(topLimit = 500) {
	const rows = await askRows(`SELECT p.id, p.name, ${PACK_KEY_SQL} AS pack_key,
		COALESCE(s.started_games, 0) AS started_games,
		(SELECT COUNT(*) FROM pack_streams ps WHERE ps.pack_key = ${PACK_KEY_SQL} AND ps.alive = 1) AS stream_count
		FROM packages p
		LEFT JOIN stats s ON s.package_id = p.id
		WHERE p.status = 'ok' AND p.copy_of IS NULL
		ORDER BY COALESCE(s.started_games, 0) DESC
		LIMIT ${Math.max(50, Math.min(2000, Math.trunc(topLimit) * 2))}`);

	// Считаем уникальность нормализованного названия среди топа
	const nameCounts = new Map();
	for (const r of rows) {
		const nk = norm(cleanPackTitle(r.name));
		if (!nk) continue;
		nameCounts.set(nk, (nameCounts.get(nk) || 0) + 1);
	}

	const out = [];
	const seenKeys = new Set();
	for (const r of rows) {
		const key = String(r.pack_key || '');
		if (!key || seenKeys.has(key)) continue;
		const clean = cleanPackTitle(r.name);
		if (!isSearchablePackName(clean)) continue;
		if ((nameCounts.get(norm(clean)) || 0) > 2) continue;
		seenKeys.add(key);
		out.push({
			id: Number(r.id),
			packKey: key,
			name: clean,
			startedGames: Number(r.started_games || 0),
			streamCount: Number(r.stream_count || 0),
		});
		if (out.length >= topLimit) break;
	}

	// Приоритет: сначала паки с 0 стримами (по популярности), затем с 1–2 стримами
	out.sort((a, b) => {
		const aZero = a.streamCount === 0 ? 0 : (a.streamCount <= 2 ? 1 : 2);
		const bZero = b.streamCount === 0 ? 0 : (b.streamCount <= 2 ? 1 : 2);
		return aZero - bZero || b.startedGames - a.startedGames;
	});
	return out;
}

/**
 * Прогнать фоновый обратный поиск по названиям Топ-500 паков для YouTube и/или VK Видео.
 *
 * @param {{
 *   platforms?: string[],
 *   top?: number,
 *   limit?: number,
 *   force?: boolean,
 *   dry?: boolean,
 * }} [opts]
 */
export async function runPackDiscovery({
	platforms = ['youtube', 'vkvideo'],
	top = 500,
	limit = 20,
	force = false,
	dry = false,
} = {}) {
	const now = Date.now();
	const wantYt = platforms.includes('youtube');
	const wantVk = platforms.includes('vkvideo');
	if (!wantYt && !wantVk) {
		throw new Error('Нужно указать хотя бы одну площадку: youtube или vkvideo');
	}
	if (!dry) await ensureExtSchema();

	const stateKey = wantYt && wantVk
		? 'pack_discovery_checked_all'
		: (wantYt ? 'pack_discovery_checked_yt' : 'pack_discovery_checked_vk');
	const checkedRaw = await getKvJson(stateKey, {});
	const checked = checkedRaw && typeof checkedRaw === 'object' ? { ...checkedRaw } : {};

	const pool = await loadTopCandidatePacks(top);
	const due = pool
		.filter(p => force || !checked[p.packKey] || now - Number(checked[p.packKey]) >= PACK_TTL_MS)
		.slice(0, Math.max(1, Number(limit) || 20));

	if (!due.length) {
		console.log(`Pack-Driven Discovery (${platforms.join('+')}): все ${pool.length} паков проверены за последние 30 дней`);
		return { checkedPacks: 0, foundYt: 0, foundVk: 0, enqueuedYt: 0, enqueuedVk: 0 };
	}

	console.log(`Pack-Driven Discovery (${platforms.join('+')}): ищу ${due.length} паков из топ-${pool.length} (${dry ? 'dry-run' : 'D1'})…`);

	const ytFound = new Map();
	const vkFound = new Map();
	let errors = 0;

	for (const pack of due) {
		const query = buildSearchQuery(pack.name);
		checked[pack.packKey] = now;

		if (wantYt) {
			try {
				const res = await ytSearchVideos(query, {
					maxPages: 1,
					innertubeMaxPages: 1,
					days: 0,
					order: 'relevance',
					useInnertube: true,
				});
				for (const item of res.items || []) {
					if (!item?.id || ytFound.has(item.id)) continue;
					const chk = shouldSkipYoutubePreview(item, {
						requireTitleMatch: false,
						minLength: MIN_CONFIRMED_LENGTH_S,
					});
					if (chk.skip) continue;
					if (!titleMatchesPack(item.title, pack.name)) continue;
					ytFound.set(item.id, {
						id: item.id,
						sigameHint: true,
						slug: `pack:#${pack.id}`,
						postedAt: item.publishedAt || 0,
						source: `pack-search:#${pack.id}`,
					});
				}
			} catch (e) {
				errors++;
				console.warn(`  [YT] #${pack.id} «${pack.name}»: ${e.message}`);
			}
			await sleep(250);
		}

		if (wantVk) {
			try {
				const vids = await vkSearchVideos(query, {
					sort: 2,
					maxPages: 1,
					longer: MIN_CONFIRMED_LENGTH_S,
				});
				for (const v of vids) {
					if (!v?.id) continue;
					if (v.platform === 'YouTube' && v.externalUrl) {
						const ytId = cleanVideoId(v.externalUrl);
						if (ytId && !ytFound.has(ytId) && titleMatchesPack(v.title, pack.name)) {
							const ytChk = shouldSkipYoutubeVideo({
								title: v.title,
								channelTitle: v.channelTitle,
								description: v.description,
								length: v.length,
								isLive: v.isLive,
							}, { requireTitleMatch: false, minLength: MIN_CONFIRMED_LENGTH_S });
							if (!ytChk.skip) {
								ytFound.set(ytId, {
									id: ytId,
									sigameHint: true,
									slug: `pack-vk:#${pack.id}`,
									postedAt: v.publishedAt || 0,
									source: `pack-search:#${pack.id}`,
								});
							}
						}
						continue;
					}
					if (vkFound.has(v.id)) continue;
					const chk = shouldSkipVkVideo(v, {
						requireTitleMatch: false,
						minLength: MIN_CONFIRMED_LENGTH_S,
					});
					if (chk.skip) continue;
					if (!titleMatchesPack(v.title, pack.name)) continue;
					vkFound.set(v.id, {
						id: v.id,
						sigameHint: true,
						slug: `pack:#${pack.id}`,
						postedAt: v.publishedAt || 0,
						source: `pack-search:#${pack.id}`,
					});
				}
			} catch (e) {
				errors++;
				console.warn(`  [VK] #${pack.id} «${pack.name}»: ${e.message}`);
			}
			await sleep(250);
		}
	}

	let enqueuedYt = 0;
	let enqueuedVk = 0;

	if (!dry) {
		if (ytFound.size) {
			const ytKnown = await knownYoutubeVideos();
			enqueuedYt = await enqueueTelegramVideos('youtube', [...ytFound.values()], new Set(ytKnown.keys()));
		}
		if (vkFound.size) {
			const vkKnown = await knownExtVideos('vkvideo');
			enqueuedVk = await enqueueTelegramVideos('vkvideo', [...vkFound.values()], new Set([...vkKnown.keys()].map(k => k.replace(/^vk:/, ''))));
		}
		await setKvJson(stateKey, checked);
	}

	console.log(
		`Итог Pack-Driven Discovery (${platforms.join('+')}): проверено ${due.length} паков (ошибок ${errors});`
		+ ` найдено YT=${ytFound.size} (в очередь +${dry ? ytFound.size : enqueuedYt}),`
		+ ` VK=${vkFound.size} (в очередь +${dry ? vkFound.size : enqueuedVk})${dry ? ' [dry-run]' : ''}`,
	);
	return {
		checkedPacks: due.length,
		errors,
		foundYt: ytFound.size,
		foundVk: vkFound.size,
		enqueuedYt: dry ? ytFound.size : enqueuedYt,
		enqueuedVk: dry ? vkFound.size : enqueuedVk,
	};
}
