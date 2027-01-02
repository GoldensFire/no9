// Компактный шингл-индекс текстов вопросов для «слабых по темам» паков
// (< 3 structDistinctive тем, ~1 639 паков библиотеки — например #24242, #288).
//
// Использует уже собранную data/embeddings.db (question_texts, 356 тыс. вопросов).
// Строит 4-словные (и длинные 3-словные) шинглы только для слабых паков, отбрасывая
// любые шинглы, встречающиеся более чем в 2 разных группах паков по всей базе
// (защита от фольклорных/шаблонных вопросов и ложных срабатываний в чате).
//
// Подключается в verdict.js строго как вторичный признак: когда на записи
// подтверждён SIGame (signs >= 5), а обычный поиск по темам дал 0 паков.
//
// Только Node (в cf/src/** не импортируется).

import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { hasVpsConfig, VPS_ENV } from '../../scripts/deploy/wrangler.js';
import { skel } from './text.js';

/** Порог «слабого по темам» пака: меньше стольких structDistinctive тем. */
export const WEAK_THEME_LIMIT = 3;

/** Максимальная глобальная частота шингла (число разных групп паков во всей embeddings.db). */
const MAX_GLOBAL_DF = 2;

/** Максимум шинглов на один вопрос (равномерно по тексту вопроса). */
const MAX_SHINGLES_PER_Q = 8;

/** Детерминированный 64-битный (пара 32-битных FNV/Murmur) хеш шингла в компактный ключ. */
export function hashShingle(s) {
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
		h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
	}
	return `${h1.toString(36)}_${h2.toString(36)}`;
}

/**
 * Извлечь шинглы из массива скелет-слов (уже прошедших skelOf(norm(...))).
 * Возвращает пары `{ hash, len }` (без дублей).
 */
function shinglesFromWords(words) {
	const seen = new Set();
	const out = [];
	if (words.length >= 4) {
		for (let i = 0; i + 4 <= words.length; i++) {
			const w0 = words[i], w1 = words[i + 1], w2 = words[i + 2], w3 = words[i + 3];
			const len = w0.length + w1.length + w2.length + w3.length + 3;
			if (len < 18) continue;
			let longW = 0;
			if (w0.length >= 4) longW++;
			if (w1.length >= 4) longW++;
			if (w2.length >= 4) longW++;
			if (w3.length >= 4) longW++;
			if (longW < 2) continue;
			const hash = hashShingle(`${w0} ${w1} ${w2} ${w3}`);
			if (seen.has(hash)) continue;
			seen.add(hash);
			out.push({ hash, len });
		}
	} else if (words.length === 3) {
		const w0 = words[0], w1 = words[1], w2 = words[2];
		const len = w0.length + w1.length + w2.length + 2;
		if (len >= 22) {
			let longW = 0;
			if (w0.length >= 5) longW++;
			if (w1.length >= 5) longW++;
			if (w2.length >= 5) longW++;
			if (longW >= 2) {
				const hash = hashShingle(`${w0} ${w1} ${w2}`);
				out.push({ hash, len });
			}
		}
	}
	return out;
}

/** Извлечь уникальные шинглы из строки текста вопроса. */
export function extractQuestionShingles(text) {
	const s = skel(text);
	if (s.length < 18) return [];
	const words = s.split(' ').filter(Boolean);
	return shinglesFromWords(words);
}

/**
 * Извлечь множество хешей шинглов из потока токенов кадра `docToks` (из analyzeFrame).
 * Вырезанные фразы интерфейса SIGame (`t.cut === true`) разрывают цепочку слов.
 */
export function extractFrameShingleHashes(docToks) {
	const out = new Set();
	if (!Array.isArray(docToks) || docToks.length < 3) return out;

	let seg = [];
	const flush = () => {
		if (seg.length >= 4) {
			for (let i = 0; i + 4 <= seg.length; i++) {
				const w0 = seg[i], w1 = seg[i + 1], w2 = seg[i + 2], w3 = seg[i + 3];
				const len = w0.length + w1.length + w2.length + w3.length + 3;
				if (len < 18) continue;
				let longW = 0;
				if (w0.length >= 4) longW++;
				if (w1.length >= 4) longW++;
				if (w2.length >= 4) longW++;
				if (w3.length >= 4) longW++;
				if (longW < 2) continue;
				out.add(hashShingle(`${w0} ${w1} ${w2} ${w3}`));
			}
			// Также 3-словные для коротких вопросов на кадре, если сегмент ровно 3 слова
		} else if (seg.length === 3) {
			const w0 = seg[0], w1 = seg[1], w2 = seg[2];
			const len = w0.length + w1.length + w2.length + 2;
			if (len >= 22) {
				let longW = 0;
				if (w0.length >= 5) longW++;
				if (w1.length >= 5) longW++;
				if (w2.length >= 5) longW++;
				if (longW >= 2) out.add(hashShingle(`${w0} ${w1} ${w2}`));
			}
		}
		seg = [];
	};

	for (const t of docToks) {
		if (!t || t.cut || !t.w) {
			flush();
		} else {
			seg.push(t.w);
		}
	}
	flush();
	return out;
}

/**
 * Построить компактный JSON-пакет шинглов вопросов для всех слабых паков (< 3 structDistinctive тем).
 * Двухпроходный расчёт глобального DF: хранит в памяти только кандидаты слабых паков (~100 тыс. ключей),
 * поэтому на VPS работает за ~3–5 с и без всплеска RAM.
 *
 * @param {string} dbPath путь к sibase.db / firepacks.db
 * @param {string} embeddingsPath путь к embeddings.db
 * @param {ReturnType<import('./index.js').buildIndexFromRows>} index уже собранный словарь тем
 * @returns {{ v: number, weakPacks: number, packs: Array<{ k: string, q: Array<[number, ...string[]]> }> }}
 */
export function buildWeakQuestionPayload(dbPath, embeddingsPath, index) {
	if (!embeddingsPath || !fs.existsSync(embeddingsPath)) {
		return { v: 1, weakPacks: 0, packs: [] };
	}

	const weakById = new Map();
	for (const pack of index.packs.values()) {
		if ((pack.distinctiveThemes || 0) < WEAK_THEME_LIMIT) {
			weakById.set(pack.id, pack.key);
		}
	}
	if (weakById.size === 0) {
		return { v: 1, weakPacks: 0, packs: [] };
	}

	// Группы паков (match_key) для честного глобального DF (копии одного пака = 1 группа)
	const groupById = new Map();
	if (dbPath && fs.existsSync(dbPath)) {
		const sdb = new DatabaseSync(dbPath, { readOnly: true });
		try {
			for (const r of sdb.prepare("SELECT id, match_key FROM packages WHERE status = 'ok'").all()) {
				groupById.set(r.id, r.match_key || `#${r.id}`);
			}
		} finally {
			sdb.close();
		}
	}

	const edb = new DatabaseSync(embeddingsPath, { readOnly: true });
	try {
		const hasTable = edb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'question_texts'").get();
		if (!hasTable) return { v: 1, weakPacks: weakById.size, packs: [] };

		// Проход 1: собираем вопросы только слабых паков и множество их шинглов-кандидатов
		const candidateDf = new Map(); // hash -> Set(groups) (ограничен размером MAX_GLOBAL_DF + 1)
		const weakQuestions = [];
		const weakIds = [...weakById.keys()];

		for (let off = 0; off < weakIds.length; off += 400) {
			const chunk = weakIds.slice(off, off + 400);
			const placeholders = chunk.map(() => '?').join(',');
			const stmt = edb.prepare(`SELECT pack_id, text_clean FROM question_texts WHERE pack_id IN (${placeholders})`);
			for (const r of stmt.iterate(...chunk)) {
				const shs = extractQuestionShingles(r.text_clean);
				if (!shs.length) continue;
				const pKey = weakById.get(r.pack_id);
				const g = groupById.get(r.pack_id) || `#${r.pack_id}`;
				for (const { hash } of shs) {
					let set = candidateDf.get(hash);
					if (!set) candidateDf.set(hash, set = new Set([g]));
					else if (set.size <= MAX_GLOBAL_DF) set.add(g);
				}
				weakQuestions.push({ pKey, shs });
			}
		}

		if (candidateDf.size === 0) {
			return { v: 1, weakPacks: weakById.size, packs: [] };
		}

		// Проход 2: проверяем глобальный DF по всем вопросам НЕ-слабых паков (только по ключам candidateDf)
		const allStmt = edb.prepare('SELECT pack_id, text_clean FROM question_texts');
		for (const r of allStmt.iterate()) {
			if (weakById.has(r.pack_id)) continue;
			const shs = extractQuestionShingles(r.text_clean);
			if (!shs.length) continue;
			const g = groupById.get(r.pack_id) || `#${r.pack_id}`;
			for (const { hash } of shs) {
				const set = candidateDf.get(hash);
				if (set && set.size <= MAX_GLOBAL_DF) {
					set.add(g);
				}
			}
		}

		// Собираем итоговый компактный пакет по слабым пакам
		const byPack = new Map();
		for (const { pKey, shs } of weakQuestions) {
			const uniq = shs.filter(({ hash }) => (candidateDf.get(hash)?.size || 0) <= MAX_GLOBAL_DF);
			if (!uniq.length) continue;

			let chosen = uniq;
			if (uniq.length > MAX_SHINGLES_PER_Q) {
				chosen = [];
				for (let i = 0; i < MAX_SHINGLES_PER_Q; i++) {
					chosen.push(uniq[Math.round((i * (uniq.length - 1)) / (MAX_SHINGLES_PER_Q - 1))]);
				}
			}

			// Если в вопросе >= 2 шинглов, требуем совпадения минимум 2 шинглов на кадре.
			// Если всего 1 шингл (короткий вопрос) — пропускаем только длинный (>= 24 знаков)
			// и строго уникальный по всей библиотеке (DF === 1).
			let minHits = 2;
			if (chosen.length === 1) {
				const only = chosen[0];
				if (only.len < 24 || (candidateDf.get(only.hash)?.size || 99) !== 1) continue;
				minHits = 1;
			}

			let list = byPack.get(pKey);
			if (!list) byPack.set(pKey, list = []);
			list.push([minHits, ...chosen.map(x => x.hash)]);
		}

		const packs = [];
		for (const [k, q] of byPack) {
			packs.push({ k, q });
		}
		return { v: 1, weakPacks: weakById.size, packs };
	} finally {
		edb.close();
	}
}

/**
 * Скомпилировать компактный JSON-пакет в быстрый in-memory шингл-индекс.
 */
export function buildQuestionIndexFromPayload(payload) {
	const started = Date.now();
	const questions = []; // id -> { id, packKey, minHits }
	const lists = new Map(); // hash -> number[] (question ids)
	const packKeys = new Set();

	for (const entry of payload?.packs || []) {
		const packKey = String(entry.k || '');
		if (!packKey || !Array.isArray(entry.q)) continue;
		packKeys.add(packKey);
		for (const row of entry.q) {
			if (!Array.isArray(row) || row.length < 2) continue;
			const minHits = Math.max(1, Number(row[0]) || 2);
			const qId = questions.length;
			questions.push({ id: qId, packKey, minHits });
			for (let i = 1; i < row.length; i++) {
				const hash = String(row[i] || '');
				if (!hash) continue;
				let a = lists.get(hash);
				if (!a) lists.set(hash, a = []);
				a.push(qId);
			}
		}
	}

	const postings = new Map();
	for (const [h, a] of lists) {
		postings.set(h, Int32Array.from(a));
	}

	return {
		questions,
		postings,
		packCount: packKeys.size,
		questionCount: questions.length,
		shingleCount: postings.size,
		ms: Date.now() - started,
		/**
		 * Найти вопросы слабых паков по потоку токенов кадра `docToks`.
		 * @returns {Array<{ qId: number, packKey: string, hits: number }>}
		 */
		matchTokens(docToks) {
			if (!postings.size) return [];
			const hashes = extractFrameShingleHashes(docToks);
			if (!hashes.size) return [];
			const counts = new Map();
			for (const h of hashes) {
				const arr = postings.get(h);
				if (!arr) continue;
				for (let i = 0; i < arr.length; i++) {
					const qId = arr[i];
					counts.set(qId, (counts.get(qId) || 0) + 1);
				}
			}
			if (!counts.size) return [];
			const matched = [];
			for (const [qId, hits] of counts) {
				const q = questions[qId];
				if (hits >= q.minHits) {
					matched.push({ qId, packKey: q.packKey, hits });
				}
			}
			return matched;
		},
	};
}

/** Найти локальный файл embeddings.db рядом с базой или в data/embeddings.db. */
export function resolveEmbeddingsPath(dbPath) {
	const candidates = [];
	if (process.env.EMBEDDINGS_DB_PATH) candidates.push(process.env.EMBEDDINGS_DB_PATH);
	if (dbPath) candidates.push(path.join(path.dirname(dbPath), 'embeddings.db'));
	candidates.push(path.resolve('data', 'embeddings.db'));
	for (const p of candidates) {
		if (p && fs.existsSync(p)) return p;
	}
	return null;
}

/**
 * Автоматически загрузить или построить шингл-индекс вопросов для слабых паков:
 *   • локально — строит из embeddings.db с лёгким дисковым кэшем рядом (weak-questions.cache.json.gz);
 *   • в GitHub Actions — скачивает /_internal/dict/weak-questions.json.gz (~1 МБ) с VPS;
 *   • если недоступно — возвращает null без срыва обхода.
 */
export async function loadWeakQuestionIndex(dbPath, index, { embeddingsPath = null } = {}) {
	const emb = embeddingsPath || resolveEmbeddingsPath(dbPath);
	if (emb && fs.existsSync(emb)) {
		const embMtime = Math.floor(fs.statSync(emb).mtimeMs);
		const weakCount = [...index.packs.values()].filter(p => (p.distinctiveThemes || 0) < WEAK_THEME_LIMIT).length;
		const cachePath = path.join(path.dirname(emb), 'weak-questions.cache.json.gz');
		try {
			if (fs.existsSync(cachePath)) {
				const cached = JSON.parse(gunzipSync(fs.readFileSync(cachePath)).toString('utf8'));
				if (cached?.v === 1 && cached.embMtime === embMtime && cached.weakPacks === weakCount) {
					return buildQuestionIndexFromPayload(cached);
				}
			}
		} catch {
			// повреждённый кэш — пересоберём
		}
		const payload = buildWeakQuestionPayload(dbPath, emb, index);
		payload.embMtime = embMtime;
		try {
			const gz = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 6 });
			const tmp = `${cachePath}.tmp-${process.pid}`;
			fs.writeFileSync(tmp, gz);
			fs.renameSync(tmp, cachePath);
		} catch {
			// права на запись кэша необязательны (например, read-only каталог)
		}
		return buildQuestionIndexFromPayload(payload);
	}

	if (!hasVpsConfig()) return null;

	try {
		const url = `${VPS_ENV.VPS_URL}/_internal/dict/weak-questions.json.gz`;
		const res = await fetch(url, {
			headers: { Authorization: `Bearer ${VPS_ENV.VPS_INTERNAL_TOKEN}` },
			signal: AbortSignal.timeout(45_000),
		});
		if (!res.ok) return null;
		const buf = Buffer.from(await res.arrayBuffer());
		const raw = buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : buf;
		const payload = JSON.parse(raw.toString('utf8'));
		return buildQuestionIndexFromPayload(payload);
	} catch {
		return null;
	}
}
