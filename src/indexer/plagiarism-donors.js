// Вопросы доноров для разбора плагиата: открыть архив пака-донора, разобрать
// его content.xml и оставить только те вопросы, что совпали с вопросами
// проверяемых паков.
//
// Разбор пака-вора показывает его вопрос целиком — текст, ответ, файлы с весом
// и CRC. Без такой же строки у донора сравнивать было не с чем: в колонке
// «У донора» стояло одно место — раунд и тема. А совпадение по отпечатку —
// это совпадение «скелета» (регистр, знаки, пробелы сведены, см. skeleton
// в src/plagiarism.js), и сами строки, и тем более файлы у двоих бывают разными.
//
// Работает только дома и в ночи: тянет сеть и архивы (см. withPackArchive
// в src/indexer/pipeline.js). Общий с Worker код сюда не ходит.

import { db } from '../db.js';
import { MUTE, questionFingerprint } from '../plagiarism.js';
import { parseContentXml } from '../siq.js';
import { retryNetwork, withPackArchive } from './pipeline.js';

const loadDonorPackRow = db.prepare(`
	SELECT id, name, file_name, source_key, url, vk_topic, vk_comment, status, indexed_at
	FROM packages
	WHERE id = ?
`);

/**
 * Что нужно от каждого донора: donorId → набор отпечатков. Собирается по всем
 * приговорам разом, чтобы архив донора открывался один раз на весь проход,
 * сколько бы паков у него ни списали.
 */
export function collectDonorNeeds(verdicts) {
	const needs = new Map();

	for (const verdict of verdicts) {
		for (const m of verdict?.matches ?? []) {
			if (!m.donorId) {
				continue;
			}

			let set = needs.get(m.donorId);

			if (!set) {
				set = new Set();
				needs.set(m.donorId, set);
			}

			set.add(m.fp);
		}
	}

	return needs;
}

/**
 * Загрузчик вопросов доноров с памятью на весь проход.
 *
 * @param {Map<number, Set<bigint>>} needs что брать у каждого донора (см. collectDonorNeeds)
 * @param {{ onArchive?: (archive: object, questions: object[]) => Promise<void> }} [opts]
 *   onArchive зовётся, пока архив донора открыт, — шаг выгрузки делает в нём
 *   AVIF-превью файлов донора
 * @returns {(donorId: number) => Promise<Map<bigint, object[]>|null>} отпечаток →
 *   вопросы донора с этим отпечатком; null, если архив недоступен
 */
export function createDonorQuestionLoader(needs, { onArchive = null } = {}) {
	const cache = new Map();

	return function load(donorId) {
		if (cache.has(donorId)) {
			return cache.get(donorId);
		}

		const work = (async () => {
			const wanted = needs.get(donorId);
			const row = loadDonorPackRow.get(donorId);

			if (!wanted || wanted.size === 0 || !row) {
				return null;
			}

			try {
				return await retryNetwork(() => withPackArchive(row, async archive => {
					const entry = archive.find('content.xml');

					if (!entry) {
						return null;
					}

					const parsed = parseContentXml(await archive.read(entry), archive.mediaSizes(), {
						entries: archive.entries,
						detailed: true,
					});

					const byFp = new Map();
					const kept = [];

					for (const q of parsed.questions ?? []) {
						const fp = questionFingerprint(q);

						if (fp === null || fp === MUTE || !wanted.has(fp)) {
							continue;
						}

						const list = byFp.get(fp) ?? [];
						list.push(q);
						byFp.set(fp, list);
						kept.push(q);
					}

					if (onArchive && kept.length > 0) {
						await onArchive(archive, kept);
					}

					return byFp;
				}), 2);
			} catch {
				// Донор умер, Steam не отдал манифест, ВК отказал — разбор вора
				// собирается и без него: в колонке донора останется место
				return null;
			}
		})();

		cache.set(donorId, work);
		return work;
	};
}

/** Загрузить вопросы всех доноров одного приговора. */
export async function loadDonorQuestionsFor(verdict, load) {
	const ids = [...new Set((verdict?.matches ?? []).map(m => m.donorId).filter(Boolean))];
	const out = new Map();

	for (const id of ids) {
		const byFp = await load(id);

		if (byFp) {
			out.set(id, byFp);
		}
	}

	return out;
}
