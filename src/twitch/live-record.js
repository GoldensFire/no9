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
import { checkLiveVodAvailability, fetchLiveStreams, grabLiveFrame, grabTailFrame } from './live-discover.js';
import {
	formatRadarDetectHtml,
	formatRadarFinishedHtml,
	getFreeDiskGB,
	isRcloneAvailable,
	readTelegramConfig,
	sendTelegramMessage,
	uploadRecordingWithRclone,
	writeRadarStateAtomic,
} from './live-notify.js';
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
/** Пауза между повторными пушами в Telegram про один и тот же пак на том же стриме (90 мин). */
const PUSH_COOLDOWN_MS = 90 * 60_000;
const MAX_RECENT_EVENTS = 30;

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
 *   --packs=222,385            отслеживать конкретные номера паков вместо автосписка хозяина
 *   --exclude-packs=2654,2906  исключить паки из радара (ни пуша в Telegram, ни записи)
 *   --always-record-topics=anime,music  тематики, которые пишем всегда (даже при наличии VOD)
 *   --always-record-packs=...  дополнительные номера паков, которые пишем всегда
 *   --skip-if-vod              не записывать, если канал сохраняет открытый VOD (кроме always-record)
 *   --min-free-gb=15           предохранитель места на диске в ГБ (0 = выкл)
 *   --rclone-remote=rem:dir    автовыгрузка готовых записей через rclone (или LIVE_RCLONE_REMOTE)
 *   --rclone-keep-local        не удалять локальный .mp4 после успешной выгрузки в rclone
 *   --state-file=путь          JSON-снимок состояния радара для /admin (или LIVE_STATE_FILE)
 *   --refresh-hours=6          раз в сколько часов перечитывать базу паков (0 = не обновлять)
 *   --author=имя               отслеживать паки указанного автора
 *   --pull-owner               обновить список привязок хозяина из D1 перед запуском
 *   --channels=a,b             смотреть только перечисленные каналы Twitch (удобно для теста)
 *   --no-jc                    не опрашивать RU Just Chatting (только категория SIGame)
 *   --no-title-start           не стартовать запись по одному экрану названия (ждать темы)
 *   --skip-bot                 удалять запись по итогам пака, если >50% вёл бот Леонардо да Винчи
 *   --encode                   после записи сжимать в 720p30 H.264 CRF 28 вместо -c copy
 *   --no-remux                 оставлять сырой .ts без ремукса в .mp4
 *   --keep-ts                  не удалять .ts после успешного ремукса в .mp4
 *   --dry                      только радар и OCR (без запуска streamlink; пуши в TG работают)
 *   --once                     выполнить 1 круг опроса и выйти
 *   --verbose                  печатать подробности по каждому проверенному каналу
 */
export function options(argv = process.argv.slice(2)) {
	const a = Object.fromEntries(argv.map(s => {
		const m = /^--([^=]+)(?:=(.*))?$/.exec(s);
		return m ? [m[1], m[2] ?? true] : [s, true];
	}));
	const splitList = v => (v && v !== true ? String(v).split(/[\s,]+/).filter(Boolean) : null);
	const rawExclude = a['exclude-packs'] ?? process.env.LIVE_EXCLUDE_PACKS;
	const rawAlwaysTopics = a['always-record-topics'] ?? process.env.LIVE_ALWAYS_RECORD_TOPICS ?? 'anime,music';
	const rawAlwaysPacks = a['always-record-packs'] ?? process.env.LIVE_ALWAYS_RECORD_PACKS;
	const rawMinFree = a['min-free-gb'] ?? process.env.LIVE_MIN_FREE_GB;
	const rawStateFile = a['state-file'] ?? process.env.LIVE_STATE_FILE;
	return {
		outDir: path.resolve(root, a.out ? String(a.out) : (process.env.LIVE_RECORD_DIR || path.join('data', 'recordings'))),
		db: path.resolve(root, a.db ? String(a.db) : (process.env.VPS_DB_PATH || path.join('data', 'sibase.db'))),
		pollSec: a.poll !== undefined ? Math.max(20, Number(a.poll)) : 120,
		checkSec: a.check !== undefined ? Math.max(30, Number(a.check)) : 180,
		quality: a.quality ? String(a.quality) : '720p60,720p,best',
		maxRec: a['max-rec'] !== undefined ? Math.max(1, Number(a['max-rec'])) : 4,
		maxHours: a['max-hours'] !== undefined ? Math.max(0.5, Number(a['max-hours'])) : 6,
		noSigameStop: a['no-sigame-stop'] !== undefined ? Math.max(2, Number(a['no-sigame-stop'])) : 5,
		workers: a.workers !== undefined ? Math.max(1, Number(a.workers)) : Math.min(4, ocrWorkers()),
		packs: splitList(a.packs),
		excludePacks: splitList(rawExclude),
		alwaysRecordTopics: new Set((splitList(rawAlwaysTopics) || []).map(s => s.toLowerCase())),
		alwaysRecordPacks: new Set((splitList(rawAlwaysPacks) || []).map(s => s.trim())),
		skipIfVod: Boolean(a['skip-if-vod'] && !a['no-skip-if-vod']),
		minFreeGb: rawMinFree !== undefined ? Math.max(0, Number(rawMinFree)) : 0,
		rcloneRemote: String(a['rclone-remote'] ?? process.env.LIVE_RCLONE_REMOTE ?? '').trim(),
		rcloneKeepLocal: Boolean(a['rclone-keep-local'] || process.env.LIVE_RCLONE_KEEP_LOCAL === '1'),
		stateFile: rawStateFile ? path.resolve(root, String(rawStateFile)) : '',
		refreshHours: a['refresh-hours'] !== undefined ? Math.max(0, Number(a['refresh-hours'])) : 6,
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
	const latestNames = latest ? collectNames([latest]) : new Map();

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

	const latestNameHit = latestNames.get(best.key) || null;
	if (allowTitleOnly && latestNameHit && latestNameHit.d <= 1 && latest?.sign) {
		return {
			key: best.key,
			packName: best.pack?.name || `#${best.key}`,
			themes: [],
			startedByTitleOnly: true,
			reason: `экран названия «${latestNameHit.seen}»`,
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

	let target = await resolveTargetPacks(o.db, {
		pullRemote: o.pullOwner,
		packs: o.packs,
		authors: o.authors,
		excludePacks: o.excludePacks,
	});
	if (!target.keys.size) {
		throw new Error('Не найдено ни одного целевого пака. Проверьте привязку хозяина в БД или .wrangler/plagiarism-immunity.json, либо передайте --packs=... / --author=...');
	}

	const isAlwaysRecordPack = packKey => {
		const meta = target.byKey.get(packKey);
		if (!meta) return false;
		if (o.alwaysRecordPacks.has(String(meta.id)) || o.alwaysRecordPacks.has(meta.key)) return true;
		return Boolean(meta.primaryTopic && o.alwaysRecordTopics.has(meta.primaryTopic));
	};

	const tgCfg = readTelegramConfig();
	const rcloneReady = o.rcloneRemote ? await isRcloneAvailable() : false;

	log(`целевые паки (${target.source}): ${target.packs.length} шт.${target.excluded.length ? ` (исключено: ${target.excluded.map(p => `#${p.id} ${p.name}`).join(', ')})` : ''}`);
	for (const p of target.packs) {
		const alwaysTag = isAlwaysRecordPack(p.key) ? ' [всегда писать]' : '';
		console.log(`   #${p.id} [${p.key}] (${p.primaryTopic || '—'}) ${p.name}${alwaysTag}`);
	}

	let index = buildIndex(o.db);
	let indexLoadedAt = Date.now();
	const startedAt = Date.now();
	log(`словарь библиотеки: ${index.packs.size} паков, ${index.themes.length} тем (${index.ms} мс)`);
	log(`режим: ${o.dry ? 'DRY-RUN (радар без записи)' : `ЖИВОЙ РАДАР + ТРАНЗИТНАЯ ЗАПИСЬ → ${o.outDir}`}`);
	log(
		`опрос каждые ${o.pollSec} с · проверка записи каждые ${o.checkSec} с · качество ${o.quality} · воркеров OCR: ${o.workers}`
		+ `${o.skipIfVod ? ` · пропуск при открытом VOD (кроме ${[...o.alwaysRecordTopics].join(',')})` : ''}`
		+ `${o.minFreeGb > 0 ? ` · квота диска ≥ ${o.minFreeGb} ГБ` : ''}`
		+ `${o.encode ? ' · сжатие 720p30' : ' · -c copy'}`
		+ `${o.skipBot ? ' · отмена при >50% бота Леонардо' : ''}`,
	);
	log(`Telegram-пуши: ${tgCfg.configured ? `включены (${tgCfg.relayUrl && !tgCfg.direct ? 'через relay' : 'напрямую'})` : 'не настроены (нет TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID)'}`);
	if (o.rcloneRemote) {
		log(`rclone-выгрузка: ${rcloneReady ? `${o.rcloneRemote}${o.rcloneKeepLocal ? ' (оставлять локально)' : ' (удалять после заливки)'}` : `НЕ НАЙДЕН бинарник rclone (цель ${o.rcloneRemote})`}`);
	}

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twitch-live-'));
	const recognize = ocrPool(o.workers);

	/** @type {Map<string, { lastSeen: number, streamId: string, frames: Array }>} */
	const channelHistory = new Map();
	/** @type {Map<string, number>} `${channel}:${streamId}:${packKey}` -> cooldownUntilMs */
	const cooldowns = new Map();
	/** @type {Array<object>} */
	const recentEvents = [];
	let lastRoundInfo = null;

	const pushEvent = ev => {
		recentEvents.unshift({ at: Date.now(), ...ev });
		if (recentEvents.length > MAX_RECENT_EVENTS) recentEvents.length = MAX_RECENT_EVENTS;
	};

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

	const notifyTg = async html => {
		if (!tgCfg.configured) return { ok: false, skipped: true };
		const res = await sendTelegramMessage(html);
		if (!res.ok && !res.skipped) {
			log(`⚠ Не удалось отправить пуш в Telegram: ${res.error}`);
		}
		return res;
	};

	let recorder;
	const persistState = (running = true) => {
		if (!o.stateFile) return;
		const freeDiskGB = getFreeDiskGB(o.outDir);
		writeRadarStateAtomic(o.stateFile, {
			running,
			pid: process.pid,
			startedAt,
			updatedAt: Date.now(),
			outDir: o.outDir,
			pollSec: o.pollSec,
			minFreeGb: o.minFreeGb,
			freeDiskGB,
			skipIfVod: o.skipIfVod,
			skipBot: o.skipBot,
			telegramConfigured: tgCfg.configured,
			rcloneRemote: o.rcloneRemote || null,
			rcloneReady,
			watchedPacksCount: target.packs.length,
			excludedPacks: target.excluded.map(p => ({ id: p.id, name: p.name })),
			alwaysRecordTopics: [...o.alwaysRecordTopics],
			lastRound: lastRoundInfo,
			activeRecordings: recorder ? recorder.activeList().map(s => ({
				channel: s.channel,
				channelName: s.channelName,
				packKey: s.packKey,
				packName: s.packName,
				startedAt: s.startedAt,
				durationSec: Math.round((Date.now() - s.startedAt) / 1000),
				sizeBytes: s.lastSizeBytes,
				themesCount: s.matchedThemes.size,
				reason: s.triggerReason,
			})) : [],
			recentEvents: recentEvents.slice(0, 15),
		});
	};

	recorder = new LiveRecorder({
		outDir: o.outDir,
		tmpDir,
		quality: o.quality,
		remux: o.remux,
		encode: o.encode,
		keepTs: o.keepTs,
		skipBot: o.skipBot,
		maxConcurrent: o.maxRec,
		log,
		onFinished: async summary => {
			channelHistory.delete(summary.channel);
			const cd = (summary.stopReason === 'unconfirmed_title' || summary.stopReason === 'host_bot')
				? SKIP_COOLDOWN_MS
				: RETRIGGER_COOLDOWN_MS;
			setCooldown(summary.channel, summary.streamId, summary.packKey, cd);

			let rcloneResult = null;
			if (!summary.discarded && o.rcloneRemote && rcloneReady && summary.filePath) {
				rcloneResult = await uploadRecordingWithRclone({
					videoPath: summary.filePath,
					metaPath: summary.metaPath,
					remote: o.rcloneRemote,
					keepLocal: o.rcloneKeepLocal,
					log,
				});
				if (rcloneResult.uploaded && summary.metaPath && fs.existsSync(summary.metaPath)) {
					try {
						const meta = JSON.parse(fs.readFileSync(summary.metaPath, 'utf8'));
						meta.rcloneUploaded = true;
						meta.rcloneRemote = rcloneResult.remote;
						meta.localDeleted = rcloneResult.localDeleted;
						fs.writeFileSync(summary.metaPath, JSON.stringify(meta, null, '\t'), 'utf8');
					} catch {}
				}
			}

			pushEvent({
				type: summary.discarded ? 'discarded' : 'saved',
				channel: summary.channel,
				packKey: summary.packKey,
				packName: summary.packName,
				stopReason: summary.stopReason,
				durationSec: summary.durationSec,
				sizeBytes: summary.sizeBytes || 0,
				hostBot: summary.hostBot ?? null,
				file: summary.file || null,
				rcloneUploaded: Boolean(rcloneResult?.uploaded),
			});

			await notifyTg(formatRadarFinishedHtml(summary, {
				durationLabel: formatDuration(summary.durationSec || 0),
				sizeLabel: formatBytes(summary.sizeBytes || 0),
				rcloneResult,
			}));
			persistState(true);
		},
	});
	persistState(true);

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
				log(`🔔 [DRY] Обнаружен ${channel} — пак #${hit.key} «${hit.packName}» (${hit.reason})`);
				setCooldown(channel, stream.id, hit.key, PUSH_COOLDOWN_MS);
				pushEvent({ type: 'dry', channel, packKey: hit.key, packName: hit.packName, viewers: stream.viewers });
				await notifyTg(formatRadarDetectHtml({
					channel,
					channelName: stream.channelName,
					viewers: stream.viewers,
					streamTitle: stream.title,
					packKey: hit.key,
					packName: hit.packName,
					statusLine: '🔔 Тестовый режим радара (запись отключена)',
				}));
				return { status: 'matched' };
			}

			// Проверяем правило записи: аниме/Sabaton (alwaysRecord) пишем всегда;
			// остальные паки — только если канал НЕ сохраняет открытый VOD на Twitch (или VOD sub-only).
			const alwaysRecord = isAlwaysRecordPack(hit.key);
			const packMeta = target.byKey.get(hit.key);
			let recReasonLine = '';
			if (alwaysRecord) {
				recReasonLine = packMeta?.primaryTopic === 'anime'
					? 'Причина записи: аниме-пак (пишем всегда из-за автомута на VOD)'
					: 'Причина записи: музыкальный/приоритетный пак (пишем всегда)';
			} else if (o.skipIfVod) {
				const vodInfo = await checkLiveVodAvailability(channel);
				if (vodInfo.access === 'public') {
					log(`🔔 ${channel}: пак #${hit.key} «${hit.packName}» — открытый VOD #${vodInfo.vodId} сохраняется на Twitch, запись пропущена`);
					setCooldown(channel, stream.id, hit.key, PUSH_COOLDOWN_MS);
					pushEvent({
						type: 'skipped_vod',
						channel,
						packKey: hit.key,
						packName: hit.packName,
						viewers: stream.viewers,
						vodId: vodInfo.vodId,
					});
					await notifyTg(formatRadarDetectHtml({
						channel,
						channelName: stream.channelName,
						viewers: stream.viewers,
						streamTitle: stream.title,
						packKey: hit.key,
						packName: hit.packName,
						statusLine: `📹 Запись пропущена: канал сохраняет открытый VOD (#${vodInfo.vodId})`,
					}));
					persistState(true);
					return { status: 'matched' };
				}
				recReasonLine = vodInfo.access === 'subonly'
					? `Причина записи: VOD #${vodInfo.vodId} закрыт только для подписчиков (403)`
					: vodInfo.access === 'no_vod'
						? 'Причина записи: у канала отключено сохранение/публикация VOD на Twitch'
						: 'Причина записи: статус VOD на Twitch не подтверждён (страховочная запись)';
			}

			// Предохранитель свободного места на диске VPS (защита SQLite!)
			if (o.minFreeGb > 0) {
				const freeGB = getFreeDiskGB(o.outDir);
				if (freeGB !== null && freeGB < o.minFreeGb) {
					log(`⚠ ${channel}: пак #${hit.key} «${hit.packName}» — запись пропущена, на диске осталось ${freeGB} ГБ (< ${o.minFreeGb} ГБ)`);
					setCooldown(channel, stream.id, hit.key, PUSH_COOLDOWN_MS);
					pushEvent({
						type: 'skipped_disk',
						channel,
						packKey: hit.key,
						packName: hit.packName,
						freeGB,
					});
					await notifyTg(formatRadarDetectHtml({
						channel,
						channelName: stream.channelName,
						viewers: stream.viewers,
						streamTitle: stream.title,
						packKey: hit.key,
						packName: hit.packName,
						statusLine: `⚠️ Запись пропущена: мало места на VPS (${freeGB} ГБ &lt; ${o.minFreeGb} ГБ)`,
					}));
					persistState(true);
					return { status: 'matched' };
				}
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
				pushEvent({
					type: 'recording',
					channel,
					packKey: hit.key,
					packName: hit.packName,
					viewers: stream.viewers,
				});
				await notifyTg(formatRadarDetectHtml({
					channel,
					channelName: stream.channelName,
					viewers: stream.viewers,
					streamTitle: stream.title,
					packKey: hit.key,
					packName: hit.packName,
					reasonLine: recReasonLine,
					statusLine: '🔴 Старт транзитной записи (-c copy)',
				}));
				persistState(true);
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

		if (o.minFreeGb > 0) {
			const freeGB = getFreeDiskGB(o.outDir);
			if (freeGB !== null && freeGB < o.minFreeGb) {
				log(`⚠ ${session.channel}: на диске осталось ${freeGB} ГБ (< ${o.minFreeGb} ГБ) — аварийно останавливаю запись ради безопасности БД`);
				await recorder.stop(session.channel, 'low_disk');
				return;
			}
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
			const hostTag = hb === 1 ? ' [Бот Леонардо >50%]' : host?.bot ? ' [бот?]' : '';
			log(`  🎥 ${session.channel} [#${session.packKey}, ${formatDuration(elapsedSec)}, ${formatBytes(curSize)}, ${srcLabel}]: sign=${an.sign ? 'да' : 'нет'}, своих тем=${session.matchedThemes.size}${hostTag}`);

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
					log(`🔁 ${session.channel}: пошёл следующий наш пак #${nextOwn.key} «${nextOwn.packName}» (${nextOwn.reason}) — закрываю прошлую и проверяю запуск новой записи`);
					await recorder.stop(session.channel, 'switched_to_own_pack');
					if (!stopRequested) {
						const nextAlways = isAlwaysRecordPack(nextOwn.key);
						let shouldRecord = true;
						let nextReason = nextAlways
							? 'Причина записи: аниме/музыкальный пак (пишем всегда)'
							: '';
						if (!nextAlways && o.skipIfVod) {
							const vodInfo = await checkLiveVodAvailability(session.channel);
							if (vodInfo.access === 'public') {
								shouldRecord = false;
								setCooldown(session.channel, liveStream?.id || session.streamId, nextOwn.key, PUSH_COOLDOWN_MS);
								await notifyTg(formatRadarDetectHtml({
									channel: session.channel,
									channelName: liveStream?.channelName || session.channelName,
									viewers: liveStream?.viewers ?? 0,
									streamTitle: liveStream?.title || session.streamTitle,
									packKey: nextOwn.key,
									packName: nextOwn.packName,
									statusLine: `📹 Запись пропущена: канал сохраняет открытый VOD (#${vodInfo.vodId})`,
								}));
							} else {
								nextReason = vodInfo.access === 'subonly'
									? `Причина записи: VOD #${vodInfo.vodId} sub-only (403)`
									: 'Причина записи: у канала отключено сохранение VOD на Twitch';
							}
						}
						if (shouldRecord && o.minFreeGb > 0) {
							const freeGB = getFreeDiskGB(o.outDir);
							if (freeGB !== null && freeGB < o.minFreeGb) {
								shouldRecord = false;
								await notifyTg(formatRadarDetectHtml({
									channel: session.channel,
									channelName: liveStream?.channelName || session.channelName,
									viewers: liveStream?.viewers ?? 0,
									streamTitle: liveStream?.title || session.streamTitle,
									packKey: nextOwn.key,
									packName: nextOwn.packName,
									statusLine: `⚠️ Запись пропущена: мало места на VPS (${freeGB} ГБ &lt; ${o.minFreeGb} ГБ)`,
								}));
							}
						}
						if (shouldRecord) {
							const nextStarted = recorder.start({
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
							if (nextStarted) {
								await notifyTg(formatRadarDetectHtml({
									channel: session.channel,
									channelName: liveStream?.channelName || session.channelName,
									viewers: liveStream?.viewers ?? 0,
									streamTitle: liveStream?.title || session.streamTitle,
									packKey: nextOwn.key,
									packName: nextOwn.packName,
									reasonLine: nextReason,
									statusLine: '🔴 Старт транзитной записи следующего пака (-c copy)',
								}));
							}
						}
					}
					persistState(true);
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
					const unconfirmed = session.startedByTitleOnly && session.matchedThemes.size === 0;
					log(unconfirmed
						? `🛑 ${session.channel}: пошёл чужой пак «${foreign.pack?.name || foreign.key}», а тем пака #${session.packKey} так и не было — отменяю ложный старт`
						: `🛑 ${session.channel}: начался чужой пак «${foreign.pack?.name || foreign.key}» — останавливаю запись`);
					await recorder.stop(session.channel, unconfirmed ? 'unconfirmed_title' : 'other_pack', { discard: unconfirmed });
					return;
				}
			} else if (ownHit) {
				session.otherPackStreak = 0;
			}

			if (!an.sign) {
				session.noSigameStreak++;
				if (session.noSigameStreak >= o.noSigameStop) {
					const unconfirmed = session.startedByTitleOnly && session.matchedThemes.size === 0;
					log(unconfirmed
						? `🛑 ${session.channel}: ${session.noSigameStreak} проверок подряд без SIGame и 0 своих тем — отменяю ложный старт`
						: `🛑 ${session.channel}: ${session.noSigameStreak} проверок подряд без SIGame — останавливаю запись`);
					await recorder.stop(session.channel, unconfirmed ? 'unconfirmed_title' : 'no_sigame', { discard: unconfirmed });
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

			// Периодически перечитываем базу паков (чтобы подхватывать новые паки автора без перезапуска 24/7 сервиса)
			if (o.refreshHours > 0 && recorder.activeCount() === 0 && roundStart - indexLoadedAt >= o.refreshHours * 3600_000) {
				try {
					const freshTarget = await resolveTargetPacks(o.db, {
						pullRemote: o.pullOwner,
						packs: o.packs,
						authors: o.authors,
						excludePacks: o.excludePacks,
					});
					if (freshTarget.keys.size > 0) {
						target = freshTarget;
					}
					index = buildIndex(o.db);
					indexLoadedAt = Date.now();
					log(`♻ Обновлён словарь (${index.packs.size} паков) и список своих паков (${target.packs.length} шт.)`);
				} catch (err) {
					log(`⚠ Не удалось обновить словарь: ${err.message}`);
				}
			}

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
			lastRoundInfo = {
				round,
				at: Date.now(),
				tookSec: Number(tookSec),
				streams: disc.streams.length,
				sigameCount: disc.sigameCount,
				jcCount: disc.jcCount,
				searchCount: disc.searchCount || 0,
				checked,
				sigameFrames,
				errors,
				startedNow,
				activeRecordings: activeAfter,
			};
			persistState(true);
			log(
				`Круг #${round} (${tookSec} с): в эфире ${disc.streams.length} `
				+ `(SIGame: ${disc.sigameCount}, JC: ${disc.jcCount}, поиск: ${disc.searchCount || 0}) · проверено ${checked}, `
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
		persistState(false);
		fs.rmSync(tmpDir, { recursive: true, force: true });
		log('Live-рекордер остановлен.');
	}
}
