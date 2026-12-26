// Определение неиграбельных паков (одни и те же вопросы или пустые шаблонные вопросы).
//
// Чистый модуль без node:* — используется и индексатором (parse.js, recalc.js),
// и Worker'ом / сервером. Слишком короткие паки («мало вопросов») сюда намеренно
// не входят.

import { settings } from './settings.js';
import { PACK_KEY_SQL } from './keys.js';

/** Допустимые коды причин неиграбельности. */
export const UNPLAYABLE_REASONS = new Set(['same_questions', 'empty_questions', 'manual']);

/**
 * Эффективное состояние неиграбельности: ручное решение (manual_state) сильнее
 * автопрогона, пока файл пака не перезалит (manual_content_key совпадает с content_key).
 */
export const UNPLAYABLE_ACTIVE_SQL = `(
	CASE
		WHEN pu.manual_state IS NOT NULL AND pu.manual_state <> ''
			AND (pu.manual_content_key IS NULL OR pu.content_key IS NULL OR pu.manual_content_key = pu.content_key)
			THEN pu.manual_state = 'unplayable'
		ELSE pu.state = 'unplayable'
	END
)`;

/** Условие скрытия неиграбельных паков в библиотеке и статистике по умолчанию. */
export const HIDE_UNPLAYABLE_SQL = `NOT EXISTS (
	SELECT 1 FROM pack_unplayable pu
	WHERE pu.pack_key = ${PACK_KEY_SQL} AND ${UNPLAYABLE_ACTIVE_SQL}
)`;

/** Админский отбор «Только неиграбельные». */
export const ONLY_UNPLAYABLE_SQL = `EXISTS (
	SELECT 1 FROM pack_unplayable pu
	WHERE pu.pack_key = ${PACK_KEY_SQL} AND ${UNPLAYABLE_ACTIVE_SQL}
)`;

/**
 * Строка, приведённая к скелету (как в src/plagiarism.js): нижний регистр,
 * «ё» → «е», всё кроме букв и цифр схлопнуто в пробел.
 */
function skeleton(text) {
	return String(text ?? '')
		.toLowerCase()
		.replace(/ё/g, 'е')
		.replace(/[^\p{L}\p{N}]+/gu, ' ')
		.trim();
}

function decodeSafeName(value) {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

/**
 * Ключ версии содержимого пака для отслеживания перезаливов файла.
 * Меняется при замене архива (другой source_key, размер, число вопросов или file_ts).
 */
export function unplayableContentKey(row) {
	if (!row) {
		return null;
	}

	const source = String(row.source_key ?? '');
	const size = Number(row.size) || 0;
	const questions = Number(row.question_count ?? row.questionCount) || 0;
	const fileTs = Number(row.file_ts ?? row.fileTs) || 0;

	return `${source}|${size}|${questions}|${fileTs}`;
}

/**
 * Вынести вердикт по посчитанным метрикам пака.
 * Возвращает объект вердикта, если пак неиграбельный, или null — если играбельный.
 */
export function decideUnplayable(metrics, thresholds = settings) {
	const questionCount = Math.max(0, Math.trunc(Number(metrics?.questionCount) || 0));

	if (questionCount <= 0) {
		return null;
	}

	const uniqueQuestions = Math.max(0, Math.trunc(Number(metrics?.uniqueQuestions) || 0));
	const dupQuestions = Math.max(0, Math.trunc(Number(metrics?.dupQuestions) || 0));
	const emptyQuestions = Math.max(0, Math.trunc(Number(metrics?.emptyQuestions) || 0));
	const maxSame = Math.max(0, Math.trunc(Number(metrics?.maxSame) || 0));

	const dupShare = dupQuestions / questionCount;
	const emptyShare = emptyQuestions / questionCount;
	const combinedShare = (dupQuestions + emptyQuestions) / questionCount;
	const maxSameShare = maxSame / questionCount;

	let reason = null;

	// 1. Одни и те же вопросы (точный или мягкий порог с защитой от RPG-паков вроде #11831)
	if (
		dupShare >= thresholds.unplayableDupShare
		|| (
			dupShare >= thresholds.unplayableDupSoftShare
			&& (
				uniqueQuestions <= thresholds.unplayableDupSoftMaxUnique
				|| maxSameShare >= thresholds.unplayableDupSoftMinMaxSameShare
			)
		)
	) {
		reason = 'same_questions';
	} else if (emptyShare >= thresholds.unplayableEmptyShare) {
		// 2. Пустые шаблонные вопросы (≥ 70% вопросов без текста, медиа и ответа)
		reason = 'empty_questions';
	} else if (
		combinedShare >= thresholds.unplayableCombinedShare
		&& uniqueQuestions < thresholds.unplayableCombinedMaxUnique
	) {
		// 3. Смесь дублей и пустых занимает ≥ 50% и реальных вопросов осталось < 30
		reason = dupQuestions >= emptyQuestions ? 'same_questions' : 'empty_questions';
	}

	if (!reason) {
		return null;
	}

	return {
		state: 'unplayable',
		reason,
		questionCount,
		uniqueQuestions,
		dupQuestions,
		emptyQuestions,
		maxSame,
	};
}

function buildZipEntryIndex(entries) {
	if (!Array.isArray(entries) || entries.length === 0) {
		return null;
	}

	const byPath = new Map();
	const byBase = new Map();

	for (const entry of entries) {
		if (!entry?.name) {
			continue;
		}

		const decoded = decodeSafeName(entry.name);
		const lowerPath = decoded.toLowerCase();
		const lowerRaw = entry.name.toLowerCase();
		const base = decoded.split('/').pop().toLowerCase();

		if (!byPath.has(lowerPath)) {
			byPath.set(lowerPath, entry);
		}
		if (!byPath.has(lowerRaw)) {
			byPath.set(lowerRaw, entry);
		}
		if (base && !byBase.has(base)) {
			byBase.set(base, entry);
		}
	}

	return { byPath, byBase };
}

function resolveMediaSig(name, entryIndex) {
	const clean = String(name ?? '').replace(/^@/, '').trim();

	if (!clean) {
		return '';
	}

	if (entryIndex) {
		const lower = clean.toLowerCase();
		const base = clean.split('/').pop().toLowerCase();
		const entry = entryIndex.byPath.get(lower)
			?? entryIndex.byPath.get(`images/${base}`)
			?? entryIndex.byPath.get(`audio/${base}`)
			?? entryIndex.byPath.get(`video/${base}`)
			?? entryIndex.byBase.get(base);

		if (entry) {
			const size = entry.size || entry.compressedSize || 0;
			const crc = ((entry.crc ?? 0) >>> 0).toString(16).padStart(8, '0');
			return `${crc}:${size}`;
		}
	}

	return skeleton(clean);
}

/**
 * Точный анализ вопросов сразу при разборе .siq (src/indexer/parse.js).
 *
 * Включает CRC32 + размер приложенных файлов из оглавления ZIP:
 * - ловит медиа-тролль-паки, где одна и та же картинка/аудио скопирована
 *   под разными именами без текста и ответа;
 * - не даёт ложных срабатываний на CBR-аудио одинакового размера (#23353),
 *   потому что у разных треков разный CRC32.
 */
export function analyzeParsedQuestions(parsed, archiveEntries = null, thresholds = settings) {
	const questions = Array.isArray(parsed?.questions) ? parsed.questions : [];
	const questionCount = Math.max(Number(parsed?.questionCount) || 0, questions.length);

	if (questionCount <= 0) {
		return null;
	}

	const entryIndex = buildZipEntryIndex(archiveEntries);
	const counts = new Map();
	let emptyInParsed = 0;

	for (const q of questions) {
		const text = skeleton(q.text);
		const opts = skeleton(q.optionsText);
		const prompt = opts ? `${text} ${opts}`.trim() : text;
		const answer = skeleton(q.answer);
		const rawFiles = Array.isArray(q.mediaFiles)
			? q.mediaFiles
			: (q.media ? [q.media] : []);
		const files = rawFiles.filter(Boolean);

		if (prompt === '' && answer === '' && files.length === 0) {
			emptyInParsed++;
			continue;
		}

		const mediaSig = files.map(file => resolveMediaSig(file, entryIndex)).filter(Boolean).join('|');
		const key = `${prompt}\0${mediaSig}\0${answer}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}

	const emptyQuestions = emptyInParsed + Math.max(0, questionCount - questions.length);
	const nonEmpty = questions.length - emptyInParsed;
	const uniqueQuestions = counts.size;
	const dupQuestions = Math.max(0, nonEmpty - uniqueQuestions);
	let maxSame = 0;

	for (const count of counts.values()) {
		if (count > maxSame) {
			maxSame = count;
		}
	}

	return decideUnplayable({
		questionCount,
		uniqueQuestions,
		dupQuestions,
		emptyQuestions,
		maxSame,
	}, thresholds);
}

/**
 * Быстрый оффлайн-анализ по уже сохранённым двоичным отпечаткам pack_prints
 * (src/indexer/recalc.js). Не требует скачивания .siq.
 */
export function analyzePackPrints(blob, version = 5, questionCount = 0, archiveSize = 0, thresholds = settings) {
	const totalQuestions = Math.max(0, Math.trunc(Number(questionCount) || 0));

	if (totalQuestions <= 0) {
		return null;
	}

	const recSize = (Number(version) || 1) >= 2 ? 16 : 12;
	const bytes = blob instanceof Uint8Array ? blob : null;
	const totalRecords = bytes ? Math.floor(bytes.byteLength / recSize) : 0;

	const fpCounts = new Map();
	const muteBytesCounts = new Map();
	let nonMute = 0;
	let mute = 0;
	let sumMediaBytes = 0;

	if (bytes && totalRecords > 0) {
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

		for (let at = 0; at + recSize <= bytes.byteLength; at += recSize) {
			const fp = view.getBigUint64(at, false);
			const mediaBytes = recSize >= 16 ? view.getUint32(at + 12, false) : 0;
			sumMediaBytes += mediaBytes;

			if (fp === 0n) {
				mute++;
				if (mediaBytes > 0) {
					muteBytesCounts.set(mediaBytes, (muteBytesCounts.get(mediaBytes) ?? 0) + 1);
				}
			} else {
				nonMute++;
				fpCounts.set(fp, (fpCounts.get(fp) ?? 0) + 1);
			}
		}
	}

	const uniqueNonMute = fpCounts.size;
	let maxSame = 0;

	for (const count of fpCounts.values()) {
		if (count > maxSame) {
			maxSame = count;
		}
	}

	let dupQuestions = Math.max(0, nonMute - uniqueNonMute);
	let uniqueQuestions = uniqueNonMute + mute;

	// Ловушка #1: немые медиавопросы (MUTE, fp=0n) считаем дублями по весу файла
	// ТОЛЬКО если сумма весов медиа в >= 4 раза больше размера самого архива
	// (физически переиспользуется один файл) и одна группа весов >= 50% пака.
	if (mute > 1 && archiveSize > 0 && sumMediaBytes / archiveSize >= 4) {
		let maxMuteSame = 0;
		let muteDup = 0;

		for (const count of muteBytesCounts.values()) {
			if (count > maxMuteSame) {
				maxMuteSame = count;
			}
			if (count > 1) {
				muteDup += count - 1;
			}
		}

		if (maxMuteSame / totalQuestions >= 0.5) {
			dupQuestions += muteDup;
			uniqueQuestions = Math.max(0, uniqueQuestions - muteDup);
			if (maxMuteSame > maxSame) {
				maxSame = maxMuteSame;
			}
		}
	}

	const emptyQuestions = Math.max(0, totalQuestions - totalRecords);

	return decideUnplayable({
		questionCount: totalQuestions,
		uniqueQuestions,
		dupQuestions,
		emptyQuestions,
		maxSame,
	}, thresholds);
}
