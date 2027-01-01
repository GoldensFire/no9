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
