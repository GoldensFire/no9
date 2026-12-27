// Извлечение и очистка содержательных текстовых вопросов из `content.xml`
// для семантического антиплагиата (шаг М5б, nsfw-moderation.md, раздел 17.4).
//
// Что делает:
//   1. Читает только `content.xml` архива через `withPackArchive` (без скачивания
//      тяжёлых медиафайлов — один быстрый range-запрос на пак, VK и Steam-only).
//   2. Выкидывает шаблонные приписки автора, повторяющиеся более чем в 50 %
//      вопросов одного пака (например, «если плохо грузит видео — играйте через браузер»).
//   3. Отсеивает короткие (< 45 знаков скелета) и шаблонные медиа-подсказки
//      («назовите аниме по кадру», «угадайте игру по скриншоту» и т. п.) — это
//      снимает >70 % базы и защищает эмбеддинги от шума.
//   4. Считает `exact_fp` (`questionFingerprint`) и `text_hash`, чтобы не тратить
//      квоту `gemini-embedding-2` и `gemini-decision-2` на точные дубликаты.
//
// Только Node (в cf/src/** не импортируется).

import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import { retryNetwork, withPackArchive } from '../indexer/pipeline.js';
import { MUTE, questionFingerprint, skeleton } from '../plagiarism.js';
import { parseContentXml } from '../siq.js';
import { closeSteamSession, openSteamPack } from '../steam/session.js';
import { openAuditStore } from './audit-store.js';

export const TEXT_EXTRACT_DEFAULTS = {
	minSkeletonLen: 45,
	boilerplateMinPackQuestions: 10,
	boilerplateShare: 0.5,
	maxEmbedChars: 600,
	concurrency: 4,
};

/** Шаблонные формулировки медиавопросов, которые сами по себе не содержат уникального факта. */
const TEMPLATE_PROMPT_RE = /^(?:назовите|угадайте|отгадайте|вспомните|скажите|определите|кто|что|откуда|какое|какой|какая|какие|из\s+какого|из\s+какой)\s+(?:это|этот|эта|эти|на\s+(?:картинке|фото|кадре|скрине|скриншоте|видео|экране)|по\s+(?:кадру|картинке|фото|скрину|скриншоту|видео|отрывку|музыке|звуку|треку|песне|опенингу|эндингу|голосу|цитате|описанию|силуэту|эмодзи)|аниме|игру|фильм|сериал|мультфильм|мультик|персонажа|героя|песню|трек|исполнителя|группу|автора|страну|город|флаг|бренд|логотип)(?:\s+(?:по\s+(?:кадру|картинке|фото|скрину|скриншоту|видео|отрывку|музыке|звуку|треку|песне|опенингу|эндингу|голосу|силуэту)|на\s+(?:картинке|фото|кадре|скрине|скриншоте|видео|экране)|из\s+(?:аниме|игры|фильма|сериала|мультфильма)))*$/iu;

const MEDIA_BOILERPLATE_HINTS = /\b(?:по\s+(?:кадру|картинке|фото|скрину|скриншоту|видео|отрывку|музыке|звуку|треку|опенингу|эндингу|голосу|мелодии)|на\s+(?:картинке|фото|кадре|скрине|скриншоте|видео|экране|изображении))\b/iu;

/** Разбить текст вопроса на смысловые фрагменты (строки / предложения) для поиска приписок автора. */
function splitFragments(text) {
	return String(text ?? '')
		.split(/(?:\r?\n+|\s*\|\s*|(?<=[.!?])\s+)/)
		.map(s => s.trim())
		.filter(Boolean);
}

/**
 * Найти шаблонные приписки автора, повторяющиеся более чем в 50 % вопросов пака
 * (например, про браузер/VPN, правила ответа, подпись автора).
 */
export function findPackBoilerplate(rawQuestions, {
	minPackQuestions = TEXT_EXTRACT_DEFAULTS.boilerplateMinPackQuestions,
	share = TEXT_EXTRACT_DEFAULTS.boilerplateShare,
} = {}) {
	const withText = rawQuestions.filter(q => String(q.text ?? '').trim().length > 0);

	if (withText.length < minPackQuestions) {
		return new Set();
	}

	const counts = new Map();

	for (const q of withText) {
		const seenInQ = new Set();

		for (const frag of splitFragments(q.text)) {
			const sk = skeleton(frag);
			if (sk.length < 12 || seenInQ.has(sk)) {
				continue;
			}
			seenInQ.add(sk);
			counts.set(sk, (counts.get(sk) ?? 0) + 1);
		}
	}

	const threshold = withText.length * share;
	const boilerplate = new Set();

	for (const [sk, count] of counts) {
		if (count > threshold) {
			boilerplate.add(sk);
		}
	}

	return boilerplate;
}

/** Убрать из текста вопроса найденные приписки автора. */
function stripBoilerplate(text, boilerplate) {
	if (!boilerplate || boilerplate.size === 0) {
		return { text: String(text ?? '').trim(), stripped: false };
	}

	const frags = splitFragments(text);
	const kept = [];
	let stripped = false;

	for (const frag of frags) {
		if (boilerplate.has(skeleton(frag))) {
			stripped = true;
		} else {
			kept.push(frag);
		}
	}

	return { text: kept.join(' ').trim(), stripped };
}

/** Проверить, не является ли очищенный текст голой шаблонной подсказкой к медиа. */
export function isTemplatePrompt(skel, hasMedia) {
	if (!skel) {
		return true;
	}

	if (TEMPLATE_PROMPT_RE.test(skel)) {
		return true;
	}

	// Если есть медиафайл, а сам текст короткий (<= 65 знаков) и явно просит угадать по кадру/музыке —
	// это не содержательный текстовый вопрос, его место в М5а (медиа-отпечатки), а не в М5б
	if (hasMedia && skel.length <= 65 && MEDIA_BOILERPLATE_HINTS.test(skel)) {
		return true;
	}

	return false;
}

/** Собрать компактный текст для `gemini-embedding-2` (вопрос + ответ). */
export function buildQuestionEmbedText(textClean, answer, maxChars = TEXT_EXTRACT_DEFAULTS.maxEmbedChars) {
	const q = String(textClean ?? '').replace(/\s+/g, ' ').trim();
	const a = String(answer ?? '').replace(/\s+/g, ' ').trim();
	const full = a ? `Вопрос: ${q}\nОтвет: ${a}` : `Вопрос: ${q}`;
	const sliced = full.length > maxChars ? full.slice(0, maxChars) : full;
	// Обрезка по UTF-16 code units может рассечь суррогатную пару (эмодзи) пополам,
	// оставив висячий суррогат \uD800-\uDFFF, на котором падают Rust-токенизаторы.
	return typeof sliced.toWellFormed === 'function'
		? sliced.toWellFormed()
		: sliced.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

/**
 * Разобрать `content.xml` и выделить содержательные текстовые вопросы для М5б.
 *
 * @param {Buffer} contentXml
 * @param {Map<string, number>|null} [mediaSizes]
 * @param {{minSkeletonLen?: number}} [options]
 */
export function extractSubstantialTextQuestions(contentXml, mediaSizes = null, options = {}) {
	const minLen = options.minSkeletonLen ?? TEXT_EXTRACT_DEFAULTS.minSkeletonLen;
	const parsed = parseContentXml(contentXml, mediaSizes);
	const contentHash = crypto.createHash('sha256').update(contentXml).digest('hex').slice(0, 24);

	const rawQuestions = parsed.questions ?? [];
	const boilerplate = findPackBoilerplate(rawQuestions);

	// Индекс названий раундов и тем
	const roundNames = new Map();
	const themeNames = new Map();

	(parsed.rounds ?? []).forEach((round, rIdx) => {
		roundNames.set(rIdx, String(round?.name ?? `Раунд ${rIdx + 1}`));
		(round?.themes ?? []).forEach((theme, tIdx) => {
			themeNames.set(`${rIdx}:${tIdx}`, String(theme?.name ?? `Тема ${tIdx + 1}`));
		});
	});

	const perThemeCounter = new Map();
	const kept = [];
	let strippedCount = 0;

	for (const q of rawQuestions) {
		const tKey = `${q.round}:${q.theme}`;
		const qIdx = perThemeCounter.get(tKey) ?? 0;
		perThemeCounter.set(tKey, qIdx + 1);

		const combinedRaw = [q.text, q.optionsText].filter(Boolean).join(' ').trim();

		if (!combinedRaw) {
			continue;
		}

		const { text: textClean, stripped } = stripBoilerplate(combinedRaw, boilerplate);

		if (stripped) {
			strippedCount++;
		}

		const skel = skeleton(textClean);
		const hasMedia = Boolean(String(q.media ?? '').trim());

		if (skel.length < minLen || isTemplatePrompt(skel, hasMedia)) {
			continue;
		}

		const answer = String(q.answer ?? '').replace(/\s+/g, ' ').trim();
		const answerNorm = skeleton(answer);
		const fp = questionFingerprint(q);
		const exactFp = fp !== null && fp !== MUTE ? fp.toString() : null;
		const textHash = crypto
			.createHash('sha256')
			.update(`${skel}\0${answerNorm}`)
			.digest('hex')
			.slice(0, 32);

		kept.push({
			round: q.round,
			theme: q.theme,
			question: qIdx,
			roundName: roundNames.get(q.round) ?? '',
			themeName: themeNames.get(tKey) ?? '',
			text: combinedRaw,
			answer,
			textClean,
			answerNorm,
			exactFp,
			textHash,
		});
	}

	return {
		contentHash,
		totalQuestions: rawQuestions.length,
		strippedBoilerplate: strippedCount,
		boilerplatePhrases: boilerplate.size,
		questions: kept,
	};
}

/** Построить карту размеров медиафайлов из оглавления архива (для точного exactFp). */
function archiveMediaSizes(archive) {
	const sizes = new Map();

	for (const entry of archive.entries ?? []) {
		const base = String(entry.name ?? '').split('/').pop().toLowerCase();
		if (base && !sizes.has(base)) {
			sizes.set(base, entry.size ?? 0);
		}
	}

	return sizes;
}

/**
 * Извлечь содержательные текстовые вопросы для выбранных паков (или очереди неизвлечённых)
 * в `data/embeddings.db` (читает только `content.xml` через `withPackArchive`).
 */
export async function runExtractTexts({
	packIds = null,
	limit = 0,
	minutes = 0,
	force = false,
	concurrency = TEXT_EXTRACT_DEFAULTS.concurrency,
	minSkeletonLen = TEXT_EXTRACT_DEFAULTS.minSkeletonLen,
	log = console.log,
} = {}) {
	const auditStore = openAuditStore();
	const siDb = new DatabaseSync(config.dbPath, { readOnly: true });
	const started = Date.now();
	const deadline = minutes > 0 ? started + minutes * 60_000 : Infinity;

	try {
		const existingStates = auditStore.allPackTextStates();
		const cleanIds = Array.isArray(packIds) && packIds.length > 0
			? [...new Set(packIds.map(n => Math.trunc(Number(n))).filter(n => Number.isFinite(n) && n > 0))]
			: null;

		let rows;

		if (cleanIds) {
			rows = siDb.prepare(`
				SELECT id, name, file_name, source_key, url, size, status
				FROM packages
				WHERE id IN (${cleanIds.map(() => '?').join(',')})
			`).all(...cleanIds);
			const byId = new Map(rows.map(r => [r.id, r]));
			rows = cleanIds.map(id => byId.get(id)).filter(Boolean);
		} else {
			rows = siDb.prepare(`
				SELECT id, name, file_name, source_key, url, size, status
				FROM packages
				WHERE status = 'ok' AND copy_of IS NULL
				ORDER BY id DESC
			`).all();
		}

		const queue = [];

		for (const row of rows) {
			if (!force && existingStates.has(row.id)) {
				continue;
			}

			queue.push(row);

			if (limit > 0 && queue.length >= limit) {
				break;
			}
		}

		if (queue.length === 0) {
			log('[плагиат-текст] все выбранные паки уже разобраны в embeddings.db.');
			return { extracted: 0, skipped: rows.length, failed: 0, keptQuestions: 0 };
		}

		log(`[плагиат-текст] извлечение content.xml: ${queue.length} паков (потоков=${concurrency}, мин. скелет=${minSkeletonLen})`);

		// Карта живых Steam-зеркал для ВК-паков (если ВК-ссылка недоступна, читаем content.xml из SteamPipe)
		const steamMirrors = new Map();
		for (const m of siDb.prepare(`
			SELECT target_package_id AS pack_id, steam_id, hcontent
			FROM pack_steam
			WHERE state = 'ok' AND target_package_id IS NOT NULL AND hcontent IS NOT NULL AND hcontent <> '0'
		`).all()) {
			if (!steamMirrors.has(m.pack_id)) {
				steamMirrors.set(m.pack_id, { steamId: m.steam_id, hcontent: m.hcontent });
			}
		}

		const extractFromArchive = async archive => {
			const contentEntry = archive.find('content.xml');
			if (!contentEntry) {
				throw new Error('в архиве нет content.xml');
			}
			const xml = await archive.read(contentEntry);
			const sizes = archiveMediaSizes(archive);
			return extractSubstantialTextQuestions(xml, sizes, { minSkeletonLen });
		};

		const totals = { extracted: 0, failed: 0, totalQuestions: 0, keptQuestions: 0, strippedBoilerplate: 0 };
		let cursor = 0;

		const worker = async () => {
			while (cursor < queue.length && Date.now() < deadline) {
				const row = queue[cursor++];

				try {
					let extracted;
					const mirror = !String(row.source_key ?? '').startsWith('steam:') ? steamMirrors.get(row.id) : null;
					try {
						extracted = await retryNetwork(() => withPackArchive(row, extractFromArchive));
					} catch (vkErr) {
						if (!mirror) throw vkErr;
						extracted = await retryNetwork(async () => {
							const archive = await openSteamPack(mirror);
							return extractFromArchive(archive);
						});
					}

					auditStore.savePackQuestions(row.id, extracted, extracted.questions);
					totals.extracted++;
					totals.totalQuestions += extracted.totalQuestions;
					totals.keptQuestions += extracted.questions.length;
					totals.strippedBoilerplate += extracted.strippedBoilerplate;

					const bpNote = extracted.boilerplatePhrases > 0 ? `, приписок-${extracted.boilerplatePhrases}` : '';
					log(`  #${row.id} ${String(row.name || row.file_name || '').slice(0, 38)}: оставлено ${extracted.questions.length}/${extracted.totalQuestions} текст. вопр.${bpNote}`);
				} catch (error) {
					totals.failed++;
					log(`  #${row.id} ${String(row.name || '').slice(0, 38)}: ОШИБКА — ${String(error?.message ?? error).slice(0, 120)}`);
				}
			}
		};

		const workers = Array.from({ length: Math.min(concurrency, queue.length) }, () => worker());
		await Promise.all(workers);

		const sec = ((Date.now() - started) / 1000).toFixed(1);
		log(`[плагиат-текст] готово за ${sec}с: паков ${totals.extracted} (ошибок ${totals.failed}), вопросов ${totals.keptQuestions}/${totals.totalQuestions}, очищено приписок ${totals.strippedBoilerplate}`);
		return totals;
	} finally {
		siDb.close();
		closeSteamSession();
		auditStore.close();
	}
}
