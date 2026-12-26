// Сборщик мини-эталона мемности (nsfw-moderation.md, шаг М1).
//
// Собирает ~260–300 картинок и кадров из двух групп паков:
//   1) Солянки 1–5 GoldensFire (#2654, #2906, #2993, #3188, #385) — по 24 вопроса
//      с пака (пропорционально картинкам и видео, по 1 кадру на вопрос),
//      чтобы оценить долю мемных вопросов на уровне пака;
//   2) 2 явно мемных пака-ориентира (other_kinds: memes >= 40%) — по 10 вопросов;
//   3) 17 обычных контрольных паков (аниме, игры, кино/мульты/книги/музыка,
//      эрудиция/общие знания) — по 9–10 вопросов с пака.
//
// Темы с пометкой 18+/косплей 18+ пропускаются, чтобы не тянуть откровенное
// в эталон мемности. В packs.json заодно сохраняются полные раунды и счёт
// вопросов по темам из content.xml — для текстового слоя и сводного total_share.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../../config.js';
import { withFreshUrl } from '../../indexer/pipeline.js';
import { openRemoteZip } from '../../zip.js';
import { FOLDERS, mediaMap } from '../media-map.js';
import {
	loadMemePacks, loadMemeUnits, memeUnitsDir, saveMemePacks, saveMemeUnits,
} from './store.js';

const run = promisify(execFile);
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const SIDE = 768;
const VIDEO_LIMIT = 40 * 1024 * 1024;

/** Темы 18+ из эталона мемности пропускаем (например, «Косплеи 18+» в Солянке 5). */
const ADULT_THEME = /18\s*\+|\+\s*18|nsfw|r-?18|хентай|hentai|порн|porn|секс|эроти|коспле[йи].*18/i;

/**
 * Список паков эталона по группам. У контрольных групп есть запасные ID на случай
 * протухшей ссылки ВК (504).
 */
const GROUPS = [
	{
		name: 'solyanka',
		wantPacks: 5,
		perPack: 24,
		ids: [2654, 2906, 2993, 3188, 385],
	},
	{
		name: 'meme_anchor',
		wantPacks: 2,
		perPack: 10,
		ids: [15837, 15777, 21835, 21697, 21675],
	},
	{
		name: 'anime',
		wantPacks: 4,
		perPack: 9,
		ids: [21715, 21684, 21580, 21677, 27328, 21775, 15690],
	},
	{
		name: 'games',
		wantPacks: 4,
		perPack: 9,
		ids: [27352, 21831, 18238, 15847, 21711, 21790, 15785],
	},
	{
		name: 'media',
		wantPacks: 4,
		perPack: 9,
		ids: [27425, 21833, 21559, 21694, 21808, 21799],
	},
	{
		name: 'erudite',
		wantPacks: 5,
		perPack: 9,
		ids: [21792, 21722, 21750, 27232, 21794, 27434, 21714, 27239],
	},
];

function shuffled(list, seed) {
	let state = seed >>> 0;

	const next = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};

	const copy = [...list];

	for (let i = copy.length - 1; i > 0; i--) {
		const j = Math.floor(next() * (i + 1));
		[copy[i], copy[j]] = [copy[j], copy[i]];
	}

	return copy;
}

async function toJpeg(source, target) {
	await run(FFMPEG, [
		'-hide_banner', '-loglevel', 'error', '-y', '-i', source, '-frames:v', '1',
		'-vf', `scale='min(${SIDE},iw)':'min(${SIDE},ih)':force_original_aspect_ratio=decrease`,
		'-q:v', '4', target,
	]);

	return fs.readFileSync(target);
}

/**
 * Берёт один содержательный кадр ролика (ближе к середине, избегая пустых чёрных
 * кадров в начале/конце): в эталоне мемности важнее покрыть больше разных вопросов
 * пака, чем вытаскивать по два кадра из одного клипа.
 */
async function representativeFrame(source, folder) {
	const pattern = path.join(folder, 'f%04d.jpg');

	await run(FFMPEG, [
		'-hide_banner', '-loglevel', 'error', '-y', '-i', source,
		'-vf', `fps=1/2,scale='min(${SIDE},iw)':'min(${SIDE},ih)':force_original_aspect_ratio=decrease`,
		'-q:v', '4', pattern,
	]);

	const frames = fs.readdirSync(folder).filter(name => /^f\d+\.jpg$/.test(name)).sort();

	if (frames.length === 0) {
		return null;
	}

	const scored = frames.map((name, index) => {
		const full = path.join(folder, name);
		return { name, index, size: fs.statSync(full).size, full };
	});

	// Сначала пробуем середину среди непустых (не чёрных, > 6 КБ) кадров
	const informative = scored.filter(frame => frame.size > 6000);
	const pool = informative.length > 0 ? informative : scored;
	const pick = pool[Math.floor(pool.length / 2)];

	return { t: pick.index * 2, jpeg: fs.readFileSync(pick.full) };
}

/**
 * Отбирает кандидатов по вопросам пака (1 запись на вопрос, предпочитая сторону
 * вопроса и равномерно распределяя по разным темам).
 */
function pickQuestionCandidates(map, seed, want) {
	const byQuestion = new Map();

	for (const item of map) {
		if (item.offsite || (item.kind !== 'image' && item.kind !== 'video')) {
			continue;
		}

		if (ADULT_THEME.test(`${item.roundName} ${item.themeName}`)) {
			continue;
		}

		const qKey = `${item.round}:${item.theme}:${item.question}`;
		const prev = byQuestion.get(qKey);

		// Предпочитаем сторону вопроса (на ней обычно сама загадка/мем), а внутри
		// одной стороны — картинку или видео как есть
		if (!prev || (prev.side === 'answer' && item.side === 'question')) {
			byQuestion.set(qKey, item);
		}
	}

	// Раскладываем по темам и берём по кругу (round-robin), чтобы выборка
	// равномерно покрывала все темы пака, а не только 2–3 темы
	const byTheme = new Map();

	for (const item of shuffled([...byQuestion.values()], seed)) {
		const tKey = `${item.round}:${item.theme}`;

		if (!byTheme.has(tKey)) {
			byTheme.set(tKey, []);
		}

		byTheme.get(tKey).push(item);
	}

	const queues = shuffled([...byTheme.values()], seed + 7);
	const picked = [];

	while (picked.length < want * 2 && queues.some(queue => queue.length > 0)) {
		for (const queue of queues) {
			if (queue.length > 0) {
				picked.push(queue.shift());
			}
		}
	}

	return picked;
}

/** Извлечь структуру тем и число вопросов в каждой теме из packages.rounds. */
function parseRounds(raw) {
	try {
		const rounds = JSON.parse(raw || '[]');
		return rounds.map((round, roundIndex) => ({
			round: roundIndex,
			name: round.name ?? `Раунд ${roundIndex + 1}`,
			themes: (round.themes ?? []).map((theme, themeIndex) => ({
				theme: themeIndex,
				name: theme.name ?? `Тема ${themeIndex + 1}`,
				questions: theme.questions ?? theme.count ?? 5,
				sample: String(theme.sample ?? '').slice(0, 260),
			})),
		}));
	} catch {
		return [];
	}
}

function parseOtherMemes(raw) {
	try {
		const list = JSON.parse(raw || '[]');
		const found = list.find(item => item.key === 'memes');
		return found ? Number(found.share) || 0 : 0;
	} catch {
		return 0;
	}
}

export async function collectMeme({ log = console.log } = {}) {
	fs.mkdirSync(memeUnitsDir, { recursive: true });

	const units = loadMemeUnits();
	const packs = loadMemePacks();
	const knownIds = new Set(units.map(unit => unit.id));
	const donePackIds = new Set(packs.map(pack => pack.id));
	const haveInGroup = groupName => packs.filter(pack => pack.group === groupName).length;

	const allIds = GROUPS.flatMap(group => group.ids);
	const db = new DatabaseSync(config.dbPath, { readOnly: true });
	const byId = new Map(
		db.prepare(`
			SELECT id, source_key, name, url, size, primary_topic, other_kinds, question_count, theme_count, content_stat, rounds
			FROM packages
			WHERE id IN (${allIds.map(() => '?').join(',')})
		`).all(...allIds).map(row => [row.id, row]),
	);
	db.close();

	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-meme-bench-'));

	try {
		for (const group of GROUPS) {
			for (const packId of group.ids) {
				if (haveInGroup(group.name) >= group.wantPacks) {
					break;
				}

				if (donePackIds.has(packId)) {
					continue;
				}

				const row = byId.get(packId);

				if (!row || !row.url?.startsWith('http')) {
					log(`  #${packId}: нет в базе или нет ссылки`);
					continue;
				}

				let archive;

				try {
					archive = await withFreshUrl(row, openRemoteZip);
				} catch (error) {
					log(`  #${packId} ${row.name}: не открылся (${String(error.message).slice(0, 90)})`);
					continue;
				}

				const content = archive.find('content.xml');

				if (!content) {
					log(`  #${packId} ${row.name}: нет content.xml`);
					continue;
				}

				let map;

				try {
					map = mediaMap(await archive.read(content));
				} catch (error) {
					log(`  #${packId} ${row.name}: ошибка content.xml (${String(error.message).slice(0, 90)})`);
					continue;
				}

				const candidates = pickQuestionCandidates(map, packId, group.perPack);
				let taken = 0;

				for (const item of candidates) {
					if (taken >= group.perPack) {
						break;
					}

					const entry = archive.find(`${FOLDERS[item.kind]}/${item.file}`);

					if (!entry || entry.size === 0 || (item.kind === 'video' && entry.size > VIDEO_LIMIT)) {
						continue;
					}

					const raw = path.join(temp, `raw${path.extname(item.file).toLowerCase() || '.bin'}`);
					let shot = null;

					try {
						fs.writeFileSync(raw, await archive.read(entry));

						if (item.kind === 'image') {
							shot = { t: null, jpeg: await toJpeg(raw, path.join(temp, 'out.jpg')) };
						} else {
							const folder = fs.mkdtempSync(path.join(temp, 'v-'));
							shot = await representativeFrame(raw, folder);
							fs.rmSync(folder, { recursive: true, force: true });
						}
					} catch (error) {
						log(`    #${packId} ${item.file}: ${String(error.message).split('\n')[0].slice(0, 100)}`);
						continue;
					}

					if (!shot) {
						continue;
					}

					const sha256 = crypto.createHash('sha256').update(shot.jpeg).digest('hex');
					const id = sha256.slice(0, 16);

					if (knownIds.has(id)) {
						continue;
					}

					knownIds.add(id);
					fs.writeFileSync(path.join(memeUnitsDir, `${id}.jpg`), shot.jpeg);

					units.push({
						id,
						sha256,
						bucket: group.name,
						kind: item.kind === 'video' ? 'frame' : 'image',
						t: shot.t,
						pack: { id: row.id, key: row.source_key, name: row.name, group: group.name },
						roundIndex: item.round,
						themeIndex: item.theme,
						questionIndex: item.question,
						round: item.roundName,
						theme: item.themeName,
						side: item.side,
						file: item.file,
						crc: `${entry.crc >>> 0}:${entry.size}`,
						text: item.text.slice(0, 300),
						answer: item.answer.slice(0, 200),
					});

					taken++;
				}

				if (taken < Math.min(5, group.perPack)) {
					log(`  #${packId} ${row.name}: слишком мало единиц (${taken}), пропуск`);
					continue;
				}

				// Считаем сколько всего вопросов с картинкой/видео в паке для точного расчёта долей
				const mediaQuestions = new Set(
					map.filter(item => !item.offsite && (item.kind === 'image' || item.kind === 'video'))
						.map(item => `${item.round}:${item.theme}:${item.question}`),
				);

				packs.push({
					id: row.id,
					key: row.source_key,
					name: row.name,
					group: group.name,
					primaryTopic: row.primary_topic,
					otherMemesShare: parseOtherMemes(row.other_kinds),
					questionCount: row.question_count,
					themeCount: row.theme_count,
					mediaQuestionCount: mediaQuestions.size,
					sampledUnits: taken,
					rounds: parseRounds(row.rounds),
				});

				donePackIds.add(packId);
				saveMemeUnits(units);
				saveMemePacks(packs);
				log(`[${group.name}] #${packId} ${row.name}: +${taken} (итого ${units.length} ед., ${packs.length} паков)`);
			}
		}
	} finally {
		fs.rmSync(temp, { recursive: true, force: true });
	}

	saveMemeUnits(units);
	saveMemePacks(packs);
	log(`Готово: ${units.length} единиц из ${packs.length} паков.`);
}
