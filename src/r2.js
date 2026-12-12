// Тонкий клиент Cloudflare R2 REST API (только для Node: дом и GitHub Actions).
//
// Кладёт и удаляет объекты приватной корзины firepacks-plagiarism тем же ключом
// CLOUDFLARE_API_TOKEN (с правом «Workers R2 Storage: Edit»), без S3 SDK.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLOUDFLARE_ENV, hasVpsConfig, VPS_ENV } from '../scripts/deploy/wrangler.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4';

export const PLAG_BUCKET = 'firepacks-plagiarism';

let cachedAccountId = null;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function readDatabaseId() {
	try {
		const raw = fs.readFileSync(path.join(root, 'wrangler.jsonc'), 'utf8');
		return /"database_id"\s*:\s*"([^"]+)"/.exec(raw)?.[1] ?? '';
	} catch {
		return '';
	}
}

const LOCAL_PLAG_DIR = (process.env.VPS_PLAG_DIR || '').trim();

function localPlagPath(key) {
	if (!LOCAL_PLAG_DIR) return null;
	const base = path.resolve(LOCAL_PLAG_DIR);
	const clean = String(key ?? '').replace(/^\/+/, '');
	if (!clean || clean.includes('\0')) return null;
	const full = path.resolve(base, clean);
	return full !== base && full.startsWith(base + path.sep) ? full : null;
}

/** Есть ли локальная папка NVMe, ключ VPS или Cloudflare для выгрузки разборов плагиата. */
export function hasR2Config() {
	return Boolean(LOCAL_PLAG_DIR || hasVpsConfig() || CLOUDFLARE_ENV.CLOUDFLARE_API_TOKEN);
}

/** Определить Cloudflare Account ID по переменной окружения или через API. */
export async function resolveAccountId() {
	if (cachedAccountId) {
		return cachedAccountId;
	}

	if (CLOUDFLARE_ENV.CLOUDFLARE_ACCOUNT_ID) {
		cachedAccountId = CLOUDFLARE_ENV.CLOUDFLARE_ACCOUNT_ID;
		return cachedAccountId;
	}

	const token = CLOUDFLARE_ENV.CLOUDFLARE_API_TOKEN;

	if (!token) {
		throw new Error('Не задан CLOUDFLARE_API_TOKEN (нужен для выгрузки в R2)');
	}

	const response = await fetch(`${CLOUDFLARE_API}/accounts`, {
		headers: { Authorization: `Bearer ${token}` },
	});
	const body = await response.json().catch(() => null);
	const accounts = body?.result ?? [];

	if (accounts.length === 1) {
		cachedAccountId = accounts[0].id;
		return cachedAccountId;
	}

	const dbId = readDatabaseId();

	for (const account of accounts) {
		if (!dbId) {
			cachedAccountId = account.id;
			return cachedAccountId;
		}

		const check = await fetch(`${CLOUDFLARE_API}/accounts/${account.id}/d1/database/${dbId}`, {
			headers: { Authorization: `Bearer ${token}` },
		});

		if (check.ok) {
			cachedAccountId = account.id;
			return cachedAccountId;
		}
	}

	throw new Error('Не удалось определить CLOUDFLARE_ACCOUNT_ID для R2');
}

function objectUrl(accountId, key, bucket = PLAG_BUCKET) {
	const encoded = key.split('/').map(encodeURIComponent).join('/');
	return `${CLOUDFLARE_API}/accounts/${accountId}/r2/buckets/${encodeURIComponent(bucket)}/objects/${encoded}`;
}

async function vpsR2Request(method, key, { body = null, contentType = null, attempts = 4 } = {}) {
	const encoded = key.split('/').map(encodeURIComponent).join('/');
	const url = `${VPS_ENV.VPS_URL}/_internal/r2/${encoded}`;
	const headers = { Authorization: `Bearer ${VPS_ENV.VPS_INTERNAL_TOKEN}` };
	if (contentType) {
		headers['Content-Type'] = contentType;
	}

	let lastError;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			const response = await fetch(url, {
				method,
				headers,
				...(body !== null ? { body } : {}),
				signal: AbortSignal.timeout(30_000),
			});
			if (response.ok || (method === 'DELETE' && response.status === 404)) {
				return true;
			}
			const retryable = response.status === 429 || response.status >= 500;
			const errText = await response.text().catch(() => '');
			if (retryable && attempt < attempts) {
				await sleep(1000 * attempt * attempt);
				continue;
			}
			throw new Error(`VPS R2 ${method} ${key}: HTTP ${response.status} ${errText.slice(0, 160)}`);
		} catch (error) {
			lastError = error;
			if (error.message.startsWith('VPS R2 ') || attempt === attempts) {
				throw error;
			}
			await sleep(1000 * attempt * attempt);
		}
	}
	throw lastError;
}

async function r2Request(method, key, { body = null, contentType = null, bucket = PLAG_BUCKET, attempts = 4 } = {}) {
	if (LOCAL_PLAG_DIR) {
		const target = localPlagPath(key);
		if (!target) {
			throw new Error(`Invalid local plag key: ${key}`);
		}
		if (method === 'PUT') {
			fs.mkdirSync(path.dirname(target), { recursive: true });
			const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
			fs.writeFileSync(tmp, body ?? Buffer.alloc(0));
			fs.renameSync(tmp, target);
			return true;
		}
		if (method === 'DELETE') {
			fs.rmSync(target, { force: true });
			return true;
		}
	}

	if (hasVpsConfig()) {
		return vpsR2Request(method, key, { body, contentType, attempts });
	}

	const token = CLOUDFLARE_ENV.CLOUDFLARE_API_TOKEN;

	if (!token) {
		throw new Error('Не задан CLOUDFLARE_API_TOKEN');
	}

	const accountId = await resolveAccountId();
	const url = objectUrl(accountId, key, bucket);
	const headers = { Authorization: `Bearer ${token}` };

	if (contentType) {
		headers['Content-Type'] = contentType;
	}

	let lastError;

	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			const response = await fetch(url, {
				method,
				headers,
				...(body !== null ? { body } : {}),
			});

			if (response.ok || (method === 'DELETE' && response.status === 404)) {
				return true;
			}

			const retryable = response.status === 429 || response.status >= 500;
			const errText = await response.text().catch(() => '');

			if (retryable && attempt < attempts) {
				await sleep(1000 * attempt * attempt);
				continue;
			}

			if (response.status === 401 || response.status === 403) {
				throw new Error(
					`R2 ${method} ${key}: HTTP ${response.status} — проверьте право «Workers R2 Storage: Edit» у CLOUDFLARE_API_TOKEN`,
				);
			}

			if (response.status === 404) {
				throw new Error(
					`R2 ${method} ${key}: бакет «${bucket}» не найден (создайте: npx wrangler r2 bucket create ${bucket})`,
				);
			}

			throw new Error(`R2 ${method} ${key}: HTTP ${response.status} ${errText.slice(0, 160)}`);
		} catch (error) {
			lastError = error;

			if (error.message.startsWith('R2 ') || attempt === attempts) {
				throw error;
			}

			await sleep(1000 * attempt * attempt);
		}
	}

	throw lastError;
}

/**
 * Загрузить бинарный объект в приватную корзину R2.
 * Для gzip-файлов передаём Content-Type: application/gzip (без Content-Encoding),
 * чтобы прокси не распаковывали тело при PUT; Worker сам отдаёт Content-Encoding: gzip.
 */
export async function putR2Object(key, buffer, contentType = 'application/octet-stream', bucket = PLAG_BUCKET) {
	return r2Request('PUT', key, { body: buffer, contentType, bucket });
}

/** Удалить объект из приватной корзины R2 (404 считается успехом). */
export async function deleteR2Object(key, bucket = PLAG_BUCKET) {
	return r2Request('DELETE', key, { bucket });
}
