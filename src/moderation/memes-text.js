// Быстрый текстовый прогон мемности по всей библиотеке (`packages.rounds` →
// `gemini-decision-2` → `pack_memes`, шаг М4 nsfw-moderation.md, разделы 17.3 и 17.9).
//
// Работает без скачивания архивов и без переразметки `analyze.js` (не поднимает
// `topicsVersion`): берёт готовые названия раундов, тем и короткие выжимки ответов
// из `packages.rounds` в read-only режиме, спрашивает `gemini-decision-2` по одному
// вопросу `choice` (`plain`/`meme`) на каждую тему с компактными критериями
// (`~2–3K` токенов/пак вместо `6,3K`, ~15К паков за 1–1,5 суток при 50K TPM).
//
// Результаты кэшируются в `media_verdicts` по SHA-256 от `rounds` + версии рубрики
// (`detector = 'gemini-decision-2:meme-text'`), поэтому повторный запуск (даже с
// `--force`) делает 0 запросов API. При записи в `pack_memes` уже посчитанный
// визуальный `media_share` (из М3) и ручные решения не затираются.
//
// Только Node (в cf/src/** не импортируется).

import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import { jsonOrDefault, packKey } from '../keys.js';
import { callDecisions, isDecisionDead } from '../gemini/decisions.js';
import { getLastTransportError, getTransportErrorStreak, keyTagOf } from '../gemini/transport.js';
import { purgeVpsCache } from '../../scripts/deploy/d1.js';
import { MOD_CONFIG } from './config.js';
import { MEME_RUBRIC_VERSION, MEME_TEXT_RUBRIC } from './meme-prompt.js';
import { otherMemesShareOf } from './queue.js';
import { openModerationStore } from './store.js';
import { computePackTextMemes } from './verdict.js';
import { MEME_ALGO_VERSION } from './version.js';

export const MEME_TEXT_DETECTOR = `${MOD_CONFIG.decisionModel}:meme-text`;
const MEME_TEXT_DETECTOR_VER = `mt${MEME_RUBRIC_VERSION}n`;
const MAX_THEMES_PER_CALL = 120;
const MAX_SAMPLE_CHARS = 100;
const REMOTE_SYNC_BATCH = 25;
const MEME_TEXT_NET_STREAK_LIMIT = 10;

function parseArgs(argv) {
	const opts = {
		packIds: null,
		limit: 0,
		minutes: 0,
		dry: false,
		force: false,
		status: false,
		keyMode: 'auto', // auto | main | mod
	};

	for (const arg of argv) {
		if (arg === '--dry') opts.dry = true;
		else if (arg === '--force') opts.force = true;
		else if (arg === '--status') opts.status = true;
		else if (arg.startsWith('--packs=')) {
			opts.packIds = arg.slice(8).split(/[,\s]+/).map(Number).filter(n => Number.isFinite(n) && n > 0);
		} else if (arg.startsWith('--limit=')) {
			opts.limit = Math.max(0, Math.trunc(Number(arg.slice(8)) || 0));
		} else if (arg.startsWith('--minutes=')) {
			opts.minutes = Math.max(0, Number(arg.slice(10)) || 0);
		} else if (arg.startsWith('--key=')) {
			opts.keyMode = arg.slice(6).trim().toLowerCase();
		}
	}

	return opts;
}

function resolveApiKey(keyMode) {
	if (keyMode === 'mod') return config.geminiModKey;
	if (keyMode === 'main') return config.geminiKey;
	return config.geminiKey || config.geminiModKey;
}

/** Собрать плоский список тем из `packages.rounds` (поддерживает и строки, и объекты). */
export function extractFlatThemes(roundsRaw) {
	const rounds = jsonOrDefault(roundsRaw, []);
	const themes = [];

	if (!Array.isArray(rounds)) {
		return themes;
	}

	rounds.forEach((round, roundIndex) => {
		const roundName = String(round?.name ?? `Раунд ${roundIndex + 1}`).trim().slice(0, 60);
		const list = Array.isArray(round?.themes) ? round.themes : [];

		list.forEach((theme, themeIndex) => {
			const isObj = theme && typeof theme === 'object';
			const themeName = String(isObj ? (theme.name ?? '') : (theme ?? '')).trim().slice(0, 80);

			if (!themeName) {
				return;
			}

			const rawSample = isObj ? String(theme.sample ?? '').replace(/\s+/g, ' ').trim() : '';
			const sample = rawSample.length > MAX_SAMPLE_CHARS
				? `${rawSample.slice(0, MAX_SAMPLE_CHARS - 1)}…`
				: rawSample;
			const questions = isObj && Number(theme.questions) > 0 ? Math.round(Number(theme.questions)) : 5;

			themes.push({
				idx: themes.length + 1,
				round: roundIndex,
				theme: themeIndex,
				roundName,
				themeName,
				sample,
				questions,
			});
		});
	});

	return themes;
}

/** Стабильный хеш текстового состава тем пака для кэша `media_verdicts`. */
function hashThemesInput(packName, flatThemes) {
	const body = [
		`v${MEME_RUBRIC_VERSION}:noul`,
		String(packName ?? '').trim(),
		...flatThemes.map(t => `${t.roundName}|${t.themeName}|${t.sample}|${t.questions}`),
	].join('\n');

	return `mtext:${crypto.createHash('sha256').update(body).digest('hex').slice(0, 32)}`;
}

/**
 * Оценить мемность тем одного пака через `gemini-decision-2` (с нарезкой по 120 тем
 * для редких паков-гигантов).
 */
export async function classifyPackThemesMeme(packName, flatThemes, { apiKey, model = MOD_CONFIG.decisionModel, onUsage } = {}) {
	if (flatThemes.length === 0) {
		return { themes: [], tokens: 0, requests: 0, quota: false, error: null };
	}

	const scored = [];
	let totalTokens = 0;
	let requests = 0;

	for (let offset = 0; offset < flatThemes.length; offset += MAX_THEMES_PER_CALL) {
		const slice = flatThemes.slice(offset, offset + MAX_THEMES_PER_CALL);
		const lines = [`Пак: «${String(packName ?? '').slice(0, 90)}»`];
		const questions = {};

		slice.forEach((item, localIndex) => {
			const n = localIndex + 1;
			lines.push(`${n}. [${item.roundName}] ${item.themeName}${item.sample ? ` — ${item.sample}` : ''}`);
			questions[`t${n}`] = {
				type: 'noul',
				instructions: `Тема ${n} мемная (meme по рубрике выше)?`,
			};
		});

		const input = [{
			type: 'text',
			text: `${MEME_TEXT_RUBRIC}\n\n${lines.join('\n')}`,
		}];

		requests++;
		const res = await callDecisions(model, { input, questions }, {
			apiKey,
			onRequest: onUsage,
		});

		totalTokens += Number(res.usage?.promptTokenCount ?? res.usage?.totalTokenCount ?? 0);

		if (res.quota) {
			return { themes: scored, tokens: totalTokens, requests, quota: true, error: res.error };
		}

		if (res.blocked) {
			return { themes: scored, tokens: totalTokens, requests, quota: false, blocked: res.blocked, error: null };
		}

		if (res.error || !res.value) {
			return { themes: scored, tokens: totalTokens, requests, quota: false, error: res.error ?? 'пустой ответ Decisions' };
		}

		slice.forEach((item, localIndex) => {
			const ans = res.value[`t${localIndex + 1}`];
			const pMeme = typeof ans?.noul === 'number'
				? ans.noul
				: Number(ans?.probabilities?.meme ?? (ans?.choice === 'meme' ? ans?.confidence : 0));
			scored.push({
				round: item.round,
				theme: item.theme,
				name: item.themeName,
				questions: item.questions,
				pMeme: Math.round((Number.isFinite(pMeme) ? pMeme : 0) * 10000) / 10000,
			});
		});
	}

	return { themes: scored, tokens: totalTokens, requests, quota: false, error: null };
}

/** Посчитать `textShare` и число мемных вопросов по массиву оценок тем. */
export function summarizeThemeMemeScores(scoredThemes, threshold = MOD_CONFIG.meme.pText) {
	let totalQ = 0;
	let memeQ = 0;
	let memeThemes = 0;
	const hitNames = [];

	for (const t of scoredThemes) {
		const q = Number(t.questions) > 0 ? Number(t.questions) : 0;
		totalQ += q;

		if (Number(t.pMeme) >= threshold) {
			memeQ += q;
			memeThemes++;
			if (hitNames.length < 6 && t.name) {
				hitNames.push(t.name);
			}
		}
	}

	return {
		textShare: totalQ > 0 ? memeQ / totalQ : 0,
		memeQuestions: memeQ,
		totalQuestions: totalQ,
		memeThemes,
		totalThemes: scoredThemes.length,
		hitNames,
	};
}

/** Выбрать очередь живых паков из `sibase.db` (read-only), у которых нет актуального `text_share`. */
function selectTextMemeQueue(store, { packIds = null, limit = 0, force = false } = {}) {
	const db = new DatabaseSync(config.dbPath, { readOnly: true });

	try {
		const memeMap = store.allPackMemes();

		if (Array.isArray(packIds) && packIds.length > 0) {
			const cleanIds = [...new Set(packIds.map(n => Math.trunc(Number(n))).filter(n => Number.isFinite(n) && n > 0))];

			if (cleanIds.length === 0) {
				return [];
			}

			const rows = db.prepare(`
				SELECT id, copy_of, source_key, name, file_name, question_count, other_kinds, rounds
				FROM packages
				WHERE id IN (${cleanIds.map(() => '?').join(',')})
			`).all(...cleanIds);

			const byId = new Map(rows.map(r => [r.id, r]));
			return cleanIds
				.map(id => byId.get(id))
				.filter(Boolean)
				.map(row => {
					const key = packKey(row);
					return {
						...row,
						packKey: key,
						otherMemesShare: otherMemesShareOf(row),
						existingMeme: memeMap.get(key) ?? null,
					};
				});
		}

		const rows = db.prepare(`
			SELECT p.id, p.copy_of, p.source_key, p.name, p.file_name, p.question_count, p.other_kinds, p.rounds,
				COALESCE(s.started_games * 1.0 / MAX(COALESCE(p.stats_twins, 1), 1), -1) AS popular_games,
				COALESCE((SELECT MAX(ps.subscriptions) FROM pack_steam ps WHERE ps.target_package_id = p.id AND ps.state = 'ok'), 0) AS steam_subs
			FROM packages p
			LEFT JOIN stats s ON s.package_id = p.id
			WHERE p.status = 'ok' AND p.copy_of IS NULL AND p.rounds IS NOT NULL AND p.rounds <> ''
			ORDER BY popular_games DESC, steam_subs DESC, p.id DESC
		`).all();

		const queue = [];

		for (const row of rows) {
			const key = packKey(row);
			const existing = memeMap.get(key) ?? null;

			if (!force && existing && existing.text_share !== null && existing.text_share !== undefined
				&& Number(existing.algo_ver) >= MEME_ALGO_VERSION) {
				continue;
			}

			queue.push({
				...row,
				packKey: key,
				otherMemesShare: otherMemesShareOf(row),
				existingMeme: existing,
			});

			if (limit > 0 && queue.length >= limit) {
				break;
			}
		}

		return queue;
	} finally {
		db.close();
	}
}

/** Главная точка входа CLI (`scripts/memes-text.js`). */
export async function runMemesText(argv = process.argv.slice(2), log = console.log) {
	const opts = parseArgs(argv);
	const store = openModerationStore();

	try {
		if (opts.status) {
			const db = new DatabaseSync(config.dbPath, { readOnly: true });
			let totalLive = 0;
			try {
				totalLive = db.prepare("SELECT COUNT(*) AS c FROM packages WHERE status = 'ok' AND copy_of IS NULL").get().c;
			} finally {
				db.close();
			}

			const withText = store.db.prepare('SELECT COUNT(*) AS c FROM pack_memes WHERE text_share IS NOT NULL').get().c;
			const withMedia = store.db.prepare('SELECT COUNT(*) AS c FROM pack_memes WHERE media_share IS NOT NULL').get().c;
			const states = store.db.prepare('SELECT state, COUNT(*) AS c FROM pack_memes GROUP BY state').all();
			const topMemes = store.db.prepare(`
				SELECT pack_key, text_share, media_share, total_share, state
				FROM pack_memes
				WHERE state IN ('meme', 'hint')
				ORDER BY total_share DESC
				LIMIT 10
			`).all();

			log('=== Состояние текстовой мемности (шаг М4) ===');
			log(`Живых оригиналов в sibase.db: ${totalLive}`);
			log(`Покрыто текстовым слоем (text_share): ${withText}/${totalLive} (${totalLive ? ((withText / totalLive) * 100).toFixed(1) : '0.0'}%)`);
			log(`Покрыто визуальным слоем (media_share): ${withMedia}`);
			log('Распределение состояний:', states.map(r => `${r.state}=${r.c}`).join(', ') || 'пусто');

			if (topMemes.length > 0) {
				log('Топ мемных паков:');
				for (const r of topMemes) {
					log(`  ${r.pack_key}: total=${Math.round(r.total_share * 100)}% (text=${r.text_share == null ? '—' : `${Math.round(r.text_share * 100)}%`}, media=${r.media_share == null ? '—' : `${Math.round(r.media_share * 100)}%`}) [${r.state}]`);
				}
			}

			return { totalLive, withText, withMedia, states };
		}

		const apiKey = resolveApiKey(opts.keyMode);

		if (!apiKey) {
			throw new Error('нет ключа Gemini (GEMINI_API_KEY / data/gemini-key.txt или GEMINI_MOD_KEY)');
		}

		const queue = selectTextMemeQueue(store, {
			packIds: opts.packIds,
			limit: opts.limit,
			force: opts.force,
		});

		if (queue.length === 0) {
			log('[мемы-текст] очередь пуста — все выбранные паки уже имеют актуальный text_share.');
			return { processed: 0, skipped: 0, cached: 0, failed: 0, requests: 0, tokens: 0 };
		}

		const started = Date.now();
		const deadline = opts.minutes > 0 ? started + opts.minutes * 60_000 : Infinity;
		const keyTag = keyTagOf(apiKey);
		const model = MOD_CONFIG.decisionModel;

		log(`[мемы-текст] старт: ${queue.length} паков, модель ${model}, ключ [${keyTag}]${opts.dry ? ' (--dry, без D1)' : ''}${opts.force ? ' (--force)' : ''}`);

		const totals = {
			processed: 0,
			skipped: 0,
			cached: 0,
			failed: 0,
			blocked: 0,
			requests: 0,
			tokens: 0,
			states: { plain: 0, hint: 0, meme: 0 },
		};

		const pendingRemote = [];
		const flushRemote = async () => {
			if (opts.dry || pendingRemote.length === 0) {
				pendingRemote.length = 0;
				return;
			}
			const batch = pendingRemote.splice(0, pendingRemote.length);
			await store.syncPackMemesBatchToRemote(batch);
		};

		const onUsage = info => {
			totals.requests++;
			store.recordUsage(keyTag, info.model, info);
		};

		for (const row of queue) {
			if (Date.now() >= deadline) {
				log('[мемы-текст] время запуска вышло — завершаюсь штатно.');
				break;
			}

			if (getTransportErrorStreak() >= MEME_TEXT_NET_STREAK_LIMIT) {
				log(`[мемы-текст] сеть/прокси Gemini недоступны (${getTransportErrorStreak()} сетевых ошибок подряд: ${getLastTransportError()}) — завершаюсь досрочно.`);
				break;
			}

			if (!opts.force && row.existingMeme && row.existingMeme.text_share !== null
				&& row.existingMeme.text_share !== undefined && Number(row.existingMeme.algo_ver) >= MEME_ALGO_VERSION) {
				totals.skipped++;
				continue;
			}

			const packName = String(row.name || row.file_name || `#${row.id}`).trim();
			const flatThemes = extractFlatThemes(row.rounds);

			if (flatThemes.length === 0) {
				const memes = computePackTextMemes({
					textShare: 0,
					otherMemesShare: row.otherMemesShare,
					memeQuestions: 0,
					totalQuestions: row.question_count || 0,
					existing: row.existingMeme,
				});
				store.savePackMemes(row.packKey, { ...memes, algoVer: MEME_ALGO_VERSION });
				pendingRemote.push({ packKey: row.packKey, memes: { ...memes, algoVer: MEME_ALGO_VERSION } });
				totals.processed++;
				totals.states[memes.state] = (totals.states[memes.state] ?? 0) + 1;
				continue;
			}

			const cacheKey = hashThemesInput(packName, flatThemes);
			const cachedRow = store.getVerdictBySha(cacheKey, MEME_TEXT_DETECTOR);
			let scoredThemes = null;
			let usedTokens = 0;
			let fromCache = false;

			if (cachedRow?.raw) {
				try {
					const parsed = JSON.parse(cachedRow.raw);
					if (Array.isArray(parsed?.themes)) {
						scoredThemes = parsed.themes;
						fromCache = true;
						totals.cached++;
					}
				} catch {
					// пересчитаем, если кэш битый
				}
			}

			if (!scoredThemes) {
				if (isDecisionDead(model, apiKey)) {
					log('[мемы-текст] суточная квота Decisions API исчерпана — завершаюсь штатно.');
					break;
				}

				const res = await classifyPackThemesMeme(packName, flatThemes, { apiKey, model, onUsage });
				usedTokens = res.tokens;
				totals.tokens += usedTokens;

				if (res.quota) {
					log(`[мемы-текст] квота исчерпана на паке #${row.id} — завершаюсь штатно.`);
					break;
				}

				if (res.blocked) {
					// В названии тем пака попался жёсткий контент, на который сработал фильтр —
					// фиксируем text_share = 0 (визуальный слой М3 покроет чистые кадры).
					totals.blocked++;
					scoredThemes = [];
					log(`  #${row.id} ${packName.slice(0, 42)}: фильтр Decisions (${res.blocked.slice(0, 60)}) — text=0%`);
				} else if (res.error) {
					totals.failed++;
					log(`  #${row.id} ${packName.slice(0, 42)}: ОШИБКА — ${res.error.slice(0, 120)}`);
					if (getTransportErrorStreak() >= MEME_TEXT_NET_STREAK_LIMIT) {
						log(`[мемы-текст] сеть/прокси Gemini недоступны (${getTransportErrorStreak()} сетевых ошибок подряд: ${getLastTransportError()}) — завершаюсь досрочно.`);
						break;
					}
					continue;
				} else {
					scoredThemes = res.themes;
					const sumPreview = summarizeThemeMemeScores(scoredThemes);
					store.saveMediaVerdict({
						crcKey: null,
						sha256: cacheKey,
						kind: 'text',
						detector: MEME_TEXT_DETECTOR,
						detectorVer: MEME_TEXT_DETECTOR_VER,
						algoVer: MEME_ALGO_VERSION,
						level: sumPreview.textShare >= MOD_CONFIG.meme.badgeShare ? 'meme' : 'plain',
						category: sumPreview.textShare >= MOD_CONFIG.meme.badgeShare ? 'meme' : 'none',
						confidence: sumPreview.textShare.toFixed(4),
						reason: sumPreview.hitNames.join('; ').slice(0, 200),
						raw: { themes: scoredThemes },
					});
				}
			}

			const summary = summarizeThemeMemeScores(scoredThemes);
			const memes = computePackTextMemes({
				textShare: summary.textShare,
				otherMemesShare: row.otherMemesShare,
				memeQuestions: summary.memeQuestions,
				totalQuestions: row.question_count || summary.totalQuestions,
				existing: row.existingMeme,
			});

			const record = {
				...memes,
				algoVer: MEME_ALGO_VERSION,
				checkedAt: Date.now(),
			};

			store.savePackMemes(row.packKey, record);
			pendingRemote.push({ packKey: row.packKey, memes: record });

			if (pendingRemote.length >= REMOTE_SYNC_BATCH) {
				await flushRemote();
			}

			totals.processed++;
			totals.states[memes.state] = (totals.states[memes.state] ?? 0) + 1;

			const mediaNote = memes.mediaShare != null ? `, media=${Math.round(memes.mediaShare * 100)}%` : '';
			const srcNote = fromCache ? 'кэш' : `${usedTokens} tok`;
			const hitsNote = summary.hitNames.length > 0 ? ` [${summary.hitNames.slice(0, 3).join('; ')}]` : '';
			log(`  #${row.id} ${packName.slice(0, 38)}: text=${Math.round(memes.textShare * 100)}% (${summary.memeThemes}/${summary.totalThemes})${mediaNote} → total=${Math.round(memes.totalShare * 100)}% (${memes.state}), ${srcNote}${hitsNote}`);
		}

		await flushRemote();

		if (!opts.dry && totals.processed > 0) {
			await purgeVpsCache().catch(() => {});
		}

		const elapsed = ((Date.now() - started) / 1000).toFixed(1);
		const avgTok = totals.requests > 0 ? Math.round(totals.tokens / totals.requests) : 0;
		log(`[мемы-текст] готово за ${elapsed}с: обработано ${totals.processed} (meme=${totals.states.meme}, hint=${totals.states.hint}, plain=${totals.states.plain}), из кэша ${totals.cached}, пропущено ${totals.skipped}, ошибок ${totals.failed}, запросов ${totals.requests}${avgTok ? ` (~${avgTok} tok/запрос)` : ''}`);
		return totals;
	} finally {
		store.close();
	}
}
