// Вспомогательные сигналы для ночной сборки соседей (scripts/build-neighbors.js):
//   - улучшенная токенизация тем + summary + названия (RU/EN синонимы, стемминг,
//     внутритематический DF <= 18%);
//   - таблица IDF франшиз по всей базе;
//   - загрузка семантических эмбеддингов (pack_embeddings, 256-dim int8);
//   - расчёт Co-Play графа (played + planned + pack_streams);
//   - расчёт конверсионного фидбека из similar_feedback.
//
// Только Node (сборка), в Worker этот файл не попадает.

import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { themeLine } from '../../src/theme-search.js';
import { nameKeyV2 } from '../../src/similar-v2.js';
import { EMBEDDING_MODEL } from '../../src/gemini/embed.js';
import { effectiveMemeShare } from '../../cf/src/library/memes.js';
import { ADULT_EFFECTIVE_STATE_SQL, ADULT_PUBLIC_KEY } from '../../cf/src/library/adult.js';

/** Служебные и пустые по смыслу слова, которые не отличают один пак от другого. */
const STOP = new Set((
	'the and for with from this that are was were you your his her its our their '
	+ 'про для как что кто где это или все под над без его ему она они оно ими '
	+ 'так тут там еще ещё уже при про от из до на по за со ко во об бы ли же не ни но '
	+ 'тема темы раунд раунды вопрос вопросы часть части выпуск вып пак паки пака '
	+ 'угадай угадать назови назвать финал бонус разное прочее общий общие общих '
	+ 'солянка солянки микс сборник версия ремастер remaster pack game games round theme'
).split(' '));

/** Короткие 2-символьные токены, несущие сильный тематический сигнал. */
const SHORT_KEEP = new Set([
	'cs', 'кс', 'iq', 'ai', 'it', '2d', '3d', 'op', 'mv', 'f1',
	'pc', 'пк', 'vr', 'ar', 'dj', 'mc', 'tv', 'тв', 'vk', 'вк',
	'yt', 'рф', 'нг', 'gp', 'rp', 'hp', 'uf', 'dc', 'mw', 'bf',
]);

/** Словарь склейки кириллицы/латиницы, синонимов и частых сокращений. */
const SYNONYMS = new Map([
	['дота', 'dota'], ['дота2', 'dota'], ['dota2', 'dota'], ['доты', 'dota'], ['дотер', 'dota'],
	['кс', 'cs'], ['ксго', 'cs'], ['кс2', 'cs'], ['csgo', 'cs'], ['cs2', 'cs'], ['counter', 'cs'], ['контра', 'cs'],
	['наруто', 'naruto'], ['майнкрафт', 'minecraft'], ['майн', 'minecraft'],
	['геншин', 'genshin'], ['валорант', 'valorant'], ['фортнайт', 'fortnite'],
	['овервотч', 'overwatch'], ['вархаммер', 'warhammer'], ['ваха', 'warhammer'],
	['ведьмак', 'witcher'], ['гарри', 'harry'], ['поттер', 'potter'],
	['марвел', 'marvel'], ['дс', 'dc'], ['звездные', 'starwars'], ['джедай', 'starwars'],
	['джоджо', 'jojo'], ['ванпис', 'onepiece'], ['блич', 'bleach'],
	['евангелион', 'evangelion'], ['киберпанк', 'cyberpunk'], ['скайрим', 'skyrim'],
	['сталкер', 'stalker'], ['террария', 'terraria'], ['роблокс', 'roblox'],
	['гта', 'gta'], ['вов', 'wow'], ['варкрафт', 'warcraft'], ['лол', 'lol'],
	['лига', 'lol'], ['хонкай', 'honkai'], ['зельда', 'zelda'], ['марио', 'mario'],
	['покемон', 'pokemon'], ['соник', 'sonic'], ['фнаф', 'fnaf'], ['андертейл', 'undertale'],
	['мем', 'meme'], ['мемы', 'meme'], ['мемов', 'meme'], ['мемный', 'meme'], ['мемные', 'meme'], ['memes', 'meme'],
	['тикток', 'tiktok'], ['ютуб', 'youtube'], ['твич', 'twitch'], ['стрим', 'stream'], ['стример', 'stream'],
	['кринж', 'cringe'], ['рофл', 'rofl'], ['гачи', 'gachi'], ['аниме', 'anime'],
	['опенинг', 'opening'], ['опенинги', 'opening'], ['эндинг', 'ending'], ['ост', 'ost'],
	['манга', 'manga'], ['манхва', 'manhwa'], ['ранобэ', 'ranobe'], ['хентай', 'hentai'],
	['фильм', 'film'], ['фильмы', 'film'], ['кино', 'film'], ['movie', 'film'], ['movies', 'film'],
	['сериал', 'series'], ['сериалы', 'series'], ['дорама', 'dorama'], ['дорамы', 'dorama'],
	['мульт', 'cartoon'], ['мультик', 'cartoon'], ['мультики', 'cartoon'], ['мультфильм', 'cartoon'], ['мультфильмы', 'cartoon'],
	['песня', 'song'], ['песни', 'song'], ['трек', 'song'], ['треки', 'song'], ['музыка', 'music'], ['муз', 'music'],
	['рок', 'rock'], ['рэп', 'rap'], ['реп', 'rap'], ['поп', 'pop'], ['метал', 'metal'], ['фонк', 'phonk'],
	['кпоп', 'kpop'], ['к-поп', 'kpop'], ['джаз', 'jazz'], ['шансон', 'shanson'], ['классика', 'classic'],
	['игра', 'game'], ['игры', 'game'], ['игр', 'game'], ['видеоигры', 'game'], ['гейм', 'game'], ['гейминг', 'game'],
	['футбол', 'football'], ['хоккей', 'hockey'], ['баскетбол', 'basketball'], ['теннис', 'tennis'],
	['история', 'history'], ['география', 'geo'], ['страны', 'geo'], ['флаги', 'flags'],
	['наука', 'science'], ['физика', 'physics'], ['химия', 'chemistry'], ['биология', 'biology'], ['космос', 'space'],
	['еда', 'food'], ['кухня', 'food'], ['напитки', 'drinks'], ['алкоголь', 'alcohol'],
	['животные', 'animals'], ['коты', 'cats'], ['кошки', 'cats'], ['собаки', 'dogs'],
	['новогодний', 'newyear'], ['новый', 'newyear'], ['рождество', 'newyear'], ['нг', 'newyear'], ['хэллоуин', 'halloween'],
	['ссср', 'ussr'], ['советский', 'ussr'], ['россия', 'russia'], ['русский', 'russian'], ['русские', 'russian'],
	['япония', 'japan'], ['японский', 'japan'], ['корея', 'korea'], ['сша', 'usa'], ['америка', 'usa'],
	['авто', 'auto'], ['машины', 'auto'], ['автомобили', 'auto'],
	['книги', 'books'], ['книга', 'books'], ['литература', 'books'], ['поэзия', 'poetry'],
	['комикс', 'comics'], ['комиксы', 'comics'], ['супергерои', 'superhero'],
	['актеры', 'actors'], ['актёры', 'actors'], ['знаменитости', 'celebs'], ['звезды', 'celebs'],
	['цитаты', 'quotes'], ['фразы', 'quotes'], ['реклама', 'ads'], ['бренды', 'brands'], ['логотипы', 'logos'],
	['персонажи', 'chars'], ['герои', 'chars'], ['боссы', 'bosses'], ['оружие', 'weapons'],
]);

const RU_SUFFIX_RE = /(?:иями|ями|ами|ого|его|ому|ему|ыми|ими|ость|ение|ание|ский|ская|ское|ские|ских|овать|евать|ов|ев|ей|ам|ям|ах|ях|ом|ем|ой|ую|юю|ые|ие|ых|их|ый|ий|ая|яя|ое|ее|ы|и|а|я|у|ю|е|о)$/u;
const EN_SUFFIX_RE = /(?:ings|ing|ers|ies|ed|es|s)$/;

/** Нормализовать токен: ё→е, синонимы/транслит, лёгкий стемминг. */
function normalizeToken(raw) {
	const word = raw.toLowerCase().replace(/ё/g, 'е');

	if (word.length < 2 || /^\d+$/.test(word) || STOP.has(word)) {
		return null;
	}

	if (word.length === 2 && !SHORT_KEEP.has(word)) {
		return null;
	}

	const syn = SYNONYMS.get(word);
	if (syn) {
		return syn;
	}

	let stemmed = word;
	if (/^[а-я]+$/u.test(word) && word.length >= 5) {
		const stripped = word.replace(RU_SUFFIX_RE, '');
		if (stripped.length >= 3) {
			stemmed = stripped;
		}
	} else if (/^[a-z]+$/.test(word) && word.length >= 5) {
		const stripped = word.replace(EN_SUFFIX_RE, '');
		if (stripped.length >= 3) {
			stemmed = stripped;
		}
	}

	return SYNONYMS.get(stemmed) ?? stemmed.slice(0, 7);
}

/** Добавить токены из произвольной строки текста в карту частот с весом. */
function addTextTokens(words, text, weight) {
	if (!text) {
		return;
	}

	const tokens = String(text).match(/[\p{L}\p{N}]+/gu);

	if (!tokens) {
		return;
	}

	for (const raw of tokens) {
		const key = normalizeToken(raw);

		if (key) {
			words.set(key, (words.get(key) ?? 0) + weight);
		}
	}
}

/**
 * Слова пака из трёх источников: названия тем (1.0), краткое описание summary (0.8)
 * и очищенное название пака (0.9).
 */
export function buildPackWords(row) {
	const words = new Map();
	const line = themeLine(row);

	if (line) {
		for (const name of line.split('|').slice(1, -1)) {
			addTextTokens(words, name, 1.0);
		}
	}

	if (row.summary) {
		addTextTokens(words, row.summary, 0.8);
	}

	if (row.name) {
		addTextTokens(words, row.name, 0.9);
	}

	return words;
}

/**
 * Построить TF-IDF векторы с внутритематическим порогом DF <= 18%
 * (и защитой мелких тем: минимум 15 паков до отсечения частого слова).
 */
export function buildThemeVectors(packs) {
	const globalDf = new Map();
	const topicDf = new Map();
	const topicCounts = new Map();

	for (const pack of packs) {
		topicCounts.set(pack.topic, (topicCounts.get(pack.topic) ?? 0) + 1);
		let tMap = topicDf.get(pack.topic);

		if (!tMap) {
			tMap = new Map();
			topicDf.set(pack.topic, tMap);
		}

		for (const word of pack.words.keys()) {
			globalDf.set(word, (globalDf.get(word) ?? 0) + 1);
			tMap.set(word, (tMap.get(word) ?? 0) + 1);
		}
	}

	const totalGlobal = Math.max(1, packs.length);

	for (const pack of packs) {
		const tMap = topicDf.get(pack.topic);
		const tTotal = topicCounts.get(pack.topic) ?? 1;
		const maxTopicDf = Math.max(15, Math.floor(tTotal * 0.18));
		const vector = [];

		for (const [word, tf] of pack.words) {
			const gSeen = globalDf.get(word) ?? 0;
			const tSeen = tMap?.get(word) ?? 0;

			if (gSeen < 2 || tSeen > maxTopicDf || gSeen > totalGlobal * 0.25) {
				continue;
			}

			const idf = Math.log((tTotal + 1) / (tSeen + 1)) * 0.65
				+ Math.log((totalGlobal + 1) / (gSeen + 1)) * 0.35;
			const weight = (1 + Math.log(1 + tf)) * idf;
			vector.push([word, weight]);
		}

		// Оставляем до 40 самых информативных термов на пак (ускоряет обход обратных списков в ~4×)
		if (vector.length > 40) {
			vector.sort((a, b) => b[1] - a[1]);
			vector.length = 40;
		}

		let norm = 0;
		for (let i = 0; i < vector.length; i++) {
			norm += vector[i][1] * vector[i][1];
		}

		norm = Math.sqrt(norm) || 1;
		pack.vector = vector.map(([word, weight]) => [word, weight / norm]);
		pack.words = null;
	}
}

/**
 * Посчитать точные нормализованные IDF-веса всех франшиз по корпусу (0.28..1.0).
 */
export function buildFranchiseIdfMap(packs) {
	const df = new Map();
	const n = Math.max(2, packs.length);

	for (const pack of packs) {
		const seen = new Set();

		if (pack.v2.franchiseTop) {
			seen.add(pack.v2.franchiseTop);
		}

		for (const key in pack.v2.franchiseShares) {
			seen.add(key);
		}

		for (const key of seen) {
			df.set(key, (df.get(key) ?? 0) + 1);
		}
	}

	const maxIdf = Math.log(n / 2);
	const out = new Map();

	for (const [key, count] of df) {
		const raw = Math.log(n / (count + 1));
		const norm = maxIdf > 0 ? raw / maxIdf : 1;
		out.set(key, Math.max(0.28, Math.min(1.0, Math.round(norm * 1000) / 1000)));
	}

	return out;
}

/**
 * Загрузить квантованные эмбеддинги (Int8Array(dim)) из таблицы pack_embeddings.
 * Возвращает плоский буфер { dim, data: Int8Array, norms: Float32Array, indexById: Map<id, slot> }
 * или null, если таблица пуста / не создана.
 */
export function loadEmbeddings(db, packIdSet) {
	try {
		const exists = db.prepare(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pack_embeddings'",
		).get();

		if (!exists) {
			return null;
		}

		const rows = db.prepare('SELECT package_id, dim, vec FROM pack_embeddings WHERE model = ?').all(EMBEDDING_MODEL);

		if (rows.length === 0) {
			return null;
		}

		let dim = 0;
		const valid = [];

		for (const row of rows) {
			if (!packIdSet.has(row.package_id) || !row.vec) {
				continue;
			}

			const bytes = row.vec instanceof Uint8Array
				? row.vec
				: new Uint8Array(row.vec.buffer, row.vec.byteOffset, row.vec.byteLength);
			const d = Number(row.dim) || bytes.length;

			if (d <= 0 || bytes.length !== d) {
				continue;
			}

			if (!dim) {
				dim = d;
			} else if (d !== dim) {
				continue;
			}

			valid.push({ id: row.package_id, bytes });
		}

		if (valid.length === 0 || dim <= 0) {
			return null;
		}

		const data = new Int8Array(valid.length * dim);
		const norms = new Float32Array(valid.length);
		const indexById = new Map();

		for (let i = 0; i < valid.length; i++) {
			const { id, bytes } = valid[i];
			const offset = i * dim;
			let sq = 0;

			for (let j = 0; j < dim; j++) {
				// Uint8 → signed Int8
				const v = (bytes[j] << 24) >> 24;
				data[offset + j] = v;
				sq += v * v;
			}

			norms[i] = sq > 0 ? Math.sqrt(sq) : 0;
			indexById.set(id, i);
		}

		return { dim, count: valid.length, data, norms, indexById };
	} catch {
		return null;
	}
}

/**
 * Коллаборативный Co-Play граф по трём источникам (если таблицы присутствуют в БД):
 *   1. played (вес 1.0) + planned (вес 0.6) по пользователям (user_id, pack_key), порог >= 3 юзера;
 *   2. pack_streams по каналам стримеров (channel, pack_key), порог >= 2 канала;
 *   3. pack_coactions — пары паков, взятых в игру в одной сессии (co_downloads + co_plays >= 2).
 *
 * Возвращает Map<srcId, Map<dstId, coplayScore>> (сигнал до +4.5).
 */
export function loadCoplayGraph(db, packKeyToId) {
	const adj = new Map();

	const addPairScore = (a, b, score) => {
		if (a === b || score <= 0) {
			return;
		}

		let mA = adj.get(a);
		if (!mA) {
			mA = new Map();
			adj.set(a, mA);
		}
		mA.set(b, Math.min(4.5, (mA.get(b) ?? 0) + score));

		let mB = adj.get(b);
		if (!mB) {
			mB = new Map();
			adj.set(b, mB);
		}
		mB.set(a, Math.min(4.5, (mB.get(a) ?? 0) + score));
	};

	const buildCooccurrence = (groups, minCount, maxGroupSize, scale, damp, cap) => {
		const deg = new Map();
		const pairCounts = new Map();

		for (const packSet of groups.values()) {
			if (packSet.size < 2 || packSet.size > maxGroupSize) {
				continue;
			}

			const list = [...packSet].sort((a, b) => a - b);

			for (const id of list) {
				deg.set(id, (deg.get(id) ?? 0) + 1);
			}

			for (let i = 0; i < list.length; i++) {
				const a = list[i];

				for (let j = i + 1; j < list.length; j++) {
					const b = list[j];
					const key = a * 1_000_000 + b;
					pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
				}
			}
		}

		let edges = 0;

		for (const [key, count] of pairCounts) {
			if (count < minCount) {
				continue;
			}

			const b = key % 1_000_000;
			const a = (key - b) / 1_000_000;
			const dA = deg.get(a) ?? 1;
			const dB = deg.get(b) ?? 1;
			const score = Math.min(cap, (scale * count) / Math.sqrt(dA * dB + damp));

			if (score >= 0.15) {
				addPairScore(a, b, Math.round(score * 100) / 100);
				edges++;
			}
		}

		return edges;
	};

	let userEdges = 0;
	let streamEdges = 0;
	let coactionEdges = 0;

	// 1. Пользовательские played + planned (есть только на VPS/D1, где у таблиц есть user_id)
	try {
		const cols = db.prepare('PRAGMA table_info(played)').all();

		if (cols.some(c => c.name === 'user_id') && cols.some(c => c.name === 'pack_key')) {
			const userPacks = new Map();

			for (const row of db.prepare('SELECT user_id, pack_key FROM played').iterate()) {
				const pid = packKeyToId.get(String(row.pack_key));
				if (!pid) continue;
				let set = userPacks.get(row.user_id);
				if (!set) {
					set = new Set();
					userPacks.set(row.user_id, set);
				}
				set.add(pid);
			}

			try {
				const pCols = db.prepare('PRAGMA table_info(planned)').all();
				if (pCols.some(c => c.name === 'user_id') && pCols.some(c => c.name === 'pack_key')) {
					for (const row of db.prepare('SELECT user_id, pack_key FROM planned').iterate()) {
						const pid = packKeyToId.get(String(row.pack_key));
						if (!pid) continue;
						let set = userPacks.get(row.user_id);
						if (!set) {
							set = new Set();
							userPacks.set(row.user_id, set);
						}
						set.add(pid);
					}
				}
			} catch {
				// ignore
			}

			userEdges = buildCooccurrence(userPacks, 3, 350, 9.0, 15, 3.5);
		}
	} catch {
		// В домашней БД пользовательских отметок нет
	}

	// 2. Каналы стримеров (pack_streams)
	try {
		const exists = db.prepare(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pack_streams'",
		).get();

		if (exists) {
			const channelPacks = new Map();

			for (const row of db.prepare('SELECT DISTINCT channel, pack_key FROM pack_streams').iterate()) {
				const pid = packKeyToId.get(String(row.pack_key));
				if (!pid || !row.channel) continue;
				let set = channelPacks.get(row.channel);
				if (!set) {
					set = new Set();
					channelPacks.set(row.channel, set);
				}
				set.add(pid);
			}

			streamEdges = buildCooccurrence(channelPacks, 2, 250, 6.0, 10, 2.0);
		}
	} catch {
		// ignore
	}

	// 3. Совместные взятия паков в одной сессии (pack_coactions, first-party телеметрия)
	try {
		const exists = db.prepare(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pack_coactions'",
		).get();

		if (exists) {
			const rows = db.prepare(`
				SELECT pack_a, pack_b, (co_downloads + co_plays) AS w
				FROM pack_coactions
				WHERE (co_downloads + co_plays) >= 2
			`).all();

			const validIds = new Set(packKeyToId.values());
			const deg = new Map();
			const pairs = [];

			for (const row of rows) {
				const a = Number(row.pack_a);
				const b = Number(row.pack_b);
				const w = Number(row.w) || 0;
				if (!a || !b || a === b || w < 2) continue;
				if (validIds.size > 0 && (!validIds.has(a) || !validIds.has(b))) continue;
				deg.set(a, (deg.get(a) ?? 0) + w);
				deg.set(b, (deg.get(b) ?? 0) + w);
				pairs.push([a, b, w]);
			}

			for (const [a, b, w] of pairs) {
				const dA = deg.get(a) ?? 1;
				const dB = deg.get(b) ?? 1;
				// Косинусная нормализация по суммарным со-скачиваниям пака:
				// защищает суперпопулярные хиты от доминирования, но ярко усиливает близкие пары.
				const score = Math.min(2.8, (8.0 * w) / Math.sqrt(dA * dB + 16));
				if (score >= 0.15) {
					addPairScore(a, b, Math.round(score * 100) / 100);
					coactionEdges++;
				}
			}
		}
	} catch {
		// В домашней БД таблицы pack_coactions может не быть
	}

	return { adj, userEdges, streamEdges, coactionEdges };
}

/**
 * Загрузить накопленный конверсионный фидбек из similar_feedback за последние 60 дней.
 * Пары с >= 10 кликами получают байесовски сглаженную поправку (-1.0 .. +1.5).
 */
export function loadSimilarFeedback(db) {
	const map = new Map();

	try {
		const exists = db.prepare(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'similar_feedback'",
		).get();

		if (!exists) {
			return map;
		}

		const cutoff = new Date(Date.now() - 60 * 86_400_000).toISOString().slice(0, 10);
		const rows = db.prepare(`
			SELECT src_id, dst_id,
				SUM(clicks) AS clicks,
				SUM(converts) AS converts,
				SUM(pogos) AS pogos
			FROM similar_feedback
			WHERE day >= ? AND part = 'similar'
			GROUP BY src_id, dst_id
			HAVING SUM(clicks) >= 10
		`).all(cutoff);

		for (const row of rows) {
			const clicks = Number(row.clicks) || 0;
			const converts = Number(row.converts) || 0;
			const pogos = Number(row.pogos) || 0;

			// Байесовское сглаживание: приор CTD = 0.25 (prior weight = 8)
			const ctd = (converts + 8 * 0.25) / (clicks + 8);
			const pogoRate = pogos / clicks;
			let delta = (ctd - 0.25) * 6.0 - Math.max(0, pogoRate - 0.12) * 3.0;
			delta = Math.max(-1.0, Math.min(1.5, Math.round(delta * 100) / 100));

			if (Math.abs(delta) >= 0.08) {
				let inner = map.get(row.src_id);
				if (!inner) {
					inner = new Map();
					map.set(row.src_id, inner);
				}
				inner.set(row.dst_id, delta);
			}
		}
	} catch {
		// Таблица ещё не создана
	}

	return map;
}

/**
 * Загрузить доли мемности паков (`pack_key → total_share 0..1`) из таблицы `pack_memes`.
 * Сначала читает из основной БД (`sibase.db` / VPS); если там записей ещё нет,
 * а рядом лежит локальная `data/moderation.db` (fallbackModDbPath), подхватывает оттуда.
 */
export function loadMemeShares(db, fallbackModDbPath = null) {
	const map = new Map();

	const readFrom = conn => {
		const exists = conn.prepare(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pack_memes'",
		).get();

		if (!exists) {
			return 0;
		}

		let count = 0;
		for (const row of conn.prepare('SELECT pack_key, total_share, state, manual_state FROM pack_memes').iterate()) {
			const share = effectiveMemeShare(row);
			if (share !== null) {
				map.set(String(row.pack_key), share);
				count++;
			}
		}

		return count;
	};

	try {
		const loaded = readFrom(db);
		if (loaded === 0 && fallbackModDbPath && fs.existsSync(fallbackModDbPath)) {
			const modDb = new DatabaseSync(fallbackModDbPath, { readOnly: true });
			try {
				readFrom(modDb);
			} finally {
				modDb.close();
			}
		}
	} catch {
		// Таблица ещё не создана — считаем без поправки по мемам
	}

	return map;
}

/**
 * Загрузить набор pack_key подтверждённых 18+ (`prohibited`) для штрафа в соседях
 * (nsfw-moderation.md, раздел 11.6, этап 6б).
 *
 * Возвращает пустой набор, пока в site_state не включён публичный режим
 * `adult_public = 'prohibited'` — в тестовый период выдача соседей не меняется.
 */
export function loadAdultProhibited(db) {
	const set = new Set();

	try {
		const stateRow = db.prepare('SELECT value FROM site_state WHERE key = ?')
			.get(ADULT_PUBLIC_KEY);
		const mode = String(stateRow?.value ?? '').trim();

		if (mode !== 'prohibited' && mode !== '1' && mode !== 'true') {
			return set;
		}

		const exists = db.prepare(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pack_moderation'",
		).get();

		if (!exists) {
			return set;
		}

		for (const row of db.prepare(`
			SELECT pm.pack_key
			FROM pack_moderation pm
			WHERE ${ADULT_EFFECTIVE_STATE_SQL} = 'prohibited'
		`).iterate()) {
			set.add(String(row.pack_key));
		}
	} catch {
		// Таблицы ещё нет — считаем без штрафа 18+
	}

	return set;
}

/** Ключ нормализации франшизы (переэкспорт для удобства). */
export { nameKeyV2 };
