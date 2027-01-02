// Обход записей Rutube (rutube.ru):
//   еженедельная живость → мост Twitch → поиск + архивы каналов + очередь Telegram → HLS OCR → D1 → итог.
// Точка входа — scripts/rutube.js.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { local as localD1 } from '../../scripts/deploy/options.js';
import { buildIndexAuto } from '../twitch/index.js';
import { createHlsScanner, HLS_PLAN_KEY, scanHlsVideo } from '../video/hls.js';
import { syncVideoOcrHints } from '../video/hints.js';
import { details, markdown, writeSummary } from '../video/report.js';
import {
	aliveExtVideos, confirmedTwitchLogins, ensureExtSchema, extChannelYieldStats,
	getKvJson, getKvTime, knownExtChannels, knownExtVideos, markAliveExt,
	markExtChannelsChecked, pruneTelegramQueue, readTelegramQueue, saveExtPackStreams,
	saveExtVideos, setKvJson, setKvTime, upsertExtChannels,
} from '../video/store.js';
import {
	getPlayOptions, getVideoDetails, parseRutubeVideoRef, RUTUBE_HEADERS, rutubeWatchUrl,
} from './api.js';
import { bridgeTwitchToRutube, discover } from './discover.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLATFORM = 'rutube';
const WEEK_MS = 7 * 864e5;
const sleep = ms => new Promise(res => setTimeout(res, ms));
const ERROR_LOG = path.join(root, 'data', 'rutube.log');

function appendErrorLog(msg) {
	try {
		fs.mkdirSync(path.dirname(ERROR_LOG), { recursive: true });
		fs.appendFileSync(ERROR_LOG, `[${new Date().toISOString()}] ${msg}\n`, 'utf8');
	} catch {
		// игнорируем сбой лога
	}
}

/*
 * Ключи запуска:
 *   --videos=04c75711...,...   конкретные видео (URL или 32-hex ID), без поиска
 *   --discover                 только найти и показать кандидатов — без снятия кадров
 *   --alive                    только проверить живость записей Rutube в pack_streams
 *   --backfill                 глубокий обход бэклога поиска и каналов
 *   --loop                     бесконечный обход волнами до Ctrl+C
 *   --pause=N                  пауза в минутах между пустыми волнами при --loop (по умолчанию 60)
 *   --days=N                   горизонт поиска в днях (по умолчанию 30; при --backfill/--loop — 0)
 *   --limit=N                  не больше N видео за запуск (по умолчанию 80; при --backfill — 500; при --loop — ∞)
 *   --minutes=N                сколько минут отпущено (по умолчанию 240; при --loop — ∞)
 *   --jobs=N                   число воркеров скачивания/OCR (по умолчанию 6)
 *   --sync-channels            принудительно прогнать мост Twitch socialMedias → ext_channels
 *   --no-bridge                не запускать мост Twitch в этом прогоне
 *   --rescan                   не пропускать уже просмотренные
 *   --dry                      не читать и не писать D1
 *   --db=путь                  база паков (по умолчанию data/sibase.db)
 *   --out=файл                 подробности по каждому видео в JSON
 */
export function options(argv = process.argv.slice(2)) {
	const a = Object.fromEntries(argv.map(s => {
		const m = /^--([^=]+)(?:=(.*))?$/.exec(s);
		return m ? [m[1], m[2] ?? true] : [s, true];
	}));
	const rawVideos = a.videos ? String(a.videos).split(/[\s,]+/).map(parseRutubeVideoRef).filter(Boolean) : null;
	const loop = !!a.loop;
	const backfill = !!a.backfill;
	return {
		videos: rawVideos && rawVideos.length ? rawVideos : null,
		discoverOnly: !!a.discover,
		aliveOnly: !!a.alive,
		backfill,
		wave: a.wave !== undefined ? Math.max(1, Math.trunc(Number(a.wave) || 1)) : 1,
		loop,
		pause: a.pause !== undefined ? Math.max(1, Number(a.pause)) : 60,
		days: a.days !== undefined ? Number(a.days) : ((backfill || loop) ? 0 : 30),
		limit: a.limit !== undefined ? Number(a.limit) : ((rawVideos || loop) ? Infinity : (backfill ? 500 : 80)),
		minutes: a.minutes !== undefined ? Number(a.minutes) : (loop ? Infinity : 240),
		jobs: a.jobs !== undefined ? Number(a.jobs) : 6,
		syncChannels: !!a['sync-channels'],
		noBridge: !!a['no-bridge'],
		rescan: !!a.rescan,
		dry: !!a.dry,
		db: a.db ? path.resolve(root, String(a.db)) : (process.env.VPS_DB_PATH || path.resolve(root, 'data', 'sibase.db')),
		out: a.out ? path.resolve(String(a.out)) : null,
	};
}

export async function run(o = options()) {
	const useD1 = !o.dry;
	const loopMode = o.loop && !o.videos && !o.discoverOnly && !o.aliveOnly;
	const deadline = Number.isFinite(o.minutes) ? Date.now() + o.minutes * 60_000 : Infinity;

	let stopRequested = false;
	const onSignal = () => {
		if (stopRequested) process.exit(130);
		stopRequested = true;
		console.log('\n⏹ Получен сигнал остановки — завершаю текущее видео и выхожу… (нажмите Ctrl+C ещё раз для немедленного выхода)');
	};
	if (loopMode) {
		process.on('SIGINT', onSignal);
		process.on('SIGTERM', onSignal);
	}
	const sleepInterruptible = async ms => {
		const until = Date.now() + ms;
		while (!stopRequested && Date.now() < until) {
			await sleep(Math.min(2000, until - Date.now()));
		}
	};

	if (useD1) {
		await ensureExtSchema();
		if (o.aliveOnly) {
			const alive = await checkAliveRutube();
			if (!alive.error) await setKvTime('rutube_alive_at', Date.now());
			writeSummary(markdown({ heading: 'Записи Rutube', videoUrl: rutubeWatchUrl, alive, results: [] }));
			return;
		}
	}

	const index = o.discoverOnly ? null : await buildIndexAuto(o.db);
	const scanner = o.discoverOnly ? null : createHlsScanner({ jobs: o.jobs, prefix: 'rutube-' });
	const d1Note = useD1 ? (localD1 ? 'локальная D1 (.wrangler)' : 'боевая D1') : 'dry-run';

	try {
		for (let wave = o.wave; !stopRequested; wave++) {
			const started = Date.now();
			let fatalStop = false;
			let coolPause = false;
			let results = [];
			try {
				if (loopMode || wave > 1) {
					console.log(`\n══════ Rutube волна #${wave} (${new Date(started).toLocaleTimeString('ru-RU')}) ══════`);
				}

				let known = new Map();
				let channels = [];
				let channelYield = new Map();
				let tgQueue = [];
				let alive = null;
				let bridge = null;

				if (useD1) {
					const lastAlive = await getKvTime('rutube_alive_at');
					if (started - lastAlive >= WEEK_MS) {
						alive = await checkAliveRutube();
						if (!alive.error) await setKvTime('rutube_alive_at', started);
					}

					known = await knownExtVideos(PLATFORM);
					channels = await knownExtChannels(PLATFORM);
					channelYield = await extChannelYieldStats(PLATFORM);
					tgQueue = await readTelegramQueue(PLATFORM);

					const lastBridge = await getKvTime('rutube_bridge_at');
					const bridgeDue = !o.videos && !o.noBridge && (
						(wave === o.wave && (o.syncChannels || channels.length === 0 || started - lastBridge >= WEEK_MS))
						|| (wave > o.wave && started - lastBridge >= 864e5)
					);
					if (bridgeDue) {
						bridge = await syncTwitchBridge(channels, { force: wave === o.wave && o.syncChannels });
						if (!bridge.error) {
							await setKvTime('rutube_bridge_at', started);
							if (bridge.added > 0) channels = await knownExtChannels(PLATFORM);
						}
					}
				}

				// 1. Поиск кандидатов
				let items = [];
				let discovery = null;
				if (o.videos) {
					for (const ref of o.videos) {
						const det = await getVideoDetails(ref.id);
						if (det.gone || !det.video) {
							items.push({
								video: {
									vodId: ref.vodId, id: ref.id, channelId: '', channelTitle: '',
									title: '', publishedAt: 0, length: 0,
								},
								gone: true,
								source: 'вручную',
							});
						} else {
							items.push({ video: det.video, restricted: det.restricted, source: 'вручную' });
						}
					}
				} else {
					discovery = await discover({
						days: o.days,
						backfill: o.backfill || loopMode,
						known,
						channels,
						channelYield,
						extraRefs: tgQueue,
						rescan: o.rescan,
						wave,
						deep: loopMode || o.backfill,
					});
					items = discovery.todo;
					if (useD1) {
						if (discovery.discoveredChannels.length) {
							await upsertExtChannels(PLATFORM, discovery.discoveredChannels.map(c => ({ ...c, sigameDelta: 0 })));
						}
						if (discovery.checkedChannelIds.length) {
							await markExtChannelsChecked(PLATFORM, discovery.checkedChannelIds);
						}
						if (tgQueue.length) {
							const doneIds = new Set([...known.keys()].map(k => k.replace(/^rt:/, '')));
							for (const id of discovery.prunedExtraIds || []) doneIds.add(id);
							await pruneTelegramQueue(PLATFORM, doneIds);
						}
					}
				}

				if (o.discoverOnly) {
					const lines = items.map(({ video: v, source }) =>
						`| [${v.id.slice(0, 12)}](${rutubeWatchUrl(v)}) | ${v.channelTitle || v.channelId} | ${v.publishedAt ? new Date(v.publishedAt).toISOString().slice(0, 10) : '—'} | ${Math.round(v.length / 60)} мин | ${v.views ?? '—'} | ${source} | ${(v.title || '').replace(/\|/g, '\\|')} |`,
					);
					writeSummary([
						markdown({ heading: 'Записи Rutube', videoUrl: rutubeWatchUrl, alive, bridge, discovery, results: [] }),
						'| Видео | Канал | Дата | Длина | Просмотры | Откуда | Название |',
						'|---|---|---|---|---|---|---|',
						...lines,
					].join('\n'));
					return;
				}

				const limitLabel = Number.isFinite(o.limit) ? String(o.limit) : '∞';
				console.log(`словарь: ${index.packs.size} паков, ${index.themes.length} тем, ${index.ms} мс; HLS (ffmpeg=${scanner.ffmpeg}, воркеров=${scanner.workers}); база: ${d1Note}; к просмотру ${items.length} (лимит ${limitLabel})`);

				let stoppedReason = null;
				let consecutiveD1Errors = 0;
				const processedTgIds = new Set();
				const queue = Number.isFinite(o.limit) ? items.slice(0, o.limit) : items;

				for (let idx = 0; idx < queue.length; idx++) {
					if (stopRequested) {
						stoppedReason = 'остановлено пользователем';
						break;
					}
					if (Date.now() > deadline) {
						stoppedReason = `вышло время (${o.minutes} мин) — осталось ${queue.length - idx} видео, возьмём в следующий раз`;
						console.log(stoppedReason);
						fatalStop = true;
						break;
					}

					const item = queue[idx];
					const v = item.video;
					console.log(`▶ [${idx + 1}/${queue.length}] ${v.id} [${v.channelTitle || v.channelId}] «${v.title}» ${Math.round((v.length || 0) / 60)} мин`);

					let res;
					if (item.gone) {
						res = { status: 'gone', frames: 0, signs: 0, planKey: HLS_PLAN_KEY, error: 'видео удалено', packs: [], near: [], names: [], inside: [] };
					} else if (item.restricted || v.restricted) {
						res = { status: 'restricted', frames: 0, signs: 0, planKey: HLS_PLAN_KEY, error: 'видео с ограничением доступа', packs: [], near: [], names: [], inside: [] };
					} else {
						let play;
						try {
							play = await getPlayOptions(v.id);
						} catch (e) {
							res = { status: 'error', frames: 0, signs: 0, planKey: HLS_PLAN_KEY, error: e.message, packs: [], near: [], names: [], inside: [] };
						}
						if (!res) {
							if (play.gone) {
								res = { status: 'gone', frames: 0, signs: 0, planKey: HLS_PLAN_KEY, error: play.reason || 'видео удалено', packs: [], near: [], names: [], inside: [] };
							} else if (play.restricted) {
								res = { status: 'restricted', frames: 0, signs: 0, planKey: HLS_PLAN_KEY, error: play.reason || 'доступ ограничен', packs: [], near: [], names: [], inside: [] };
							} else if (!play.hlsUrl) {
								res = { status: 'error', frames: 0, signs: 0, planKey: HLS_PLAN_KEY, error: play.reason || 'нет HLS-потока', packs: [], near: [], names: [], inside: [] };
							} else {
								res = await scanHlsVideo(v, {
									masterUrl: play.hlsUrl,
									headers: RUTUBE_HEADERS,
									mode: 'probe',
									index,
									scanner,
									refreshMasterUrl: async () => (await getPlayOptions(v.id)).hlsUrl,
									log: s => console.log(s),
								});
							}
						}
					}

					results.push({ video: v, res, source: item.source });
					const packNote = res.packs?.length
						? `✅ ${res.packs.map(p => `#${p.pack.id} «${p.pack.name}» (${p.themes} тем${p.hostBot === 1 ? ', бот' : ''})`).join(', ')}`
						: (res.status === 'done' ? (res.signs > 0 ? 'SIGame (вне базы)' : 'не SIGame') : `${res.status}: ${res.error || ''}`);
					console.log(`  → ${packNote} [${res.frames || 0} кадр., ${Math.round((res.ms || 0) / 1000)} с]`);

					if (useD1 && !item.gone) {
						try {
							if (res.status === 'done') {
								const { notified } = await saveExtPackStreams(v, res.packs);
								if (notified) console.log(`  звонков авторам: ${notified}`);
								if (v.channelId && (res.packs.length > 0 || (res.signs || 0) > 0)) {
									await upsertExtChannels(PLATFORM, [{
										channelId: v.channelId,
										title: v.channelTitle,
										source: item.source === 'channel' ? 'channel' : 'search',
										sigameDelta: 1,
									}]);
								}
							}
							await saveExtVideos(PLATFORM, [{
								...v,
								source: item.source,
								status: res.status,
								frames: res.frames,
								signs: res.signs,
								planKey: res.planKey,
								error: res.error,
							}]);
							await syncVideoOcrHints(v.vodId, PLATFORM, res).catch(() => {});
							processedTgIds.add(v.id);
							consecutiveD1Errors = 0;
						} catch (d1Err) {
							consecutiveD1Errors++;
							appendErrorLog(`D1 save (${v.vodId}, #${consecutiveD1Errors}/3): ${d1Err.message}`);
							console.warn(`  ⚠️ D1 не принял результат для ${v.vodId}: ${d1Err.message}`);
							if (consecutiveD1Errors >= 3) {
								stoppedReason = `D1 отказал ${consecutiveD1Errors} раз подряд (${d1Err.message})`;
								coolPause = true;
								break;
							}
						}
					}
				}

				if (useD1 && processedTgIds.size > 0 && tgQueue.length > 0) {
					await pruneTelegramQueue(PLATFORM, processedTgIds).catch(() => {});
				}

				writeSummary(markdown({
					heading: 'Записи Rutube',
					videoUrl: rutubeWatchUrl,
					alive,
					bridge,
					discovery,
					results,
					index,
					took: Date.now() - started,
					stoppedReason,
				}));
				if (o.out) fs.writeFileSync(o.out, JSON.stringify(results.map(details), null, '\t'));
				if (useD1 && !o.videos) {
					const processed = results.length;
					const errors = results.filter(r => r.res?.status === 'error').length;
					const nonErrorProcessed = processed - errors;
					const foundPacks = results.reduce((sum, r) => sum + (r.res?.packs?.length || 0), 0);
					const remaining = Math.max(0, items.length - processed);
					const maxWave = discovery?.maxWave || 4;
					const hasMore = remaining > 0 || wave < maxWave || nonErrorProcessed > 0;
					await setKvJson('gh_run_result_rutube', {
						runId: process.env.GITHUB_RUN_ID ? String(process.env.GITHUB_RUN_ID) : null,
						finishedAt: Date.now(),
						wave,
						maxWave,
						backfill: Boolean(o.backfill || loopMode),
						todoTotal: items.length,
						processed,
						nonErrorProcessed,
						remaining,
						foundPacks,
						errors,
						channelsTotal: discovery?.channelsTotal || 0,
						channelsChecked: discovery?.stats?.channelsChecked || 0,
						hasMore,
						stoppedReason,
					}).catch(() => {});
				}
			} catch (waveErr) {
				appendErrorLog(`сбой волны #${wave}: ${waveErr?.stack || waveErr?.message || waveErr}`);
				if (!loopMode) throw waveErr;
				console.error(`⚠️ Сбой волны #${wave}: ${waveErr?.message || waveErr}`);
				coolPause = true;
			}

			if (!loopMode || stopRequested || fatalStop) break;
			if (coolPause || results.length === 0) {
				console.log(`⏸ Пауза ${o.pause} мин до следующей волны Rutube…`);
				await sleepInterruptible(o.pause * 60_000);
			} else {
				console.log(`↻ Волна #${wave} завершена (просмотрено ${results.length}) — через 15 с перехожу к волне #${wave + 1}…`);
				await sleepInterruptible(15_000);
			}
		}
	} finally {
		if (loopMode) {
			process.off('SIGINT', onSignal);
			process.off('SIGTERM', onSignal);
		}
		scanner?.close();
	}
}

async function checkAliveRutube() {
	try {
		const vodIds = await aliveExtVideos(PLATFORM);
		if (!vodIds.length) return { checked: 0, dead: 0 };
		const dead = [];
		const live = [];
		for (const vodId of vodIds) {
			const id = vodId.replace(/^rt:/, '');
			try {
				const det = await getVideoDetails(id);
				if (det.gone || det.restricted || !det.video) {
					dead.push(vodId);
				} else {
					live.push({
						vodId,
						views: det.video.views,
						embedUrl: det.video.embedUrl,
						embeddable: det.video.embeddable,
					});
				}
			} catch (e) {
				console.warn(`живость Rutube ${id}: ${e.message}`);
			}
		}
		await markAliveExt(PLATFORM, dead, live);
		console.log(`живость Rutube: в полосе ${vodIds.length} записей, умерло ${dead.length}`);
		return { checked: vodIds.length, dead: dead.length };
	} catch (e) {
		console.log(`живость Rutube не проверилась: ${e.message}`);
		return { error: e.message };
	}
}

async function syncTwitchBridge(existingChannels, { force = false } = {}) {
	try {
		const logins = await confirmedTwitchLogins();
		const knownIds = new Set(existingChannels.map(c => String(c.channel_id)));
		const knownLogins = new Set(existingChannels.map(c => String(c.twitch_login || '').toLowerCase()).filter(Boolean));
		const checkedCache = await getKvJson('rutube_bridge_checked', { full: {}, partial: {} });
		const res = await bridgeTwitchToRutube(logins, knownIds, knownLogins, { checkedCache, force });
		if (res.channels.length) {
			await upsertExtChannels(PLATFORM, res.channels.map(c => ({ ...c, sigameDelta: 0 })));
		}
		if (res.checkedCache && (res.checked > 0 || force)) {
			await setKvJson('rutube_bridge_checked', res.checkedCache);
		}
		const note = res.integrityBlocked ? ' (socialMedias закрыты Twitch Integrity — взяты панели/описания)' : '';
		console.log(`мост Twitch → Rutube: проверено ${res.checked} каналов, добавлено ${res.channels.length}${note}`);
		return { checked: res.checked, added: res.channels.length, skippedCached: res.skippedCached || 0, integrityBlocked: res.integrityBlocked };
	} catch (e) {
		console.log(`мост Twitch → Rutube не сработал: ${e.message}`);
		return { error: e.message };
	}
}
