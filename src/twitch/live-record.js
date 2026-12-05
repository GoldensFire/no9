// Автозапись прямых эфиров Twitch со своими паками (Вариант B).
//
// Как работает:
//   1. При запуске определяет «свои» паки хозяина сайта (src/twitch/owner-packs.js)
//      и строит полный словарь тем библиотеки (buildIndex) — глобальная редкость
//      тем across ~15 тыс. паков отсекает общие «Аниме»/«Музыка» и позволяет
//      надёжно замечать переход стримера на чужой пак.
//   2. Каждые --poll секунд (по умолчанию 120 с) опрашивает живые стримы
//      категории SIGame и RU Just Chatting через безключевой Twitch GQL,
//      снимает по 1 свежему кадру без рекламы и прогоняет через Tesseract.
//   3. Как только у канала опознан свой пак (≥ 2 редкие темы, или название + тема,
//      или экран названия пака внутри SIGame) — мгновенно стартует streamlink.
//   4. Пока идёт запись, раз в --check секунд (по умолчанию 180 с) снимает кадр
//      с хвоста растущего .ts-файла (без лишнего трафика): следит за ботом
//      Леонардо да Винчи, переходом на другой свой/чужой пак или выходом из SIGame.
//   5. По завершении игры/эфира или по Ctrl+C аккуратно останавливает streamlink,
//      ремуксит .ts в .mp4 (-c copy -movflags +faststart) и кладёт рядом .json.
//
// Точка входа: scripts/live-record.js.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildIndex } from './index.js';
import { fetchLiveStreams, grabLiveFrame, grabTailFrame } from './live-discover.js';
import { formatBytes, formatDuration, LiveRecorder } from './live-recorder.js';
import { analyzeFrame } from './match.js';
import { linesOf, ocrPool, ocrWorkers } from './ocr.js';
import { resolveTargetPacks } from './owner-packs.js';
import { inspectShowman, judgeHostBot } from './showman.js';
import { collectHits, collectNames, judge } from './verdict.js';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const STREAMLINK = process.env.STREAMLINK || 'streamlink';

/** Сколько храним недавние кадры просматриваемого канала для накопления тем (20 мин). */
const HISTORY_WINDOW_MS = 20 * 60_000;
const MAX_HISTORY_FRAMES = 15;
/** Через сколько убираем из памяти ушедший в офлайн канал (15 мин). */
const OFFLINE_PRUNE_MS = 15 * 60_000;
/** Пауза перед повторным стартом того же пака в том же эфире после остановки. */
const RETRIGGER_COOLDOWN_MS = 15 * 60_000;
const SKIP_COOLDOWN_MS = 45 * 60_000;

function nowTime() {
	return new Date().toLocaleTimeString('ru-RU', { hour12: false });
}

/*
 * Ключи запуска:
 *   --out=папка         куда сохранять записи (по умолчанию data/recordings или LIVE_RECORD_DIR)
 *   --db=путь           база паков (по умолчанию data/sibase.db)
 *   --poll=сек          период опроса живых стримов (по умолчанию 120 с)
 *   --check=сек         период проверки идущей записи (по умолчанию 180 с)
 *   --quality=строка    качество streamlink (по умолчанию 720p60,720p,best)
 *   --max-rec=N         максимум одновременных записей (по умолчанию 4)
 *   --max-hours=N       максимальная длина одной записи в часах (по умолчанию 6)
 *   --no-sigame-stop=N  сколько проверок подряд без SIGame до стопа (по умолчанию 5)
 *   --workers=N         сколько каналов проверять параллельно (по умолчанию min(4, CPU))
 *   --packs=222,385     отслеживать конкретные номера паков вместо автосписка хозяина
 *   --author=имя        отслеживать паки указанного автора
 *   --pull-owner        обновить список привязок хозяина из D1 перед запуском
 *   --channels=a,b      смотреть только перечисленные каналы Twitch (удобно для теста)
 *   --no-jc             не опрашивать RU Just Chatting (только категория SIGame)
 *   --no-title-start    не стартовать запись по одному экрану названия (ждать темы)
 *   --skip-bot          отменять/пропускать записи, где ведущий — бот Леонардо да Винчи
 *   --encode            после записи сжимать в 720p30 H.264 CRF 28 вместо -c copy
 *   --no-remux          оставлять сырой .ts без ремукса в .mp4
 *   --keep-ts           не удалять .ts после успешного ремукса в .mp4
 *   --dry               только опрос и OCR без запуска streamlink
 *   --once              выполнить 1 круг опроса и выйти
 *   --verbose           печатать подробности по каждому проверенному каналу
 */
export function options(argv = process.argv.slice(2)) {
	const a = Object.fromEntries(argv.map(s => {
		const m = /^--([^=]+)(?:=(.*))?$/.exec(s);
		return m ? [m[1], m[2] ?? true] : [s, true];
	}));
	const splitList = v => (v && v !== true ? String(v).split(/[\s,]+/).filter(Boolean) : null);
	return {
		outDir: path.resolve(root, a.out ? String(a.out) : (process.env.LIVE_RECORD_DIR || path.join('data', 'recordings'))),
		db: path.resolve(root, a.db ? String(a.db) : path.join('data', 'sibase.db')),
		pollSec: a.poll !== undefined ? Math.max(20, Number(a.poll)) : 120,
		checkSec: a.check !== undefined ? Math.max(30, Number(a.check)) : 180,
		quality: a.quality ? String(a.quality) : '720p60,720p,best',
		maxRec: a['max-rec'] !== undefined ? Math.max(1, Number(a['max-rec'])) : 4,
		maxHours: a['max-hours'] !== undefined ? Math.max(0.5, Number(a['max-hours'])) : 6,
		noSigameStop: a['no-sigame-stop'] !== undefined ? Math.max(2, Number(a['no-sigame-stop'])) : 5,
		workers: a.workers !== undefined ? Math.max(1, Number(a.workers)) : Math.min(4, ocrWorkers()),
		packs: splitList(a.packs),
		authors: splitList(a.author || a.authors),
		pullOwner: !!a['pull-owner'],
		channels: splitList(a.channels),
		includeJustChatting: !a['no-jc'],
		titleOnlyStart: !a['no-title-start'],
		skipBot: !!a['skip-bot'],
		encode: !!a.encode,
		remux: !a['no-remux'],
		keepTs: !!a['keep-ts'],
		dry: !!a.dry,
		once: !!a.once,
		verbose: !!a.verbose,
	};
}

/**
 * Проверить, опознан ли на недавних кадрах канала один из целевых паков.
 *
 * @param {Array<{ t: number, matches: Array, names: Array, sign: boolean }>} frames
 * @param {Set<string>} targetKeys
 * @param {ReturnType<import('./index.js').buildIndex>} index
 * @param {{ excludeKey?: string|null, allowTitleOnly?: boolean }} [opts]
 */
export function evaluateOwnerMatch(frames, targetKeys, index, { excludeKey = null, allowTitleOnly = true } = {}) {
	if (!frames.length || !targetKeys.size) return null;
	const hits = collectHits(frames);
	const names = collectNames(frames);
	const latest = frames.at(-1);

	const candidates = [];
	for (const key of targetKeys) {
		if (excludeKey && key === excludeKey) continue;
		const distHits = [];
		const allHits = [];
		for (const h of hits.values()) {
			if (!h.th.packs.includes(key)) continue;
			allHits.push(h);
			if (h.th.distinctive) distHits.push(h);
		}
		const nameHit = names.get(key) || null;
		if (!distHits.length && !nameHit) continue;
		candidates.push({
			key,
			pack: index.packs.get(key),
			distHits,
			allHits,
			nameHit,
		});
	}

	if (!candidates.length) return null;
	candidates.sort((a, b) =>
		b.distHits.length - a.distHits.length
		|| (b.nameHit ? 1 : 0) - (a.nameHit ? 1 : 0)
		|| b.allHits.length - a.allHits.length
		|| (a.pack?.id ?? 0) - (b.pack?.id ?? 0),
	);

	const best = candidates[0];
	const themeNames = best.allHits.map(h => h.th.name);

	if (best.distHits.length >= 2) {
		return {
			key: best.key,
			packName: best.pack?.name || `#${best.key}`,
			themes: themeNames,
			startedByTitleOnly: false,
			reason: `${best.distHits.length} тем (${best.distHits.slice(0, 3).map(h => h.th.name).join('; ')})`,
		};
	}

	if (best.nameHit && best.allHits.length >= 1) {
		return {
			key: best.key,
			packName: best.pack?.name || `#${best.key}`,
			themes: themeNames,
			startedByTitleOnly: false,
			reason: `название «${best.nameHit.seen}» + тема «${best.allHits[0].th.name}»`,
		};
	}

	if (allowTitleOnly && best.nameHit && best.nameHit.d <= 1 && latest?.sign) {
		return {
			key: best.key,
			packName: best.pack?.name || `#${best.key}`,
			themes: [],
			startedByTitleOnly: true,
			reason: `экран названия «${best.nameHit.seen}»`,
		};
	}

	return null;
}

async function checkTool(bin, arg, label) {
	try {
		await execFileAsync(bin, [arg], { timeout: 10_000, windowsHide: true });
	} catch (e) {
		throw new Error(`Не найден инструмент ${label} (${bin}): ${e.message}`);
	}
}

async function verifyTools(dry) {
	await checkTool(FFMPEG, '-version', 'ffmpeg');
	await checkTool('tesseract', '--version', 'tesseract');
	if (!dry) await checkTool(STREAMLINK, '--version', 'streamlink');
}

export async function runLiveRecord(o = options()) {
	const log = msg => console.log(`[${nowTime()}] ${msg}`);

	if (!fs.existsSync(o.db)) {
		throw new Error(`База паков не найдена: ${o.db}`);
	}

	await verifyTools(o.dry);

	const target = await resolveTargetPacks(o.db, {
		pullRemote: o.pullOwner,
		packs: o.packs,
		authors: o.authors,
	});
	if (!target.keys.size) {
		throw new Error('Не найдено ни одного целевого пака. Проверьте .wrangler/plagiarism-immunity.json или передайте --packs=... / --author=...');
	}

	log(`целевые паки (${target.source}): ${target.packs.length} шт.`);
	for (const p of target.packs) {
		console.log(`   #${p.id} [${p.key}] ${p.name}`);
	}

	const index = buildIndex(o.db);
	log(`словарь библиотеки: ${index.packs.size} паков, ${index.themes.length} тем (${index.ms} мс)`);
	log(`режим: ${o.dry ? 'DRY-RUN (без записи)' : `LIVE-ЗАПИСЬ → ${o.outDir}`}`);
	log(`опрос каждые ${o.pollSec} с · проверка записи каждые ${o.checkSec} с · качество ${o.quality} · воркеров OCR: ${o.workers}${o.encode ? ' · сжатие 720p30' : ''}${o.skipBot ? ' · без бота Леонардо' : ''}`);

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twitch-live-'));
	const recognize = ocrPool(o.workers);

	/** @type {Map<string, { lastSeen: number, streamId: string, frames: Array }>} */
	const channelHistory = new Map();
	/** @type {Map<string, number>} `${channel}:${streamId}:${packKey}` -> cooldownUntilMs */
	const cooldowns = new Map();

	const setCooldown = (channel, streamId, packKey, ms = RETRIGGER_COOLDOWN_MS) => {
		cooldowns.set(`${channel}:${streamId || ''}:${packKey}`, Date.now() + ms);
	};
	const isOnCooldown = (channel, streamId, packKey) => {
		const until = cooldowns.get(`${channel}:${streamId || ''}:${packKey}`);
		if (!until) return false;
		if (Date.now() >= until) {
			cooldowns.delete(`${channel}:${streamId || ''}:${packKey}`);
			return false;
		}
		return true;
	};

	const recorder = new LiveRecorder({
		outDir: o.outDir,
		tmpDir,
		quality: o.quality,
		remux: o.remux,
		encode: o.encode,
		keepTs: o.keepTs,
		maxConcurrent: o.maxRec,
		log,
		onFinished: summary => {
			channelHistory.delete(summary.channel);
			const cd = (summary.stopReason === 'unconfirmed_title' || summary.stopReason === 'host_bot')
				? SKIP_COOLDOWN_MS
				: RETRIGGER_COOLDOWN_MS;
			setCooldown(summary.channel, summary.streamId, summary.packKey, cd);
		},
	});

	let stopRequested = false;
	const onSignal = () => {
		if (stopRequested) {
			console.log('\nПринудительный выход.');
			process.exit(130);
		}
		stopRequested = true;
		log('⏹ Получен сигнал остановки — завершаю активные записи и ремукс… (повторный Ctrl+C — немедленный выход)');
	};
	process.on('SIGINT', onSignal);
	process.on('SIGTERM', onSignal);

	const sleepInterruptible = async ms => {
		const until = Date.now() + ms;
		while (!stopRequested && Date.now() < until) {
			await new Promise(res => setTimeout(res, Math.min(1000, until - Date.now())));
		}
	};

	let frameSeq = 0;

	async function inspectLiveCandidate(stream) {
		const { channel } = stream;
		const png = path.join(tmpDir, `poll_${++frameSeq}_${channel}.png`);
		try {
			const shot = await grabLiveFrame(channel, png);
			const raw = await recognize(png);
			const lines = linesOf(raw);
			const an = analyzeFrame(lines, index);
			const host = shot.rgb ? await inspectShowman(shot.rgb, lines, png, { cropTries: 0, maxCrops: 1, tmp: tmpDir }) : null;

			const now = Date.now();
			let hist = channelHistory.get(channel);
			if (!hist || (stream.id && hist.streamId && hist.streamId !== stream.id)) {
				hist = { lastSeen: now, streamId: stream.id, frames: [] };
				channelHistory.set(channel, hist);
			}
			hist.lastSeen = now;
			hist.streamId = stream.id || hist.streamId;

			const tSec = Math.round((now - (stream.startedAt || now)) / 1000);
			hist.frames.push({
				ts: now,
				t: Math.max(0, tSec),
				matches: an.matches,
				names: an.names,
				sign: an.sign,
				host,
			});
			hist.frames = hist.frames
				.filter(f => now - f.ts <= HISTORY_WINDOW_MS)
				.slice(-MAX_HISTORY_FRAMES);

			const hit = evaluateOwnerMatch(hist.frames, target.keys, index, {
				allowTitleOnly: o.titleOnlyStart,
			});

			if (o.verbose || hit) {
				const distNames = an.matches.filter(m => m.th.distinctive).map(m => m.th.name).slice(0, 3);
				const nameStr = an.names.map(n => n.seen).slice(0, 2);
				const botMark = host?.bot ? ' [бот?]' : '';
				log(`  · ${channel} (${stream.viewers} зр., ${shot.variant}): sign=${an.sign ? 'да' : 'нет'}${botMark}${distNames.length ? ` · темы: ${distNames.join(', ')}` : ''}${nameStr.length ? ` · назв: ${nameStr.join(', ')}` : ''}`);
			}

			if (!hit) return { status: an.sign ? 'sigame' : 'other' };
			if (isOnCooldown(channel, stream.id, hit.key)) {
				if (o.verbose) log(`  ↺ ${channel}: пак #${hit.key} на паузе после недавней остановки`);
				return { status: 'cooldown' };
			}

			if (o.dry) {
				log(`🔔 [DRY] Записал бы ${channel} — пак #${hit.key} «${hit.packName}» (${hit.reason})`);
				return { status: 'matched' };
			}

			const initialFrames = hist.frames
				.filter(f => now - f.ts <= 5 * 60_000)
				.map(f => ({ ...f, t: 0 }));

			const started = recorder.start({
				channel,
				channelName: stream.channelName,
				streamId: stream.id,
				streamTitle: stream.title,
				packKey: hit.key,
				packName: hit.packName,
				triggerReason: hit.reason,
				startedByTitleOnly: hit.startedByTitleOnly,
				matchedThemes: hit.themes,
				initialFrames,
			});
			if (started) {
				channelHistory.delete(channel);
				return { status: 'started' };
			}
			return { status: 'limit' };
		} catch (e) {
			if (o.verbose && !e.offline) {
				log(`  · ${channel}: пропуск (${e.message})`);
			}
			return { status: 'error' };
		} finally {
			fs.rmSync(png, { force: true });
		}
	}

	async function checkActiveSession(session, liveStream) {
		const now = Date.now();
		if (now - session.lastCheckAt < o.checkSec * 1000) return;
		session.lastCheckAt = now;

		const elapsedSec = Math.round((now - session.startedAt) / 1000);
		if (elapsedSec >= o.maxHours * 3600) {
			log(`⏱ ${session.channel}: достигнут лимит ${o.maxHours} ч — останавливаю запись`);
			await recorder.stop(session.channel, 'max_hours');
			return;
		}

		const curSize = fs.existsSync(session.tsPath) ? fs.statSync(session.tsPath).size : 0;
		if (curSize <= session.lastSizeBytes) {
			session.stalledChecks++;
			if (session.stalledChecks >= 2) {
				log(`⚠ ${session.channel}: файл записи не растёт (${formatBytes(curSize)}) — останавливаю`);
				await recorder.stop(session.channel, 'stalled');
				return;
			}
		} else {
			session.stalledChecks = 0;
			session.lastSizeBytes = curSize;
		}

		const png = path.join(tmpDir, `rec_${++frameSeq}_${session.channel}.png`);
		try {
			let shot = await grabTailFrame(session.tsPath, png);
			let srcLabel = 'файл';
			if (!shot) {
				shot = await grabLiveFrame(session.channel, png);
				srcLabel = 'hls';
			}
			const raw = await recognize(png);
			const lines = linesOf(raw);
			const an = analyzeFrame(lines, index);
			const host = shot.rgb ? await inspectShowman(shot.rgb, lines, png, session.showmanState) : null;

			const frame = {
				t: elapsedSec,
				matches: an.matches,
				names: an.names,
				sign: an.sign,
				host,
			};
			session.frames.push(frame);
			session.recentChecks.push(frame);
			if (session.recentChecks.length > 5) session.recentChecks.shift();

			let ownHit = false;
			for (const m of an.matches) {
				if (m.th.packs.includes(session.packKey)) {
					session.matchedThemes.add(m.th.name);
					ownHit = true;
				}
			}
			for (const n of an.names) {
				if (n.name.packs.includes(session.packKey)) ownHit = true;
			}

			if (ownHit) {
				session.lastOwnHitAt = now;
				session.noSigameStreak = 0;
				session.otherPackStreak = 0;
			}

			const hb = judgeHostBot(session.frames, { from: 0, to: elapsedSec + 60 });
			const hostTag = hb === 1 ? ' [Бот Леонардо]' : host?.bot ? ' [бот?]' : '';
			log(`  🎥 ${session.channel} [#${session.packKey}, ${formatDuration(elapsedSec)}, ${formatBytes(curSize)}, ${srcLabel}]: sign=${an.sign ? 'да' : 'нет'}, своих тем=${session.matchedThemes.size}${hostTag}`);

			if (o.skipBot && hb === 1) {
				log(`🤖 ${session.channel}: подтверждён бот Леонардо да Винчи (--skip-bot) — отменяю запись`);
				await recorder.stop(session.channel, 'host_bot', { discard: true });
				return;
			}

			if (session.startedByTitleOnly && session.matchedThemes.size === 0 && session.recentChecks.length >= 3 && elapsedSec >= 600) {
				log(`🛑 ${session.channel}: за 10 мин после экрана названия не нашлось ни одной темы пака #${session.packKey} — отменяю ложный старт`);
				await recorder.stop(session.channel, 'unconfirmed_title', { discard: true });
				return;
			}

			// Проверяем, не переключился ли стример на ДРУГОЙ наш пак
			if (!ownHit) {
				const nextOwn = evaluateOwnerMatch(session.recentChecks.slice(-3), target.keys, index, {
					excludeKey: session.packKey,
					allowTitleOnly: false,
				});
				if (nextOwn) {
					log(`🔁 ${session.channel}: пошёл следующий наш пак #${nextOwn.key} «${nextOwn.packName}» (${nextOwn.reason}) — закрываю прошлую и стартую новую запись`);
					await recorder.stop(session.channel, 'switched_to_own_pack');
					if (!stopRequested) {
						recorder.start({
							channel: session.channel,
							channelName: liveStream?.channelName || session.channelName,
							streamId: liveStream?.id || session.streamId,
							streamTitle: liveStream?.title || session.streamTitle,
							packKey: nextOwn.key,
							packName: nextOwn.packName,
							triggerReason: nextOwn.reason,
							startedByTitleOnly: false,
							matchedThemes: nextOwn.themes,
							initialFrames: [{ ...frame, t: 0 }],
						});
					}
					return;
				}
			}

			// Проверяем переход на чужой пак по последним 5 проверкам
			const recentVerdict = judge(collectHits(session.recentChecks), index, collectNames(session.recentChecks));
			const foreign = recentVerdict.packs.find(p => p.key !== session.packKey && !target.keys.has(p.key));
			if (foreign && !ownHit) {
				session.otherPackStreak++;
				log(`  ↪ ${session.channel}: похож на чужой пак #${foreign.key} «${foreign.pack?.name || foreign.key}» (${foreign.themes} тем, подряд ${session.otherPackStreak}/2)`);
				if (session.otherPackStreak >= 2) {
					log(`🛑 ${session.channel}: начался чужой пак «${foreign.pack?.name || foreign.key}» — останавливаю запись`);
					await recorder.stop(session.channel, 'other_pack');
					return;
				}
			} else if (ownHit) {
				session.otherPackStreak = 0;
			}

			if (!an.sign) {
				session.noSigameStreak++;
				if (session.noSigameStreak >= o.noSigameStop) {
					log(`🛑 ${session.channel}: ${session.noSigameStreak} проверок подряд без SIGame — останавливаю запись`);
					await recorder.stop(session.channel, 'no_sigame');
					return;
				}
			} else {
				session.noSigameStreak = 0;
			}
		} catch (e) {
			if (e.offline) {
				log(`🛑 ${session.channel}: эфир завершился — останавливаю запись`);
				await recorder.stop(session.channel, 'stream_ended');
				return;
			}
			log(`  ⚠ ${session.channel}: не удалось проверить кадр (${e.message})`);
		} finally {
			fs.rmSync(png, { force: true });
		}
	}

	try {
		for (let round = 1; !stopRequested; round++) {
			const roundStart = Date.now();
			const disc = await fetchLiveStreams({
				includeJustChatting: o.includeJustChatting,
				channels: o.channels,
			});
			if (disc.errors.length) {
				log(`⚠ Ошибки опроса: ${disc.errors.join('; ')}`);
			}

			const liveMap = new Map(disc.streams.map(s => [s.channel, s]));

			// 1. Проверяем уже записываемые каналы (если подошло время checkSec)
			const active = recorder.activeList();
			for (const session of active) {
				if (stopRequested) break;
				await checkActiveSession(session, liveMap.get(session.channel) || null);
			}

			// 2. Проверяем остальные живые каналы параллельным пулом
			const candidates = disc.streams.filter(s => !recorder.has(s.channel));
			let idx = 0;
			let checked = 0;
			let sigameFrames = 0;
			let startedNow = 0;
			let errors = 0;

			const worker = async () => {
				while (!stopRequested && idx < candidates.length) {
					const stream = candidates[idx++];
					const r = await inspectLiveCandidate(stream);
					checked++;
					if (r.status === 'sigame') sigameFrames++;
					else if (r.status === 'started' || r.status === 'matched') { sigameFrames++; startedNow++; }
					else if (r.status === 'error') errors++;
				}
			};

			if (candidates.length > 0 && !stopRequested) {
				await Promise.all(Array.from({ length: Math.min(o.workers, candidates.length) }, worker));
			}

			// Чистим историю каналов, ушедших в офлайн
			const now = Date.now();
			for (const [ch, hist] of channelHistory) {
				if (!liveMap.has(ch) && now - hist.lastSeen > OFFLINE_PRUNE_MS) {
					channelHistory.delete(ch);
				}
			}

			const tookSec = ((Date.now() - roundStart) / 1000).toFixed(1);
			const activeAfter = recorder.activeCount();
			log(
				`Круг #${round} (${tookSec} с): в эфире ${disc.streams.length} `
				+ `(SIGame: ${disc.sigameCount}, JC: ${disc.jcCount}) · проверено ${checked}, `
				+ `с SIGame: ${sigameFrames}${errors ? `, сбоев: ${errors}` : ''}`
				+ `${startedNow ? `, НОВЫХ: ${startedNow}` : ''}`
				+ ` · активных записей: ${activeAfter}`,
			);

			if (o.once || stopRequested) break;

			const elapsedMs = Date.now() - roundStart;
			const waitMs = Math.max(5000, o.pollSec * 1000 - elapsedMs);
			await sleepInterruptible(waitMs);
		}
	} finally {
		process.off('SIGINT', onSignal);
		process.off('SIGTERM', onSignal);
		await recorder.stopAll('shutdown');
		fs.rmSync(tmpDir, { recursive: true, force: true });
		log('Live-рекордер остановлен.');
	}
}
