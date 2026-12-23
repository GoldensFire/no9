// Хранилище эталона мемности (nsfw-moderation.md, шаг М1).
//
// Всё лежит в data/moderation/meme-bench — папка data/moderation/ целиком
// в .gitignore, с эталоном 18+ (data/moderation/bench) не пересекается:
//
//   packs.json      список паков эталона, их раунды и доли вопросов по темам
//   units.json      выборка картинок и кадров из этих паков (~250–300 шт.)
//   labels.json     разметка владельца руками (label --meme)
//   runs/*.json     визуальные прогоны моделей (decision-2, flash-lite)
//   text-runs/*.json текстовые прогоны тем из packages.rounds (decision-2)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export const memeBenchDir = path.join(root, 'data', 'moderation', 'meme-bench');
export const memeUnitsDir = path.join(memeBenchDir, 'units');
export const memeRunsDir = path.join(memeBenchDir, 'runs');
export const memeTextRunsDir = path.join(memeBenchDir, 'text-runs');

const packsFile = path.join(memeBenchDir, 'packs.json');
const unitsFile = path.join(memeBenchDir, 'units.json');
const labelsFile = path.join(memeBenchDir, 'labels.json');

function readJson(file, fallback) {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch {
		return fallback;
	}
}

export function writeJson(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, '\t'));
	fs.renameSync(`${file}.tmp`, file);
}

export const loadMemePacks = () => readJson(packsFile, []);
export const saveMemePacks = packs => writeJson(packsFile, packs);

export const loadMemeUnits = () => readJson(unitsFile, []);
export const saveMemeUnits = units => writeJson(unitsFile, units);

export const loadMemeLabels = () => readJson(labelsFile, {});
export const saveMemeLabels = labels => writeJson(labelsFile, labels);

export const memeUnitJpeg = unit => fs.readFileSync(path.join(memeUnitsDir, `${unit.id}.jpg`));

export const memeRunFile = name => path.join(memeRunsDir, `${name}.json`);
export const loadMemeRun = name => readJson(memeRunFile(name), null);
export const listMemeRuns = () => (fs.existsSync(memeRunsDir) ? fs.readdirSync(memeRunsDir) : [])
	.filter(name => name.endsWith('.json'))
	.map(name => name.slice(0, -5));

export const memeTextRunFile = name => path.join(memeTextRunsDir, `${name}.json`);
export const loadMemeTextRun = name => readJson(memeTextRunFile(name), null);
export const listMemeTextRuns = () => (fs.existsSync(memeTextRunsDir) ? fs.readdirSync(memeTextRunsDir) : [])
	.filter(name => name.endsWith('.json'))
	.map(name => name.slice(0, -5));
