// Менеджер активных live-записей (streamlink → .ts → ffmpeg ремукс в .mp4 + .json).
//
// Один объект LiveRecorder ведёт все текущие записи:
//   - запускает streamlink с --twitch-access-token-param player_type=embed
//     (обход предрольной рекламы) и записью в .ts;
//   - отслеживает самостоятельное завершение эфира (событие close у streamlink)
//     и рост файла на диске;
//   - при остановке (конец эфира, чужой пак, выход из SIGame, Ctrl+C) аккуратно
//     завершает процесс, ремуксит .ts в .mp4 без перекодирования (или сжимает
//     при --encode), помечает [Бот] при ведущем Леонардо да Винчи и пишет рядом .json.
//
// Только для Node (тянет node:child_process и node:fs).

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { judgeHostBot } from './showman.js';

const execFileAsync = promisify(execFile);
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const STREAMLINK = process.env.STREAMLINK || 'streamlink';

/** Порог минимального полезного файла (100 КБ): меньше — стрим оборвался на старте. */
const MIN_USEFUL_BYTES = 100 * 1024;

function pad2(n) {
	return String(n).padStart(2, '0');
}

function localStamp(ts) {
	const d = new Date(ts);
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}-${pad2(d.getMinutes())}`;
}

export function sanitizeFilePart(text, maxLen = 64) {
	const cleaned = String(text || '')
		.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
		.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
		.replace(/\s+/g, ' ')
		.trim()
		.replace(/[. ]+$/, '');
	return (cleaned || 'pack').slice(0, maxLen).trim();
}

export function formatBytes(bytes) {
	if (!Number.isFinite(bytes) || bytes <= 0) return '0 Б';
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} КБ`;
	if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} МБ`;
	return `${(bytes / 1024 ** 3).toFixed(2)} ГБ`;
}

export function formatDuration(sec) {
	const s = Math.max(0, Math.round(sec));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const r = s % 60;
	if (h > 0) return `${h}ч ${pad2(m)}м`;
	if (m > 0) return `${m}м ${pad2(r)}с`;
	return `${r}с`;
}

async function removeFileSafe(filePath) {
	for (let i = 0; i < 8; i++) {
		try {
			fs.unlinkSync(filePath);
			return true;
		} catch (e) {
			if (e?.code === 'ENOENT') return true;
			await new Promise(res => setTimeout(res, 250 * (i + 1)));
		}
	}
	return false;
}

async function killProcess(proc) {
	if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
	const closed = new Promise(res => proc.once('close', res));
	if (process.platform === 'win32' && proc.pid) {
		// На Windows streamlink.exe — обёртка над python.exe; taskkill /T
		// завершает всё дерево процессов, чтобы дескриптор .ts освободился до ремукса.
		try {
			await execFileAsync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { timeout: 5000, windowsHide: true });
		} catch {
			try { proc.kill(); } catch {}
		}
		await Promise.race([closed, new Promise(res => setTimeout(res, 3000))]);
		return;
	}
	try {
		proc.kill('SIGTERM');
	} catch {
		try { proc.kill(); } catch {}
	}
	const timer = new Promise(res => setTimeout(() => res('timeout'), 5000));
	const outcome = await Promise.race([closed, timer]);
	if (outcome === 'timeout' && proc.exitCode === null) {
		try { proc.kill('SIGKILL'); } catch {}
		await Promise.race([closed, new Promise(res => setTimeout(res, 3000))]);
	}
}

async function convertTsToMp4(tsPath, mp4Path, { encode = false } = {}) {
	const args = encode
		? [
			'-hide_banner', '-loglevel', 'error', '-y',
			'-i', tsPath,
			'-vf', 'scale=-2:min(ih\\,720),fps=30',
			'-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
			'-c:a', 'aac', '-b:a', '128k',
			'-movflags', '+faststart',
			mp4Path,
		]
		: [
			'-hide_banner', '-loglevel', 'error', '-y',
			'-i', tsPath,
			'-c', 'copy',
			'-movflags', '+faststart',
			mp4Path,
		];
	await execFileAsync(FFMPEG, args, {
		timeout: encode ? 60 * 60_000 : 15 * 60_000,
		windowsHide: true,
	});
}

function uniqueBasePath(outDir, baseName) {
	let candidate = path.join(outDir, baseName);
	let n = 2;
	while (
		fs.existsSync(`${candidate}.ts`)
		|| fs.existsSync(`${candidate}.mp4`)
		|| fs.existsSync(`${candidate}_[Бот].mp4`)
		|| fs.existsSync(`${candidate}.json`)
	) {
		candidate = path.join(outDir, `${baseName}_${n++}`);
	}
	return candidate;
}

export class LiveRecorder {
	/**
	 * @param {{
	 *   outDir: string,
	 *   tmpDir: string,
	 *   quality?: string,
	 *   remux?: boolean,
	 *   encode?: boolean,
	 *   keepTs?: boolean,
	 *   maxConcurrent?: number,
	 *   log?: (msg: string) => void,
	 *   onFinished?: (summary: object) => void,
	 * }} opts
	 */
	constructor(opts) {
		this.outDir = opts.outDir;
		this.tmpDir = opts.tmpDir;
		this.quality = opts.quality || '720p60,720p,best';
		this.remux = opts.remux !== false;
		this.encode = !!opts.encode;
		this.keepTs = !!opts.keepTs;
		this.skipBot = !!opts.skipBot;
		this.maxConcurrent = opts.maxConcurrent ?? 4;
		this.log = opts.log || (s => console.log(s));
		this.onFinished = opts.onFinished || (() => {});
		/** @type {Map<string, any>} login -> session */
		this.sessions = new Map();
		/** @type {Set<Promise<any>>} */
		this.pendingFinalizers = new Set();
	}

	has(channel) {
		return this.sessions.has(channel);
	}

	get(channel) {
		return this.sessions.get(channel) || null;
	}

	activeCount() {
		return this.sessions.size;
	}

	activeList() {
		return [...this.sessions.values()];
	}

	/**
	 * Запустить запись прямого эфира канала.
	 */
	start(info) {
		const channel = String(info.channel || '').toLowerCase();
		if (!channel || this.sessions.has(channel)) return null;
		if (this.sessions.size >= this.maxConcurrent) {
			this.log(`⚠ Лимит одновременных записей (${this.maxConcurrent}) исчерпан — пропускаю ${channel}`);
			return null;
		}

		fs.mkdirSync(this.outDir, { recursive: true });
		const startedAt = Date.now();
		const safePack = sanitizeFilePart(info.packName, 54);
		const safeChan = sanitizeFilePart(channel, 30);
		const baseName = `${localStamp(startedAt)}_${safeChan}_pack${info.packKey}_${safePack}`;
		const basePath = uniqueBasePath(this.outDir, baseName);
		const tsPath = `${basePath}.ts`;

		const slArgs = [
			'--loglevel', 'warning',
			'--twitch-access-token-param', 'player_type=embed',
			'--retry-streams', '5',
			'--retry-max', '3',
			'-o', tsPath,
			`https://www.twitch.tv/${channel}`,
			this.quality,
		];

		const proc = spawn(STREAMLINK, slArgs, { windowsHide: true });
		const stderrTail = [];
		const pushLog = chunk => {
			for (const line of String(chunk).split(/\r?\n/)) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				stderrTail.push(trimmed);
				if (stderrTail.length > 10) stderrTail.shift();
			}
		};
		proc.stdout?.on('data', pushLog);
		proc.stderr?.on('data', pushLog);

		const initialThemes = new Set(info.matchedThemes || []);
		const session = {
			channel,
			channelName: info.channelName || channel,
			streamId: info.streamId || '',
			streamTitle: info.streamTitle || '',
			packKey: info.packKey,
			packName: info.packName || `#${info.packKey}`,
			triggerReason: info.triggerReason || 'themes',
			startedByTitleOnly: !!info.startedByTitleOnly,
			startedAt,
			lastCheckAt: startedAt,
			lastOwnHitAt: startedAt,
			lastSizeBytes: 0,
			stalledChecks: 0,
			noSigameStreak: 0,
			otherPackStreak: 0,
			matchedThemes: initialThemes,
			frames: Array.isArray(info.initialFrames) ? [...info.initialFrames] : [],
			recentChecks: [],
			showmanState: { cropTries: 0, maxCrops: 3, tmp: this.tmpDir },
			basePath,
			tsPath,
			proc,
			stderrTail,
			stopReason: null,
			stopping: false,
			discard: false,
			finalizePromise: null,
		};

		this.sessions.set(channel, session);
		this.log(`🔴 СТАРТ ЗАПИСИ: ${channel} — пак #${session.packKey} «${session.packName}» (${session.triggerReason})`);
		this.log(`   файл: ${tsPath}`);

		proc.once('error', err => {
			this.log(`❌ Ошибка запуска streamlink для ${channel}: ${err.message}`);
			if (!session.stopping) {
				this._beginFinalize(session, `spawn_error: ${err.message}`, false);
			}
		});

		proc.once('close', code => {
			if (!session.stopping && !session.finalizePromise) {
				const reason = code === 0 ? 'stream_ended' : `streamlink_exit_${code ?? 'signal'}`;
				this._beginFinalize(session, reason, false);
			}
		});

		return session;
	}

	/**
	 * Остановить активную запись и дождаться ремукса/финализации.
	 */
	async stop(channel, reason = 'manual_stop', { discard = false } = {}) {
		const session = this.sessions.get(channel);
		if (!session) return null;
		session.stopping = true;
		session.stopReason ||= reason;
		if (discard) session.discard = true;
		await killProcess(session.proc);
		return this._beginFinalize(session, session.stopReason, session.discard);
	}

	/**
	 * Аккуратно остановить все активные записи и дождаться завершения всех ремуксов.
	 */
	async stopAll(reason = 'shutdown') {
		const active = [...this.sessions.keys()];
		await Promise.all(active.map(ch => this.stop(ch, reason)));
		if (this.pendingFinalizers.size > 0) {
			await Promise.allSettled([...this.pendingFinalizers]);
		}
	}

	_beginFinalize(session, reason, discard) {
		if (session.finalizePromise) return session.finalizePromise;
		session.stopReason = session.stopReason || reason;
		session.discard = session.discard || discard;
		this.sessions.delete(session.channel);

		const p = this._finalize(session).finally(() => {
			this.pendingFinalizers.delete(p);
		});
		session.finalizePromise = p;
		this.pendingFinalizers.add(p);
		return p;
	}

	async _finalize(session) {
		const endedAt = Date.now();
		const durationSec = Math.max(0, Math.round((endedAt - session.startedAt) / 1000));
		const tsExists = fs.existsSync(session.tsPath);
		const tsSize = tsExists ? fs.statSync(session.tsPath).size : 0;

		const hostBot = judgeHostBot(session.frames, { from: 0, to: durationSec + 60 });

		// Если включён --skip-bot, отменяем запись только по итогам ВСЕГО пака
		// (строго > 50% 2-минутных корзин вёл бот Леонардо да Винчи), чтобы не обрывать
		// игры, где бот вёл только первый раунд, а потом пришёл живой ведущий.
		if (this.skipBot && hostBot === 1 && !session.discard) {
			if (tsExists) await removeFileSafe(session.tsPath);
			this.log(`🤖 Запись ${session.channel} [#${session.packKey}] удалена: большую часть пака (${formatDuration(durationSec)}) вёл бот Леонардо да Винчи`);
			const summary = {
				channel: session.channel,
				channelName: session.channelName,
				streamId: session.streamId,
				packKey: session.packKey,
				packName: session.packName,
				startedAt: new Date(session.startedAt).toISOString(),
				endedAt: new Date(endedAt).toISOString(),
				durationSec,
				stopReason: 'host_bot',
				hostBot: 1,
				discarded: true,
			};
			await Promise.resolve(this.onFinished(summary));
			return summary;
		}

		// Если стрим умер до записи хоть чего-то полезного или это отменённый ложный старт
		if (!tsExists || tsSize < MIN_USEFUL_BYTES || session.discard) {
			if (tsExists) await removeFileSafe(session.tsPath);
			const why = session.discard ? `отменено (${session.stopReason})` : `пустой файл (${formatBytes(tsSize)}, ${session.stopReason})`;
			this.log(`🗑 Запись ${session.channel} [#${session.packKey}] удалена: ${why}`);
			if (!session.discard && session.stderrTail.length) {
				this.log(`   streamlink: ${session.stderrTail.at(-1)}`);
			}
			const summary = {
				channel: session.channel,
				channelName: session.channelName,
				streamId: session.streamId,
				packKey: session.packKey,
				packName: session.packName,
				startedAt: new Date(session.startedAt).toISOString(),
				endedAt: new Date(endedAt).toISOString(),
				durationSec,
				stopReason: session.stopReason,
				hostBot,
				discarded: true,
			};
			await Promise.resolve(this.onFinished(summary));
			return summary;
		}

		const botSuffix = hostBot === 1 ? '_[Бот]' : '';
		const finalBase = `${session.basePath}${botSuffix}`;
		let finalPath = session.tsPath;
		let finalSize = tsSize;

		if (this.remux) {
			const mp4Path = `${finalBase}.mp4`;
			this.log(`🎬 Ремукс ${this.encode ? '(сжатие 720p30)' : '(-c copy)'}: ${path.basename(mp4Path)} (${formatBytes(tsSize)}, ${formatDuration(durationSec)})…`);
			try {
				await convertTsToMp4(session.tsPath, mp4Path, { encode: this.encode });
				if (fs.existsSync(mp4Path) && fs.statSync(mp4Path).size >= MIN_USEFUL_BYTES) {
					finalPath = mp4Path;
					finalSize = fs.statSync(mp4Path).size;
					if (!this.keepTs) {
						await removeFileSafe(session.tsPath);
					}
				} else {
					this.log(`⚠ MP4 получился пустым — оставляю исходный .ts`);
					await removeFileSafe(mp4Path);
				}
			} catch (err) {
				this.log(`⚠ Не удалось собрать MP4 (${err.message}) — оставляю исходный .ts`);
				await removeFileSafe(mp4Path);
			}
		} else if (botSuffix) {
			const renamedTs = `${finalBase}.ts`;
			try {
				fs.renameSync(session.tsPath, renamedTs);
				finalPath = renamedTs;
			} catch {}
		}

		const metaPath = finalPath.replace(/\.(mp4|ts)$/i, '.json');
		const summary = {
			channel: session.channel,
			channelName: session.channelName,
			streamId: session.streamId,
			streamTitle: session.streamTitle,
			url: `https://www.twitch.tv/${session.channel}`,
			packKey: session.packKey,
			packName: session.packName,
			startedAt: new Date(session.startedAt).toISOString(),
			endedAt: new Date(endedAt).toISOString(),
			durationSec,
			triggerReason: session.triggerReason,
			stopReason: session.stopReason,
			hostBot,
			themes: [...session.matchedThemes],
			file: path.basename(finalPath),
			filePath: finalPath,
			metaPath,
			sizeBytes: finalSize,
		};

		try {
			fs.writeFileSync(metaPath, JSON.stringify(summary, null, '\t'), 'utf8');
			fs.appendFileSync(path.join(this.outDir, 'recordings.jsonl'), JSON.stringify(summary) + '\n', 'utf8');
		} catch (err) {
			this.log(`⚠ Не удалось записать метаданные ${metaPath}: ${err.message}`);
		}

		const hostLabel = hostBot === 1 ? ' · Ведущий: Леонардо да Винчи' : hostBot === 0 ? ' · Ведущий: человек' : '';
		this.log(`✅ СОХРАНЕНО: ${path.basename(finalPath)} (${formatBytes(finalSize)}, ${formatDuration(durationSec)}, стоп: ${session.stopReason}${hostLabel})`);
		await Promise.resolve(this.onFinished(summary));
		return summary;
	}
}
