// HTTP/HTTPS GET с переключением между IP-адресами одного хоста.
//
// Штатный fetch() (undici) в Node при нескольких IPv4-записях у домена стучится
// только в первый адрес и не пробует второй при ConnectTimeout. У rutube.ru
// один из двух IPv4 периодически не отвечает (SYN drop → 10 с таймаут),
// из-за чего треть запросов падала с «TypeError: fetch failed».
//
// Этот модуль сам резолвит все IP, запоминает рабочий адрес и на 10 минут
// отправляет неотвечающий IP в хвост, сохраняя валидацию TLS/SNI по имени хоста.
// Только для Node-сканеров — в Worker (cf/) не импортируется.

import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';

const DNS_TTL_MS = 5 * 60_000;
const BAD_IP_TTL_MS = 10 * 60_000;
const GOOD_IP_TTL_MS = 10 * 60_000;
const MAX_AGENTS = 64;

const dnsCache = new Map(); // host → { addrs, expiresAt }
const badIps = new Map(); // ip → expiresAt
const goodIps = new Map(); // host → { address, family, expiresAt }
const agents = new Map(); // `${proto}//${ip}:${port}` → Agent

function agentFor(isHttps, ip, port) {
	const key = `${isHttps ? 'https' : 'http'}://${ip}:${port}`;
	let agent = agents.get(key);
	if (agent) return agent;
	if (agents.size >= MAX_AGENTS) {
		const oldest = agents.keys().next().value;
		agents.get(oldest)?.destroy();
		agents.delete(oldest);
	}
	const Ctor = isHttps ? https.Agent : http.Agent;
	agent = new Ctor({ keepAlive: true, maxSockets: 10, maxFreeSockets: 4 });
	agents.set(key, agent);
	return agent;
}

async function resolveCandidates(hostname) {
	const ipVer = net.isIP(hostname);
	if (ipVer) return [{ address: hostname, family: ipVer }];

	const now = Date.now();
	let cached = dnsCache.get(hostname);
	if (!cached || cached.expiresAt <= now) {
		const raw = await dns.lookup(hostname, { all: true });
		const seen = new Set();
		const addrs = [];
		for (const item of raw) {
			if (!item?.address || seen.has(item.address)) continue;
			seen.add(item.address);
			addrs.push({ address: item.address, family: item.family || (net.isIP(item.address) || 4) });
		}
		if (!addrs.length) throw new Error(`DNS не вернул адресов для ${hostname}`);
		cached = { addrs, expiresAt: now + DNS_TTL_MS };
		dnsCache.set(hostname, cached);
	}

	const preferred = goodIps.get(hostname);
	const preferredIp = preferred && preferred.expiresAt > now ? preferred.address : null;

	const first = [];
	const healthy = [];
	const cooled = [];
	for (const a of cached.addrs) {
		const badUntil = badIps.get(a.address) || 0;
		if (badUntil > now) {
			cooled.push(a);
		} else if (a.address === preferredIp) {
			first.push(a);
		} else {
			healthy.push(a);
		}
	}
	return [...first, ...healthy, ...cooled];
}

function decompress(buf, encoding) {
	if (!buf.length) return buf;
	const enc = String(encoding || '').toLowerCase().trim();
	if (!enc || enc === 'identity') return buf;
	if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf);
	if (enc === 'deflate') return zlib.inflateSync(buf);
	if (enc === 'br') return zlib.brotliDecompressSync(buf);
	return buf;
}

function requestOnce(u, target, { headers, timeoutMs, connectTimeoutMs }) {
	const isHttps = u.protocol === 'https:';
	const port = u.port ? Number(u.port) : (isHttps ? 443 : 80);
	const mod = isHttps ? https : http;
	const hasRange = Object.keys(headers).some(k => k.toLowerCase() === 'range');
	const hasEnc = Object.keys(headers).some(k => k.toLowerCase() === 'accept-encoding');
	const reqHeaders = {
		...headers,
		...(hasEnc ? {} : { 'Accept-Encoding': hasRange ? 'identity' : 'gzip, deflate' }),
	};

	return new Promise((resolve, reject) => {
		let settled = false;
		let responded = false;
		let connectTimer = null;
		let totalTimer = null;

		const cleanup = () => {
			if (connectTimer) {
				clearTimeout(connectTimer);
				connectTimer = null;
			}
			if (totalTimer) {
				clearTimeout(totalTimer);
				totalTimer = null;
			}
		};

		const fail = err => {
			if (settled) return;
			settled = true;
			cleanup();
			err.beforeResponse = !responded;
			reject(err);
		};

		const req = mod.request({
			hostname: u.hostname,
			port,
			path: `${u.pathname}${u.search}`,
			method: 'GET',
			headers: reqHeaders,
			agent: agentFor(isHttps, target.address, port),
			servername: isHttps && !net.isIP(u.hostname) ? u.hostname : undefined,
			lookup: (_h, opts, cb) => {
				if (opts?.all) cb(null, [{ address: target.address, family: target.family }]);
				else cb(null, target.address, target.family);
			},
		}, res => {
			responded = true;
			if (connectTimer) {
				clearTimeout(connectTimer);
				connectTimer = null;
			}
			const chunks = [];
			res.on('data', chunk => chunks.push(chunk));
			res.on('end', () => {
				if (settled) return;
				settled = true;
				cleanup();
				try {
					const raw = Buffer.concat(chunks);
					const buf = decompress(raw, res.headers['content-encoding']);
					resolve({
						status: res.statusCode || 0,
						ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
						url: u.href,
						headers: res.headers,
						buffer: () => buf,
						text: () => buf.toString('utf8'),
						json: () => JSON.parse(buf.toString('utf8')),
					});
				} catch (e) {
					reject(e);
				}
			});
			res.on('error', fail);
		});

		req.on('socket', socket => {
			if (!socket.connecting) return;
			const clearConnect = () => {
				if (connectTimer) {
					clearTimeout(connectTimer);
					connectTimer = null;
				}
			};
			connectTimer = setTimeout(() => {
				const err = new Error(`connect timeout ${target.address}:${port}`);
				err.code = 'ETIMEDOUT';
				req.destroy(err);
			}, connectTimeoutMs);
			socket.once(isHttps ? 'secureConnect' : 'connect', clearConnect);
			socket.once('close', clearConnect);
			socket.once('error', clearConnect);
		});

		totalTimer = setTimeout(() => {
			const err = new Error(`таймаут ${Math.round(timeoutMs / 1000)} с (${u.hostname})`);
			err.code = 'ETIMEDOUT';
			req.destroy(err);
		}, timeoutMs);

		req.on('error', fail);
		req.end();
	});
}

/**
 * Выполнить HTTP/HTTPS GET с автоматическим переходом на запасной IP хоста
 * при таймауте/отказе соединения и поддержкой редиректов.
 */
export async function fetchMultiIp(url, {
	headers = {},
	timeoutMs = 25_000,
	connectTimeoutMs = 6_000,
	maxRedirects = 5,
} = {}) {
	let currentUrl = String(url);

	for (let hop = 0; hop <= maxRedirects; hop++) {
		const u = new URL(currentUrl);
		const candidates = await resolveCandidates(u.hostname);
		let lastErr = null;
		let response = null;

		for (const target of candidates) {
			try {
				response = await requestOnce(u, target, { headers, timeoutMs, connectTimeoutMs });
				badIps.delete(target.address);
				goodIps.set(u.hostname, {
					address: target.address,
					family: target.family,
					expiresAt: Date.now() + GOOD_IP_TTL_MS,
				});
				break;
			} catch (err) {
				lastErr = err;
				if (err.beforeResponse) {
					badIps.set(target.address, Date.now() + BAD_IP_TTL_MS);
					if (goodIps.get(u.hostname)?.address === target.address) {
						goodIps.delete(u.hostname);
					}
					continue;
				}
				throw err;
			}
		}

		if (!response) {
			const code = lastErr?.code || lastErr?.cause?.code || '';
			const detail = lastErr?.message || 'network error';
			throw new Error(code && !detail.includes(code) ? `${detail} (${code})` : detail);
		}

		const loc = response.headers.location;
		if (loc && [301, 302, 303, 307, 308].includes(response.status) && hop < maxRedirects) {
			currentUrl = new URL(Array.isArray(loc) ? loc[0] : loc, currentUrl).href;
			continue;
		}

		return response;
	}

	throw new Error(`слишком много редиректов (${url})`);
}
