// Автоматический подбор официальных иконок 64×64 AVIF для новых тем
// «Пак целиком про одно» (шаг `subicons` / `--subject-icons`).
//
// Работает так:
//   1. Находит темы из базы (groupSubjects), у которых ещё нет файла
//      в data/subject-icons/<slug>.avif и которые ещё не проверены в
//      subject_icon_state.
//   2. Спрашивает сильнейшую доступную модель Gemini (см. bestGeminiModel
//      в src/gemini/subject-icon.js), является ли тема конкретной франшизой/
//      брендом с официальным логотипом и где искать квадратную эмблему.
//   3. Скачивает до 4 реальных кандидатов (Steam, App Store, Fandom Wiki,
//      Simple Icons, Wikimedia Commons, официальный сайт) и приводит их к
//      64×64 PNG (отсеивая широкие надписи и мусор).
//   4. Собирает превью-полосу (64×64 на тёмном и светлом фоне + 22×22 и 16×16)
//      и отдаёт той же лучшей модели Gemini на визуальную проверку.
//   5. Одобренную иконку кодирует в 64×64 прозрачный AVIF и сохраняет
//      в data/subject-icons/<slug>.avif (дальше её увозит полка и
//      scripts/deploy-logos.js).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { config } from '../config.js';
import { db } from '../db.js';
import { hasGemini } from '../gemini/api.js';
import { bestGeminiModel, judgeSubjectIcon, planSubjectIcon } from '../gemini/subject-icon.js';
import { groupSubjects } from '../subject.js';
import { force, limit, outOfTime } from './options.js';
import { say, track } from './progress.js';

const STEP = 'subicons';

/** Сколько новых тем максимум разбирать за один запуск (флагман — 20 RPD, по 2 запроса на тему). */
const DEFAULT_BATCH = 8;

/** Через сколько дней можно повторно поискать тему со статусом 'miss'. */
const MISS_RETRY_MS = 30 * 24 * 60 * 60 * 1000;

/** Максимальное соотношение сторон (широкие текстовые логотипы на 16×16 не читаются). */
const MAX_ASPECT = 1.85;

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const WIKI_UA = 'FirePacksIcons/1.0 (https://firepacks.net)';

const subjectSlug = key => String(key ?? '').trim().replace(/[^a-z0-9]+/g, '-');

const subjectsQuery = db.prepare(`
	SELECT p.franchise_top AS name, COUNT(*) AS count
	FROM packages p
	WHERE p.status = 'ok' AND p.franchise_top IS NOT NULL AND p.franchise_top_share >= ?
	GROUP BY p.franchise_top
`);

const readState = db.prepare('SELECT status, checked_at FROM subject_icon_state WHERE slug = ?');
const writeState = db.prepare(`
	INSERT INTO subject_icon_state (slug, subject_key, display_name, status, source, model, reason, checked_at)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	ON CONFLICT (slug) DO UPDATE SET
		subject_key = excluded.subject_key,
		display_name = excluded.display_name,
		status = excluded.status,
		source = excluded.source,
		model = excluded.model,
		reason = excluded.reason,
		checked_at = excluded.checked_at
`);

// ————— инструменты работы с картинками (ImageMagick + ffmpeg, без сторонних npm-пакетов) —————

let cachedIm;

/** Команда ImageMagick: magick (Windows / IM7) или convert (Linux / IM6). */
function imTool() {
	if (cachedIm !== undefined) {
		return cachedIm;
	}

	const candidates = process.platform === 'win32' ? ['magick'] : ['magick', 'convert'];

	for (const cmd of candidates) {
		try {
			execFileSync(cmd, ['-version'], { stdio: 'ignore', timeout: 8000 });
			cachedIm = cmd;
			return cachedIm;
		} catch {
			// пробуем следующий
		}
	}

	cachedIm = null;
	return null;
}

function runIm(args) {
	const cmd = imTool();

	if (!cmd) {
		throw new Error('ImageMagick не найден');
	}

	return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
}

function isAvif(file) {
	try {
		const fd = fs.openSync(file, 'r');
		const buf = Buffer.alloc(32);
		const n = fs.readSync(fd, buf, 0, 32, 0);
		fs.closeSync(fd);
		const head = buf.subarray(0, n).toString('latin1');
		return head.includes('ftypavif') || head.includes('ftypavis');
	} catch {
		return false;
	}
}

/** Прочитать размеры и наличие прозрачности через ImageMagick. */
function probeImage(file) {
	const cmd = imTool();
	const args = cmd === 'magick'
		? ['identify', '-format', '%w %h %A\n', file]
		: ['-format', '%w %h %A\n', file];
	const bin = cmd === 'magick' ? 'magick' : 'identify';
	const out = execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 }).trim();
	const lines = out.split(/\r?\n/).filter(Boolean);
	const [w, h, alpha] = (lines[0] ?? '').split(/\s+/);
	return {
		width: Number(w) || 0,
		height: Number(h) || 0,
		hasAlpha: /^true|blend|undefined$/i.test(alpha ?? '') && !/^false$/i.test(alpha ?? ''),
	};
}

/**
 * Привести скачанный файл (ico/svg/png/webp/jpg) к 64×64 прозрачному PNG.
 * Возвращает false, если картинка слишком мелкая или слишком широкая для 16×16.
 */
function normalizeCandidate(rawFile, outPng, tmpDir, { round = false } = {}) {
	let source = rawFile;

	if (rawFile.endsWith('.ico')) {
		const icoDir = path.join(tmpDir, `ico_${path.basename(rawFile, '.ico')}`);
		fs.mkdirSync(icoDir, { recursive: true });
		runIm([rawFile, path.join(icoDir, 'f-%d.png')]);
		const frames = fs.readdirSync(icoDir)
			.map(name => ({ file: path.join(icoDir, name), size: fs.statSync(path.join(icoDir, name)).size }))
			.sort((a, b) => b.size - a.size);

		if (frames.length === 0) {
			return false;
		}

		source = frames[0].file;
	}

	const trimmed = path.join(tmpDir, `trim_${path.basename(outPng)}`);
	const args = source.endsWith('.svg')
		? ['-density', '240', '-background', 'none', source, '-trim', '+repage', trimmed]
		: ['-background', 'none', source, '-alpha', 'set', '-fuzz', '3%', '-trim', '+repage', trimmed];

	try {
		runIm(args);
	} catch {
		// Если trim упал (сплошной цвет), пробуем без trim
		runIm(['-background', 'none', source, '-alpha', 'set', trimmed]);
	}

	const info = probeImage(trimmed);

	if (info.width < 24 || info.height < 24) {
		return false;
	}

	const ratio = Math.max(info.width / info.height, info.height / info.width);

	if (ratio > MAX_ASPECT) {
		return false;
	}

	const filterArgs = info.width <= 40 && info.height <= 40
		? ['-filter', 'Point']
		: ['-filter', 'Lanczos'];

	runIm([
		trimmed,
		'-alpha', 'set',
		...filterArgs,
		'-resize', '64x64',
		'-background', 'none',
		'-gravity', 'center',
		'-extent', '64x64',
		outPng,
	]);

	if (round) {
		const mask = path.join(tmpDir, 'round_mask.png');

		if (!fs.existsSync(mask)) {
			runIm([
				'-size', '64x64', 'xc:none',
				'-fill', 'white',
				'-draw', 'roundrectangle 0,0 63,63 14,14',
				mask,
			]);
		}

		const rounded = path.join(tmpDir, `rnd_${path.basename(outPng)}`);
		runIm([outPng, mask, '-alpha', 'set', '-compose', 'DstIn', '-composite', rounded]);
		fs.renameSync(rounded, outPng);
	}

	return fs.existsSync(outPng) && fs.statSync(outPng).size > 100;
}

/**
 * Собрать наглядную полосу для Gemini Vision: для каждого кандидата — строка
 * [#N] [64×64 тёмный] [64×64 светлый] [22×22 тёмный] [16×16 тёмный].
 */
function buildPreviewStrip(candidates, outStrip, tmpDir) {
	const rows = [];

	for (let i = 0; i < candidates.length; i++) {
		const png = candidates[i].png;
		const row = path.join(tmpDir, `row_${i}.png`);
		const p22 = path.join(tmpDir, `p22_${i}.png`);
		const p16 = path.join(tmpDir, `p16_${i}.png`);
		runIm([png, '-resize', '22x22', p22]);
		runIm([png, '-resize', '16x16', p16]);

		runIm([
			'-size', '260x76', 'xc:#20232b',
			'-fill', '#e5e7eb', '-pointsize', '18', '-gravity', 'West',
			'-annotate', '+8+0', `#${i + 1}`,
			// 64×64 на тёмном
			'-fill', '#16181d', '-draw', 'rectangle 42,6 105,69',
			png, '-gravity', 'NorthWest', '-geometry', '+42+6', '-composite',
			// 64×64 на светлом
			'-fill', '#f4f4f5', '-draw', 'rectangle 114,6 177,69',
			png, '-gravity', 'NorthWest', '-geometry', '+114+6', '-composite',
			// 22×22 на тёмном
			'-fill', '#16181d', '-draw', 'rectangle 188,10 215,37',
			p22, '-gravity', 'NorthWest', '-geometry', '+191+13', '-composite',
			// 16×16 на тёмном
			'-fill', '#16181d', '-draw', 'rectangle 188,44 215,67',
			p16, '-gravity', 'NorthWest', '-geometry', '+194+48', '-composite',
			row,
		]);
		rows.push(row);
	}

	runIm([...rows, '-append', outStrip]);
}

/** Закодировать 64×64 прозрачный PNG в настоящий AVIF (ImageMagick 7 или ffmpeg). */
function encodeAvif(pngPath, avifPath) {
	const tmp = `${avifPath}.tmp.avif`;
	fs.rmSync(tmp, { force: true });

	// 1. Сначала ImageMagick (на Windows IM7 пишет отличный AVIF с альфой)
	if (imTool() === 'magick') {
		try {
			execFileSync('magick', [pngPath, '-quality', '75', tmp], { stdio: 'ignore', timeout: 20000 });

			if (isAvif(tmp)) {
				fs.renameSync(tmp, avifPath);
				return true;
			}
		} catch {
			// переходим к ffmpeg
		}
	}

	// 2. Запасной ход (Ubuntu Actions с IM6): ffmpeg с libaom-av1
	fs.rmSync(tmp, { force: true });

	try {
		execFileSync('ffmpeg', [
			'-y', '-loglevel', 'error',
			'-i', pngPath,
			'-c:v', 'libaom-av1', '-still-picture', '1',
			'-crf', '24', '-b:v', '0',
			tmp,
		], { stdio: 'ignore', timeout: 30000 });

		if (isAvif(tmp)) {
			fs.renameSync(tmp, avifPath);
			return true;
		}
	} catch {
		// не вышло
	}

	fs.rmSync(tmp, { force: true });
	return false;
}

// ————— загрузка кандидатов из проверенных источников —————

async function fetchJson(url, headers = { 'User-Agent': BROWSER_UA }) {
	const response = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });

	if (!response.ok) {
		throw new Error(`${response.status}`);
	}

	return response.json();
}

async function downloadRaw(url, basePath, headers = { 'User-Agent': BROWSER_UA }) {
	const response = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });

	if (!response.ok) {
		throw new Error(`${response.status}`);
	}

	const ct = (response.headers.get('content-type') || '').toLowerCase();
	const buf = Buffer.from(await response.arrayBuffer());

	if (buf.length < 150 || buf.length > 8 * 1024 * 1024) {
		throw new Error('bad size');
	}

	let ext = '.png';

	if (ct.includes('svg') || url.toLowerCase().includes('.svg')) {
		ext = '.svg';
	} else if (ct.includes('icon') || url.toLowerCase().includes('.ico')) {
		ext = '.ico';
	} else if (ct.includes('webp')) {
		ext = '.webp';
	} else if (ct.includes('jpeg') || ct.includes('jpg')) {
		ext = '.jpg';
	}

	const file = `${basePath}${ext}`;
	fs.writeFileSync(file, buf);
	return file;
}

async function fetchSteamCandidate(query) {
	if (!query) {
		return null;
	}

	const data = await fetchJson(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(query)}&l=english&cc=US`);
	const appId = data?.items?.[0]?.id;

	if (!appId) {
		return null;
	}

	// Сначала пробуем клиентский .ico через steamcmd (обычно 64×64–256×256)
	try {
		const info = await fetchJson(`https://api.steamcmd.net/v1/info/${appId}`);
		const icon = info?.data?.[appId]?.common?.clienticon;

		if (icon) {
			return {
				url: `https://shared.fastly.steamstatic.com/community_assets/images/apps/${appId}/${icon}.ico`,
				source: `Steam (${data.items[0].name})`,
				round: false,
			};
		}
	} catch {
		// запасной ход — страница сообщества Steam
	}

	const page = await fetch(`https://steamcommunity.com/app/${appId}`, {
		headers: { 'User-Agent': BROWSER_UA },
		signal: AbortSignal.timeout(12000),
	});

	if (!page.ok) {
		return null;
	}

	const html = await page.text();
	const match = html.match(/apphub_AppIcon[^>]*>[\s\S]*?<img[^>]+src="([^"]+)"/i);
	return match ? { url: match[1], source: `Steam (${data.items[0].name})`, round: true } : null;
}

async function fetchAppStoreCandidate(query) {
	if (!query) {
		return null;
	}

	const data = await fetchJson(`https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=software&limit=1`);
	const item = data?.results?.[0];
	const url = item?.artworkUrl512 || item?.artworkUrl100;

	if (!url) {
		return null;
	}

	return { url, source: `App Store (${item.trackName})`, round: true };
}

async function fetchFandomCandidate(wiki) {
	const sub = String(wiki ?? '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '');

	if (!sub) {
		return null;
	}

	const data = await fetchJson(
		`https://${sub}.fandom.com/api.php?action=query&titles=File:Site-favicon.ico|File:Site-logo.png&prop=imageinfo&iiprop=url|size&format=json`,
	);
	const pages = Object.values(data?.query?.pages ?? {}).filter(page => page.imageinfo?.[0]?.url);
	// Сначала берём квадратный Site-favicon.ico, если он есть, иначе Site-logo.png
	pages.sort((a, b) => (a.title.includes('favicon') ? -1 : 1) - (b.title.includes('favicon') ? -1 : 1));
	const chosen = pages[0];

	if (!chosen) {
		return null;
	}

	return {
		url: chosen.imageinfo[0].url,
		source: `Fandom (${sub})`,
		headers: {
			'User-Agent': BROWSER_UA,
			Referer: `https://${sub}.fandom.com/`,
			Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
		},
		round: false,
	};
}

async function fetchSimpleIconCandidate(slug) {
	const clean = String(slug ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');

	if (!clean) {
		return null;
	}

	const url = `https://cdn.simpleicons.org/${clean}`;
	const head = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
	return head.ok ? { url, source: `Simple Icons (${clean})`, round: false } : null;
}

async function fetchCommonsCandidate(query) {
	if (!query) {
		return null;
	}

	const data = await fetchJson(
		`https://commons.wikimedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srnamespace=6&srlimit=5&format=json`,
		{ 'User-Agent': WIKI_UA },
	);
	const titles = (data?.query?.search ?? [])
		.map(item => item.title)
		.filter(title => /\.(svg|png)$/i.test(title));

	if (titles.length === 0) {
		return null;
	}

	const info = await fetchJson(
		`https://commons.wikimedia.org/w/api.php?action=query&titles=${encodeURIComponent(titles.slice(0, 3).join('|'))}&prop=imageinfo&iiprop=url|size&format=json`,
		{ 'User-Agent': WIKI_UA },
	);
	const pages = Object.values(info?.query?.pages ?? []).filter(page => {
		const meta = page.imageinfo?.[0];

		if (!meta?.url || meta.width < 48 || meta.height < 48) {
			return false;
		}

		const ratio = Math.max(meta.width / meta.height, meta.height / meta.width);
		return ratio <= MAX_ASPECT;
	});

	if (pages.length === 0) {
		return null;
	}

	return {
		url: pages[0].imageinfo[0].url,
		source: `Commons (${pages[0].title})`,
		headers: { 'User-Agent': WIKI_UA },
		round: false,
	};
}

async function fetchSiteIconCandidate(domain) {
	const host = String(domain ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');

	if (!host || !host.includes('.')) {
		return null;
	}

	const response = await fetch(`https://${host}/`, {
		headers: { 'User-Agent': BROWSER_UA },
		signal: AbortSignal.timeout(10000),
	});

	if (!response.ok) {
		return null;
	}

	const html = await response.text();
	const icons = [...html.matchAll(/<link[^>]+rel=["'][^"']*icon[^"']*["'][^>]+href=["']([^"']+)["']/gi)]
		.map(match => new URL(match[1], response.url).href);
	const best = icons.find(href => /apple-touch-icon|192|180|512|256/i.test(href)) ?? icons[0];
	return best ? { url: best, source: `Site (${host})`, round: true } : null;
}

/** Собрать до 4 готовых 64×64 PNG-кандидатов для темы по плану Gemini. */
async function gatherCandidates(plan, tmpDir) {
	const tasks = [
		fetchSteamCandidate(plan.steamQuery),
		fetchAppStoreCandidate(plan.appStoreQuery),
		fetchFandomCandidate(plan.fandomWiki),
		fetchSimpleIconCandidate(plan.simpleIconSlug),
		fetchCommonsCandidate(plan.commonsQuery),
		fetchSiteIconCandidate(plan.officialSite),
	];
	const settled = await Promise.allSettled(tasks);
	const found = settled
		.filter(item => item.status === 'fulfilled' && item.value)
		.map(item => item.value);

	const ready = [];

	for (let i = 0; i < found.length && ready.length < 4; i++) {
		const item = found[i];

		try {
			const raw = await downloadRaw(item.url, path.join(tmpDir, `cand_${i}`), item.headers);
			const png = path.join(tmpDir, `norm_${i}.png`);

			if (normalizeCandidate(raw, png, tmpDir, { round: item.round })) {
				ready.push({ ...item, png });
			}
		} catch {
			// источник не ответил или картинка не подошла — идём дальше
		}
	}

	return ready;
}

/** Какие темы ещё без иконки и ждут разбора. */
function pendingSubjects() {
	const groups = groupSubjects(subjectsQuery.all(config.subjectPackShare));
	const webIconsDir = path.join(config.webPath, 'subject-icons');
	const now = Date.now();
	const out = [];

	for (const group of groups) {
		const slug = subjectSlug(group.key);

		if (!slug) {
			continue;
		}

		const dataFile = path.join(config.subjectIconsPath, `${slug}.avif`);
		const webFile = path.join(webIconsDir, `${slug}.avif`);

		if (!force && (fs.existsSync(dataFile) || fs.existsSync(webFile))) {
			continue;
		}

		if (!force) {
			const state = readState.get(slug);

			if (state) {
				if (state.status === 'ok' || state.status === 'skip') {
					continue;
				}

				if (state.status === 'miss' && now - state.checked_at < MISS_RETRY_MS) {
					continue;
				}
			}
		}

		out.push({ slug, key: group.key, name: group.name, count: group.count });
	}

	return out;
}

/**
 * Шаг индексатора: подобрать иконки новым темам лучшей доступной моделью Gemini.
 */
export async function fetchSubjectIcons() {
	if (!hasGemini()) {
		say(STEP, 'пропускаю: нет ключа Gemini.');
		return;
	}

	if (!imTool()) {
		say(STEP, 'пропускаю: ImageMagick не найден.');
		return;
	}

	const queue = pendingSubjects();

	if (queue.length === 0) {
		say(STEP, 'новых тем без иконок нет.');
		return;
	}

	const batchLimit = limit > 0 ? limit : DEFAULT_BATCH;
	const work = queue.slice(0, batchLimit);
	const firstModel = bestGeminiModel();

	if (!firstModel) {
		say(STEP, 'пропускаю: у всех моделей Gemini на сегодня кончилась квота.');
		return;
	}

	fs.mkdirSync(config.subjectIconsPath, { recursive: true });
	const counter = track(STEP);
	counter?.expand(work.length);
	say(STEP, `тем без иконок: ${queue.length}, беру в этот проход: ${work.length} (лучшая модель: ${firstModel}).`);

	let saved = 0;
	let skipped = 0;
	let missed = 0;

	for (const item of work) {
		if (outOfTime()) {
			say(STEP, 'отпущенное время вышло — останавливаюсь.');
			break;
		}

		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-subicon-'));

		try {
			const planned = await planSubjectIcon(item.name, item.slug);
			const plan = planned.value ?? {};

			if (!plan.hasLogo || plan.kind === 'generic') {
				writeState.run(item.slug, item.key, item.name, 'skip', null, planned.model, plan.reason ?? 'общая тема', Date.now());
				skipped++;
				say(STEP, `пропуск «${item.name}» (${planned.model}): ${plan.reason ?? 'общая тема'}`);
				counter?.tick();
				continue;
			}

			const candidates = await gatherCandidates(plan, tmpDir);

			if (candidates.length === 0) {
				writeState.run(item.slug, item.key, item.name, 'miss', null, planned.model, 'кандидаты не нашлись', Date.now());
				missed++;
				say(STEP, `нет кандидатов для «${item.name}»`);
				counter?.tick();
				continue;
			}

			const stripPath = path.join(tmpDir, 'strip.png');
			buildPreviewStrip(candidates, stripPath, tmpDir);
			const judged = await judgeSubjectIcon(item.name, candidates, fs.readFileSync(stripPath));
			const verdict = judged.value ?? {};
			const chosen = verdict.ok ? candidates[(verdict.bestIndex ?? 0) - 1] : null;

			if (!chosen) {
				writeState.run(item.slug, item.key, item.name, 'miss', null, judged.model, verdict.reason ?? 'отклонено проверкой', Date.now());
				missed++;
				say(STEP, `отклонено «${item.name}» (${judged.model}): ${verdict.reason ?? 'не читается на 16×16'}`);
				counter?.tick();
				continue;
			}

			const target = path.join(config.subjectIconsPath, `${item.slug}.avif`);

			if (!encodeAvif(chosen.png, target)) {
				writeState.run(item.slug, item.key, item.name, 'error', chosen.source, judged.model, 'не удалось закодировать AVIF', Date.now());
				say(STEP, `ошибка кодирования AVIF для «${item.name}»`);
				counter?.tick();
				continue;
			}

			writeState.run(item.slug, item.key, item.name, 'ok', chosen.source, judged.model, verdict.reason ?? '', Date.now());
			saved++;
			say(STEP, `добавлена иконка «${item.name}» ← ${chosen.source} (${judged.model}): ${verdict.reason ?? 'ok'}`);
			counter?.tick();
		} catch (error) {
			if (error.noModels) {
				say(STEP, 'квота всех моделей Gemini исчерпана — остальное доделает следующая ночь.');
				break;
			}

			writeState.run(item.slug, item.key, item.name, 'error', null, null, String(error.message ?? '').slice(0, 200), Date.now());
			say(STEP, `ошибка на «${item.name}»: ${error.message}`);
			counter?.tick();
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	}

	say(STEP, `готово: добавлено ${saved}, пропущено общих ${skipped}, не подошло ${missed}.`);
}
