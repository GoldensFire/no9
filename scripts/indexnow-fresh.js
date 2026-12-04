// Лёгкий пинг IndexNow из ночного обхода (GitHub Actions):
// читает /sitemap-fresh.xml по HTTP (без импорта cf/src/, web/ и src/meta/,
// которых нет в репозитории Actions) и отправляет в IndexNow только свежие
// адреса, которых ещё нет в indexnow_sent (или у которых изменился lastmod).
//
// Работает по аналогии с scripts/recrawl.js: хранит память в data/sibase.db
// (таблица indexnow_sent общая с scripts/deploy/indexnow.js), чтобы память
// уезжала на полку вместе с базой.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { root } from './deploy/options.js';
import { siteOrigin } from './deploy/site.js';

const INDEXNOW_KEY = 'abce43ca71328719000c6012c346e9b2';
const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/indexnow';
const INDEXNOW_LIMIT = 10000;

const unescapeHtml = text => text
	.replace(/&lt;/g, '<')
	.replace(/&gt;/g, '>')
	.replace(/&quot;/g, '"')
	.replace(/&amp;/g, '&');

function isContinuation(url) {
	const { pathname } = new URL(url);
	return !pathname.startsWith('/pack/') && /\/\d+$/.test(pathname);
}

function isTranslatedSection(url) {
	const { pathname } = new URL(url);
	return /^\/(en|uk|kk)(\/|$)/.test(pathname) && !/^\/(en|uk|kk)\/pack\//.test(pathname);
}

async function readFreshSitemap(origin) {
	const xmlUrl = `${origin}/sitemap-fresh.xml`;
	const response = await fetch(xmlUrl, { signal: AbortSignal.timeout(25_000) });

	if (!response.ok) {
		throw new Error(`карта свежих паков не отдалась (${xmlUrl}): HTTP ${response.status}`);
	}

	const xml = await response.text();
	const found = [];

	for (const block of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
		const rawUrl = /<loc>([^<]+)<\/loc>/.exec(block[1])?.[1];

		if (!rawUrl) {
			continue;
		}

		const url = unescapeHtml(rawUrl);

		if (isContinuation(url) || isTranslatedSection(url)) {
			continue;
		}

		found.push({
			url,
			stamp: /<lastmod>([^<]+)<\/lastmod>/.exec(block[1])?.[1] ?? '',
		});
	}

	return found;
}

function sentBefore(db) {
	db.exec(`CREATE TABLE IF NOT EXISTS indexnow_sent (
		url TEXT PRIMARY KEY,
		stamp TEXT NOT NULL,
		sent_at INTEGER NOT NULL
	)`);

	const known = new Map();

	for (const row of db.prepare('SELECT url, stamp FROM indexnow_sent').iterate()) {
		known.set(row.url, row.stamp);
	}

	return known;
}

export async function pingIndexNowFresh() {
	console.log('\n───── IndexNow (свежие паки) ─────');

	const dbPath = path.join(root, 'data', 'sibase.db');

	if (!fs.existsSync(dbPath)) {
		console.log('Домашней базы нет — вспомнить, что уже отправляли, нечем. Пропускаем.');
		return;
	}

	const origin = await siteOrigin();

	if (!origin) {
		console.log('Адрес сайта не спросился — пинг отложен до следующего раза.');
		return;
	}

	const db = new DatabaseSync(dbPath);

	try {
		const known = sentBefore(db);
		const all = await readFreshSitemap(origin);
		const changed = all
			.filter(item => known.get(item.url) !== item.stamp)
			.sort((a, b) => b.stamp.localeCompare(a.stamp))
			.slice(0, INDEXNOW_LIMIT);

		if (changed.length === 0) {
			console.log(`Свежих адресов в sitemap-fresh.xml: ${all.length}, новых нет — сообщать нечего.`);
			return;
		}

		const response = await fetch(INDEXNOW_ENDPOINT, {
			method: 'POST',
			signal: AbortSignal.timeout(25_000),
			headers: { 'Content-Type': 'application/json; charset=utf-8' },
			body: JSON.stringify({
				host: new URL(origin).host,
				key: INDEXNOW_KEY,
				keyLocation: `${origin}/${INDEXNOW_KEY}.txt`,
				urlList: changed.map(item => item.url),
			}),
		});

		if (response.status !== 200 && response.status !== 202) {
			console.error(`IndexNow ответил ${response.status} — адреса не приняты, попробуем в следующий раз.`);
			return;
		}

		const remember = db.prepare(
			'INSERT OR REPLACE INTO indexnow_sent (url, stamp, sent_at) VALUES (?, ?, ?)',
		);
		const now = Date.now();

		db.exec('BEGIN');

		for (const item of changed) {
			remember.run(item.url, item.stamp, now);
		}

		db.exec('COMMIT');

		console.log(`Отправлено свежих адресов в IndexNow: ${changed.length} из ${all.length}.`);
	} catch (error) {
		console.error(`IndexNow (свежие паки) не отработал: ${error.message}`);
	} finally {
		db.close();
	}
}

if (import.meta.filename === path.resolve(process.argv[1] ?? '')) {
	await pingIndexNowFresh();
}
