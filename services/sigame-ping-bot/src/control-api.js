// Локальный HTTP API управления ботом на 127.0.0.1:3099 для панели /admin FirePacks.
// Защищён общим секретом X-Bot-Secret и доступен только с loopback.

import crypto from 'node:crypto';
import http from 'node:http';
import { testDiscordConnectivity } from './proxy.js';
import { auditGuildRoles } from './roles-audit.js';
import { syncAutoModRule } from './automod.js';
import { syncGuildCommands } from './commands.js';
import { labelCooldownRows, labelLogRows } from './log-labels.js';

function timingSafeEqualStr(a, b) {
	const ab = Buffer.from(String(a ?? ''), 'utf8');
	const bb = Buffer.from(String(b ?? ''), 'utf8');
	if (ab.length !== bb.length || ab.length === 0) return false;
	return crypto.timingSafeEqual(ab, bb);
}

function sendJson(res, status, data) {
	const body = JSON.stringify(data);
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Content-Length': Buffer.byteLength(body),
		'Cache-Control': 'no-store',
	});
	res.end(body);
}

async function readJsonBody(req) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > 512 * 1024) {
			throw new Error('Тело запроса слишком велико');
		}
		chunks.push(chunk);
	}
	if (chunks.length === 0) return {};
	return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function readBinaryBody(req, maxBytes = 100 * 1024 * 1024) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > maxBytes) {
			throw new Error(`Размер загружаемого архива превышает лимит (${Math.round(maxBytes / 1024 / 1024)} МБ)`);
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

export function startControlApi({
	host = '127.0.0.1',
	port = 3099,
	secret = '',
	proxyUrl = '',
	startedAt = Date.now(),
	configStore,
	db,
	getClient,
	getGuild,
	getInviteStats,
	getSigameMonitor = null,
	getBackupManager = null,
	getBackupGuard = null,
	onConfigSaved = null,
	onRestartRequest,
}) {
	const server = http.createServer(async (req, res) => {
		try {
			if (secret) {
				const provided = req.headers['x-bot-secret'];
				if (!timingSafeEqualStr(provided, secret)) {
					sendJson(res, 403, { error: 'Forbidden' });
					return;
				}
			}

			const url = new URL(req.url || '/', `http://${host}:${port}`);

			if (url.pathname === '/status' && req.method === 'GET') {
				const client = getClient();
				const guild = getGuild();
				const config = configStore.get();
				const mem = process.memoryUsage();
				const memberCount = Number(guild?.memberCount ?? 0);

				sendJson(res, 200, {
					ok: true,
					ready: Boolean(client?.isReady?.()),
					wsStatus: client?.ws?.status ?? null,
					wsPingMs: Number.isFinite(client?.ws?.ping) ? Math.round(client.ws.ping) : null,
					botTag: client?.user?.tag ?? null,
					botId: client?.user?.id ?? null,
					guildId: guild?.id ?? config.guildId ?? null,
					guildName: guild?.name ?? null,
					memberCount,
					memberLimit: 10_000,
					messageContentWarning: memberCount >= 9000,
					uptimeSec: Math.round((Date.now() - startedAt) / 1000),
					rssMB: Number((mem.rss / 1024 / 1024).toFixed(1)),
					heapMB: Number((mem.heapUsed / 1024 / 1024).toFixed(1)),
					nodeVersion: process.version,
					proxyUrl: proxyUrl || 'direct',
					mode: config.pings.mode,
					deliveryMode: config.pings.deliveryMode,
					invitesEnabled: config.invites.enabled,
					vipGuardEnabled: Boolean(config.vipGuard?.enabled),
					gatherEnabled: Boolean(config.gather?.enabled),
					sigameMonitor: getSigameMonitor?.()?.getStatusSnapshot?.() ?? null,
					inviteCache: getInviteStats?.() ?? { ownInvites: 0, resolvedCache: 0 },
					stats24h: db.getStats24h(),
				});
				return;
			}

			if (url.pathname === '/config' && req.method === 'GET') {
				sendJson(res, 200, { ok: true, config: configStore.get() });
				return;
			}

			if (url.pathname === '/config' && req.method === 'POST') {
				const body = await readJsonBody(req);
				const saved = configStore.save(body?.config ?? body);
				onConfigSaved?.(saved);
				sendJson(res, 200, { ok: true, config: saved });
				return;
			}

			if (url.pathname === '/audit-roles' && req.method === 'POST') {
				const guild = getGuild();
				const report = await auditGuildRoles(guild, configStore.get());
				sendJson(res, 200, report);
				return;
			}

			if (url.pathname === '/sync-automod' && req.method === 'POST') {
				const guild = getGuild();
				const result = await syncAutoModRule(guild, configStore);
				sendJson(res, 200, result);
				return;
			}

			if (url.pathname === '/cooldowns' && req.method === 'GET') {
				const now = Date.now();
				const config = configStore.get();
				const roleNameById = new Map((config.roles ?? []).map(r => [r.realRoleId, r.name]));
				const rows = db.listActiveCooldowns(now).map(r => ({
					scope: r.scope,
					scopeId: r.scope_id,
					roleId: r.role_id,
					roleName: r.role_id === '*' ? (r.last_role_name || '*') : (roleNameById.get(r.role_id) || r.last_role_name || r.role_id),
					lastRoleName: r.last_role_name,
					expiresAt: Number(r.expires_at),
					remainingSec: Math.max(0, Math.ceil((Number(r.expires_at) - now) / 1000)),
					triggeredBy: r.triggered_by,
					channelId: r.channel_id,
					createdAt: Number(r.created_at),
				}));
				sendJson(res, 200, { ok: true, cooldowns: labelCooldownRows(rows, getGuild()) });
				return;
			}

			if (url.pathname === '/cooldowns/clear' && req.method === 'POST') {
				const body = await readJsonBody(req);
				const removed = db.clearCooldown({
					all: Boolean(body.all),
					scope: body.scope,
					scopeId: body.scopeId,
					roleId: body.roleId,
				});
				sendJson(res, 200, { ok: true, removed });
				return;
			}

			if (url.pathname === '/logs' && req.method === 'GET') {
				const kind = url.searchParams.get('kind') || 'pings';
				const limit = Number(url.searchParams.get('limit') || 50);
				const offset = Number(url.searchParams.get('offset') || 0);
				const result = url.searchParams.get('result') || 'all';
				const guild = getGuild();
				const config = configStore.get();
				const labeled = (k, data) => ({ ok: true, kind: k, ...data, rows: labelLogRows(k, data.rows, guild, config) });
				if (kind === 'invites') {
					sendJson(res, 200, labeled('invites', db.listInviteLogs({ limit, offset })));
					return;
				}
				if (kind === 'vip') {
					sendJson(res, 200, labeled('vip', db.listVipPingLogs({ limit, offset })));
					return;
				}
				if (kind === 'gathers') {
					sendJson(res, 200, labeled('gathers', db.listGatherEvents({ limit, offset })));
					return;
				}
				sendJson(res, 200, labeled('pings', db.listPingLogs({ result, limit, offset })));
				return;
			}

			if (url.pathname === '/action' && req.method === 'POST') {
				const body = await readJsonBody(req);
				const action = String(body?.action ?? '').trim();

				if (action === 'reload') {
					const cfg = configStore.load();
					onConfigSaved?.(cfg);
					sendJson(res, 200, { ok: true, action, config: cfg });
					return;
				}

				if (action === 'sync-commands') {
					const resCmd = await syncGuildCommands(getGuild());
					sendJson(res, 200, { action, ...resCmd });
					return;
				}

				if (action === 'sigame-check') {
					const mon = getSigameMonitor?.();
					if (!mon) {
						sendJson(res, 500, { error: 'Монитор SIGame не инициализирован' });
						return;
					}
					const health = await mon.checkHealth();
					sendJson(res, 200, { ok: true, action, health, outage: mon.getOutageState() });
					return;
				}

				if (action === 'outage-on') {
					const mon = getSigameMonitor?.();
					const result = await mon.activateOutage({
						reason: String(body?.reason ?? ''),
						source: 'manual',
						startedBy: 'admin-panel',
					});
					sendJson(res, 200, { ok: true, action, ...result });
					return;
				}

				if (action === 'outage-off') {
					const mon = getSigameMonitor?.();
					const result = await mon.deactivateOutage({
						comment: String(body?.comment ?? ''),
						source: 'manual',
					});
					sendJson(res, 200, { ok: true, action, ...result });
					return;
				}

				if (action === 'test-proxy') {
					const probe = await testDiscordConnectivity(proxyUrl);
					sendJson(res, 200, { action, ...probe });
					return;
				}

				if (action === 'restart') {
					sendJson(res, 200, { ok: true, action, message: 'Перезапуск бота инициирован' });
					setTimeout(() => onRestartRequest?.(), 250).unref?.();
					return;
				}

				sendJson(res, 400, { error: `Неизвестное действие: ${action}` });
				return;
			}

			// --- Подсистема резервного копирования Discord-сервера (/backups/*) ---
			if (url.pathname === '/backups' || url.pathname.startsWith('/backups/')) {
				const bm = getBackupManager?.();
				if (!bm) {
					sendJson(res, 501, { error: 'Модуль бэкапов не инициализирован' });
					return;
				}

				if (url.pathname === '/backups' && req.method === 'GET') {
					const guildId = url.searchParams.get('guildId') || '';
					const limit = Number(url.searchParams.get('limit') || 100);
					sendJson(res, 200, bm.listBackups({ guildId, limit }));
					return;
				}

				if (url.pathname === '/backups/create' && req.method === 'POST') {
					const body = await readJsonBody(req);
					const { job } = bm.startCreateJob({
						guildId: body.guildId || '',
						kind: 'manual',
						label: body.label || '',
						pinned: Boolean(body.pinned),
						createdBy: 'admin-panel',
						options: {
							...(body.includeAssets !== undefined ? { includeAssets: Boolean(body.includeAssets) } : {}),
							...(body.includeBans !== undefined ? { includeBans: Boolean(body.includeBans) } : {}),
							...(body.includePins !== undefined ? { includePins: Boolean(body.includePins) } : {}),
							...(body.includeInfoMessages !== undefined ? { includeInfoMessages: Boolean(body.includeInfoMessages) } : {}),
							...(body.includeMemberRoles ? { includeMemberRoles: String(body.includeMemberRoles) } : {}),
						},
					});
					sendJson(res, 202, { ok: true, jobId: job.id, job });
					return;
				}

				// Этап 3: Живой щит (дрифт-отчёты и Anti-Nuke)
				if (url.pathname === '/backups/guard' && req.method === 'GET') {
					const bg = getBackupGuard?.();
					if (!bg) {
						sendJson(res, 501, { error: 'Живой щит не инициализирован' });
						return;
					}
					const guildId = url.searchParams.get('guildId') || '';
					const limit = Number(url.searchParams.get('limit') || 30);
					sendJson(res, 200, { ok: true, guard: bg.getStatus({ guildId, limit }) });
					return;
				}

				if (url.pathname === '/backups/guard/drift-check' && req.method === 'POST') {
					const bg = getBackupGuard?.();
					if (!bg) {
						sendJson(res, 501, { error: 'Живой щит не инициализирован' });
						return;
					}
					const body = await readJsonBody(req);
					const result = await bg.runDriftCheck({
						force: body.force !== false,
						guildId: body.guildId || '',
					});
					sendJson(res, 200, result);
					return;
				}

				// Этап 4: Инкрементальный архив каналов
				if (url.pathname === '/backups/archive' && req.method === 'GET') {
					const guildId = url.searchParams.get('guildId') || '';
					sendJson(res, 200, bm.listArchives({ guildId }));
					return;
				}

				if (url.pathname === '/backups/archive/sync' && req.method === 'POST') {
					const body = await readJsonBody(req);
					const { job } = bm.startArchiveSyncJob({
						guildId: body.guildId || '',
						channelIds: Array.isArray(body.channelIds) ? body.channelIds : null,
						maxMessagesPerSync: body.maxMessagesPerSync ? Number(body.maxMessagesPerSync) : null,
						startedBy: 'admin-panel',
					});
					sendJson(res, 202, { ok: true, jobId: job.id, job });
					return;
				}

				const arcExportMatch = url.pathname.match(/^\/backups\/archive\/([^/]+)\/export$/);
				if (arcExportMatch && req.method === 'GET') {
					const format = url.searchParams.get('format') === 'json' ? 'json' : 'html';
					const { filename, contentType, buffer } = bm.exportArchive(decodeURIComponent(arcExportMatch[1]), format);
					res.writeHead(200, {
						'Content-Type': contentType,
						'Content-Disposition': `attachment; filename="${filename}"`,
						'Content-Length': buffer.length,
						'Cache-Control': 'no-store',
					});
					res.end(buffer);
					return;
				}

				const arcDelMatch = url.pathname.match(/^\/backups\/archive\/([^/]+)$/);
				if (arcDelMatch && req.method === 'DELETE') {
					sendJson(res, 200, bm.deleteArchive(decodeURIComponent(arcDelMatch[1])));
					return;
				}

				if (url.pathname === '/backups/import' && req.method === 'POST') {
					const label = url.searchParams.get('label') || '';
					const buf = await readBinaryBody(req, 100 * 1024 * 1024);
					const imported = bm.importBackup(buf, { createdBy: 'admin-panel', label });
					sendJson(res, 200, imported);
					return;
				}

				if (url.pathname === '/backups/template-sync' && req.method === 'POST') {
					const body = await readJsonBody(req);
					const result = await bm.syncTemplate({ guildId: body.guildId || '' });
					sendJson(res, 200, result);
					return;
				}

				const jobCancelMatch = url.pathname.match(/^\/backups\/jobs\/([^/]+)\/cancel$/);
				if (jobCancelMatch && req.method === 'POST') {
					const result = bm.cancelJob(decodeURIComponent(jobCancelMatch[1]));
					sendJson(res, result.ok ? 200 : 404, result);
					return;
				}

				const jobMatch = url.pathname.match(/^\/backups\/jobs\/([^/]+)$/);
				if (jobMatch && req.method === 'GET') {
					const job = bm.getJob(decodeURIComponent(jobMatch[1]));
					if (!job) {
						sendJson(res, 404, { error: 'Задача не найдена' });
						return;
					}
					sendJson(res, 200, { ok: true, job });
					return;
				}

				const blobMatch = url.pathname.match(/^\/backups\/([^/]+)\/blob\/([a-f0-9]{64})$/i);
				if (blobMatch && req.method === 'GET') {
					const blob = bm.getBlob(decodeURIComponent(blobMatch[1]), blobMatch[2]);
					if (!blob) {
						sendJson(res, 404, { error: 'Файл не найден' });
						return;
					}
					res.writeHead(200, {
						'Content-Type': blob.mime,
						'Content-Length': blob.buffer.length,
						'Cache-Control': 'private, max-age=3600',
					});
					res.end(blob.buffer);
					return;
				}

				const diffMatch = url.pathname.match(/^\/backups\/([^/]+)\/diff$/);
				if (diffMatch && req.method === 'GET') {
					const against = url.searchParams.get('against') || 'live';
					const result = await bm.diffBackup(decodeURIComponent(diffMatch[1]), against);
					sendJson(res, 200, result);
					return;
				}

				const pinMatch = url.pathname.match(/^\/backups\/([^/]+)\/pin$/);
				if (pinMatch && req.method === 'POST') {
					const body = await readJsonBody(req);
					const result = bm.pinBackup(decodeURIComponent(pinMatch[1]), body);
					sendJson(res, 200, result);
					return;
				}

				const dlMatch = url.pathname.match(/^\/backups\/([^/]+)\/download$/);
				if (dlMatch && req.method === 'GET') {
					const { filename, buffer } = bm.exportBackup(decodeURIComponent(dlMatch[1]));
					res.writeHead(200, {
						'Content-Type': 'application/gzip',
						'Content-Disposition': `attachment; filename="${filename}"`,
						'Content-Length': buffer.length,
						'Cache-Control': 'no-store',
					});
					res.end(buffer);
					return;
				}

				const restoreRolesMatch = url.pathname.match(/^\/backups\/([^/]+)\/restore-roles$/);
				if (restoreRolesMatch && req.method === 'POST') {
					const body = await readJsonBody(req);
					const { job } = bm.startRestoreMemberRolesJob(decodeURIComponent(restoreRolesMatch[1]), body, { startedBy: 'admin-panel' });
					sendJson(res, 202, { ok: true, jobId: job.id, job });
					return;
				}

				const restoreMatch = url.pathname.match(/^\/backups\/([^/]+)\/restore$/);
				if (restoreMatch && req.method === 'POST') {
					const body = await readJsonBody(req);
					const { job } = bm.startRestoreJob(decodeURIComponent(restoreMatch[1]), body, { startedBy: 'admin-panel' });
					sendJson(res, 202, { ok: true, jobId: job.id, job });
					return;
				}

				const itemMatch = url.pathname.match(/^\/backups\/([^/]+)$/);
				if (itemMatch && req.method === 'GET') {
					const details = bm.getBackupDetails(decodeURIComponent(itemMatch[1]));
					sendJson(res, 200, details);
					return;
				}
				if (itemMatch && req.method === 'DELETE') {
					const result = bm.deleteBackup(decodeURIComponent(itemMatch[1]));
					sendJson(res, 200, result);
					return;
				}
			}

			sendJson(res, 404, { error: 'Not Found' });
		} catch (err) {
			sendJson(res, 500, { error: err?.message || String(err) });
		}
	});

	server.listen(port, host, () => {
		console.log(`Control API слушает http://${host}:${port}`);
	});

	return server;
}
