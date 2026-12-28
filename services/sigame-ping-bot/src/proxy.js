// Транспорт до Discord через локальный SOCKS5h прокси ByeDPI (ciadpi на 127.0.0.1:1080).
// Поддерживает как REST (undici.Agent с SocksClient), так и WebSocket (SocksProxyAgent),
// а также живую диагностику подключения для кнопки «Тест подключения» в /admin.

import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import tls from 'node:tls';
import { Agent as UndiciAgent, request as undiciRequest } from 'undici';
import { SocksClient } from 'socks';
import { SocksProxyAgent } from 'socks-proxy-agent';

const require = createRequire(import.meta.url);

export function parseProxyUrl(proxyUrl) {
	const clean = String(proxyUrl ?? '').trim();
	if (!clean) return null;
	const u = new URL(clean);
	return {
		url: clean,
		protocol: u.protocol,
		host: u.hostname,
		port: Number(u.port || 1080),
	};
}

export function createDiscordProxyAgents(proxyUrl) {
	const parsed = parseProxyUrl(proxyUrl);
	if (!parsed) {
		return { restAgent: undefined, wsAgent: undefined, proxy: null };
	}

	const wsAgent = new SocksProxyAgent(parsed.url);

	const restAgent = new UndiciAgent({
		pipelining: 0,
		keepAliveTimeout: 5_000,
		keepAliveMaxTimeout: 10_000,
		connect: (opts, cb) => {
			const host = opts.hostname || opts.host;
			const port = Number(opts.port || (opts.protocol === 'https:' ? 443 : 80));
			SocksClient.createConnection({
				proxy: { host: parsed.host, port: parsed.port, type: 5 },
				command: 'connect',
				destination: { host, port },
				timeout: 15_000,
			}).then(({ socket }) => {
				if (opts.protocol === 'https:') {
					let settled = false;
					const finish = (err, res) => {
						if (settled) return;
						settled = true;
						clearTimeout(handshakeTimer);
						cb(err, res);
					};
					const tlsSocket = tls.connect({
						socket,
						servername: opts.servername || host,
					}, () => finish(null, tlsSocket));
					const handshakeTimer = setTimeout(() => {
						tlsSocket.destroy();
						socket.destroy();
						finish(new Error(`TLS handshake timeout (${host})`), null);
					}, 10_000);
					handshakeTimer.unref?.();
					tlsSocket.once('error', err => finish(err, null));
					tlsSocket.once('close', () => finish(new Error(`TLS closed before handshake (${host})`), null));
				} else {
					cb(null, socket);
				}
			}).catch(err => cb(err, null));
		},
	});

	return { restAgent, wsAgent, proxy: parsed };
}

/**
 * @discordjs/ws в discord.js v14 создаёт WebSocket через пакет `ws` без проброса
 * `ws.agent`, а `ws` по умолчанию подставляет свой `opts.createConnection`, минуя
 * `https.globalAgent`. Перехватываем только WebSocket-апгрейды в `node:https.request`
 * и направляем их через локальный SOCKS5h SocksProxyAgent (ByeDPI).
 */
export function installWsSocksProxy(wsAgent) {
	if (!wsAgent) return;
	const httpsMod = require('node:https');
	if (httpsMod.__sigameWsProxyInstalled) return;
	const origRequest = httpsMod.request;
	httpsMod.request = function patchedHttpsRequest(urlOrOpts, optsOrCb, maybeCb) {
		if (urlOrOpts && typeof urlOrOpts === 'object' && !(urlOrOpts instanceof URL)) {
			const hdrs = urlOrOpts.headers;
			const isWs = hdrs && (hdrs.Upgrade === 'websocket' || hdrs.upgrade === 'websocket');
			if (isWs && !urlOrOpts.agent) {
				const next = { ...urlOrOpts, agent: wsAgent };
				delete next.createConnection;
				return origRequest.call(this, next, optsOrCb, maybeCb);
			}
		}
		return origRequest.call(this, urlOrOpts, optsOrCb, maybeCb);
	};
	httpsMod.__sigameWsProxyInstalled = true;
}

/**
 * Живая проверка: GET /api/v10/gateway + WebSocket handshake до OP 10 Hello через прокси.
 */
export async function testDiscordConnectivity(proxyUrl) {
	const parsed = parseProxyUrl(proxyUrl);
	const { restAgent } = createDiscordProxyAgents(proxyUrl);
	const t0 = Date.now();
	const result = {
		ok: false,
		proxy: parsed ? parsed.url : 'direct',
		restOk: false,
		restStatus: 0,
		restMs: 0,
		wsOk: false,
		wsMs: 0,
		heartbeatInterval: null,
		error: null,
	};

	try {
		const res = await undiciRequest('https://discord.com/api/v10/gateway', {
			method: 'GET',
			dispatcher: restAgent,
			headersTimeout: 10_000,
			bodyTimeout: 10_000,
		});
		const text = await res.body.text();
		result.restStatus = res.statusCode;
		result.restMs = Date.now() - t0;
		result.restOk = res.statusCode === 200 && text.includes('gateway.discord.gg');
	} catch (err) {
		result.restMs = Date.now() - t0;
		result.error = `REST: ${err.message}`;
		return result;
	} finally {
		await restAgent?.close?.().catch(() => {});
	}

	const tWs = Date.now();
	try {
		const hello = await probeGatewayHello(parsed);
		result.wsMs = Date.now() - tWs;
		result.wsOk = hello?.op === 10;
		result.heartbeatInterval = hello?.d?.heartbeat_interval ?? null;
	} catch (err) {
		result.wsMs = Date.now() - tWs;
		result.error = `WS: ${err.message}`;
		return result;
	}

	result.ok = result.restOk && result.wsOk;
	return result;
}

async function probeGatewayHello(parsedProxy) {
	const host = 'gateway.discord.gg';
	let rawSocket;
	if (parsedProxy) {
		const conn = await SocksClient.createConnection({
			proxy: { host: parsedProxy.host, port: parsedProxy.port, type: 5 },
			command: 'connect',
			destination: { host, port: 443 },
			timeout: 10_000,
		});
		rawSocket = conn.socket;
	}

	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			tlsSock?.destroy();
			reject(new Error('Таймаут ожидания OP 10 Hello (10 с)'));
		}, 10_000);

		const tlsSock = tls.connect(
			rawSocket ? { socket: rawSocket, servername: host } : { host, port: 443, servername: host },
			() => {
				const key = crypto.randomBytes(16).toString('base64');
				tlsSock.write(
					'GET /?v=10&encoding=json HTTP/1.1\r\n'
					+ `Host: ${host}\r\n`
					+ 'Upgrade: websocket\r\n'
					+ 'Connection: Upgrade\r\n'
					+ `Sec-WebSocket-Key: ${key}\r\n`
					+ 'Sec-WebSocket-Version: 13\r\n\r\n',
				);
			},
		);

		let buf = Buffer.alloc(0);
		let headerDone = false;

		tlsSock.on('data', chunk => {
			buf = Buffer.concat([buf, chunk]);
			if (!headerDone) {
				const idx = buf.indexOf('\r\n\r\n');
				if (idx === -1) return;
				const head = buf.subarray(0, idx).toString('utf8');
				buf = buf.subarray(idx + 4);
				headerDone = true;
				if (!head.includes('101')) {
					clearTimeout(timer);
					tlsSock.destroy();
					reject(new Error(`WS handshake failed: ${head.split('\r\n')[0]}`));
					return;
				}
			}
			if (buf.length >= 2) {
				let len = buf[1] & 0x7f;
				let off = 2;
				if (len === 126) {
					if (buf.length < 4) return;
					len = buf.readUInt16BE(2);
					off = 4;
				} else if (len === 127) {
					if (buf.length < 10) return;
					len = Number(buf.readBigUInt64BE(2));
					off = 10;
				}
				if (buf.length >= off + len) {
					const payload = buf.subarray(off, off + len).toString('utf8');
					clearTimeout(timer);
					tlsSock.destroy();
					try {
						resolve(JSON.parse(payload));
					} catch (e) {
						reject(e);
					}
				}
			}
		});

		tlsSock.once('error', err => {
			clearTimeout(timer);
			reject(err);
		});
	});
}
