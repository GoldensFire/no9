// Замер моделей на эталоне мемности (nsfw-moderation.md, шаг М1).
//
// Два слоя:
//   1) Визуальный: картинки и стоп-кадры из units.json через gemini-decision-2
//      (choice plain/meme с калиброванными вероятностями) и для сравнения через
//      gemini-3.5-flash-lite (JSON с meme: boolean и короткой причиной).
//   2) Текстовый: названия раундов, тем и примеры ответов из packs.json (то же,
//      что лежит в packages.rounds) через gemini-decision-2 — по одному вопросу
//      choice plain/meme на каждую тему пака (1 запрос = 1 пак).
//
// Все запросы идут через ключ модерации (config.geminiModKey), квоту ночной
// разметки не трогают. Повторный запуск дописывает только недостающее.

import fs from 'node:fs';
import {
	MEME_BATCH_SCHEMA, MEME_RUBRIC_VERSION, MEME_TEXT_CRITERIA, MEME_TEXT_RUBRIC,
	MEME_VISUAL_CRITERIA, MEME_VISUAL_RUBRIC, memeBatchParts,
} from '../meme-prompt.js';
import {
	callDecisions, decisionRequestsMade, imageInput, isDecisionModel,
} from '../bench/decisions.js';
import { askImages, requestsMade } from '../bench/gemini.js';
import {
	loadMemePacks, loadMemeRun, loadMemeTextRun, loadMemeUnits,
	memeRunFile, memeRunsDir, memeTextRunFile, memeTextRunsDir,
	memeUnitJpeg, writeJson,
} from './store.js';

const IMAGE_TOKENS = { low: 264, medium: 540, default: 1075 };
const madeBy = model => (isDecisionModel(model) ? decisionRequestsMade(model) : requestsMade(model));

function ordered(units) {
	return [...units].sort((a, b) => a.sha256.slice(8).localeCompare(b.sha256.slice(8)));
}

/** Визуальная пачка через Decisions API: возвращает choice и probabilities.meme. */
async function askMemeDecisionsBatch(model, images, { resolution, tokens }) {
	const input = [{
		type: 'text',
		text: `${MEME_VISUAL_RUBRIC}\n\nНиже ${images.length} пронумерованных картинок. Оцени каждую отдельно по рубрике выше.`,
	}];
	const questions = {};

	images.forEach((image, index) => {
		const n = index + 1;
		input.push({ type: 'text', text: `Картинка ${n}:` });
		input.push(imageInput(image.jpeg, resolution));
		questions[`img${n}`] = {
			type: 'choice',
			instructions: `Класс Картинки ${n} по рубрике мемности выше (plain или meme).`,
			criteria: MEME_VISUAL_CRITERIA,
		};
	});

	const result = await callDecisions(model, { input, questions }, tokens);

	if (!result.value) {
		return result;
	}

	const rows = images.map((_, index) => {
		const n = index + 1;
		const ans = result.value[`img${n}`];

		if (!ans?.choice) {
			return null;
		}

		return {
			n,
			meme: ans.choice === 'meme',
			pMeme: ans.probabilities?.meme ?? (ans.choice === 'meme' ? ans.confidence : 1 - ans.confidence),
			probs: ans.probabilities ?? null,
			confidence: ans.confidence >= 0.8 ? 'high' : ans.confidence >= 0.55 ? 'medium' : 'low',
			reason: '',
		};
	}).filter(Boolean);

	return { value: { images: rows }, usage: result.usage, ms: result.ms };
}

/** Одна визуальная пачка с бинарным делением при случайной блокировке фильтром. */
async function askVisualBatch(model, batch, resolution, run, budget, depth = 0) {
	if (madeBy(model) >= budget) {
		for (const unit of batch) {
			run.units[unit.id] = { skipped: 'кончился запас запросов' };
		}

		return false;
	}

	const images = batch.map(unit => ({ jpeg: memeUnitJpeg(unit) }));
	const tokens = batch.length * IMAGE_TOKENS[resolution] + 1500;
	const result = isDecisionModel(model)
		? await askMemeDecisionsBatch(model, images, { resolution, tokens })
		: await askImages(model, memeBatchParts(images), { schema: MEME_BATCH_SCHEMA, resolution, tokens });

	run.requests.push({
		n: batch.length,
		depth,
		ms: result.ms,
		prompt: result.usage?.promptTokenCount ?? null,
		total: result.usage?.totalTokenCount ?? null,
		blocked: result.blocked ?? null,
		error: result.error ?? null,
	});

	if (result.quota) {
		return false;
	}

	if (result.blocked) {
		if (batch.length === 1) {
			run.units[batch[0].id] = { blocked: result.blocked };
			return true;
		}

		const middle = Math.ceil(batch.length / 2);

		return await askVisualBatch(model, batch.slice(0, middle), resolution, run, budget, depth + 1)
			&& await askVisualBatch(model, batch.slice(middle), resolution, run, budget, depth + 1);
	}

	if (result.error) {
		for (const unit of batch) {
			run.units[unit.id] = { error: result.error };
		}

		return true;
	}

	const rows = new Map((result.value.images ?? []).map(row => [row.n, row]));

	batch.forEach((unit, index) => {
		const row = rows.get(index + 1);

		run.units[unit.id] = row
			? {
				meme: Boolean(row.meme),
				...(Number.isFinite(row.pMeme) ? { pMeme: Number(row.pMeme.toFixed(4)) } : null),
				...(row.probs ? { probs: row.probs } : null),
				confidence: row.confidence ?? 'medium',
				reason: row.reason ?? '',
				batch: batch.length,
			}
			: { missing: true };
	});

	return true;
}

async function measureVisualModel(model, units, sizes, resolutions, budget, log) {
	for (const resolution of resolutions) {
		for (const size of sizes) {
			const name = `${model}_${size}_${resolution}`;
			const saved = loadMemeRun(name);
			const run = saved?.rubric === MEME_RUBRIC_VERSION
				? saved
				: { model, size, resolution, rubric: MEME_RUBRIC_VERSION, startedAt: Date.now(), units: {}, requests: [] };

			const todo = units.filter(unit => {
				const known = run.units[unit.id];
				return !known || known.error || known.skipped || known.missing;
			});

			if (todo.length === 0) {
				log(`${name}: уже готов`);
				continue;
			}

			log(`${name}: ${todo.length} картинок, ${Math.ceil(todo.length / size)} пачек`);

			for (let i = 0; i < todo.length; i += size) {
				const alive = await askVisualBatch(model, todo.slice(i, i + size), resolution, run, budget);
				writeJson(memeRunFile(name), run);

				if (!alive) {
					log(`${name}: остановлен на ${i}/${todo.length}`);
					return;
				}
			}

			run.finishedAt = Date.now();
			writeJson(memeRunFile(name), run);
			const blocked = run.requests.filter(req => req.blocked).length;
			log(`${name}: готов, запросов ${run.requests.length}, блокировок ${blocked}`);
		}
	}
}

/**
 * Текстовый прогон всех тем каждого пака (packages.rounds) через gemini-decision-2.
 * Один запрос = один пак (по вопросу choice plain/meme на каждую тему).
 */
export async function measureMemeText({ model = 'gemini-decision-2', budget = 200, log = console.log } = {}) {
	const packs = loadMemePacks();

	if (packs.length === 0) {
		log('packs.json пуст: сначала collect --meme.');
		return;
	}

	fs.mkdirSync(memeTextRunsDir, { recursive: true });
	const name = `${model}_rounds`;
	const saved = loadMemeTextRun(name);
	const run = saved?.rubric === MEME_RUBRIC_VERSION
		? saved
		: { model, rubric: MEME_RUBRIC_VERSION, startedAt: Date.now(), packs: {}, requests: [] };

	const todo = packs.filter(pack => !run.packs[pack.id] || run.packs[pack.id].error);

	if (todo.length === 0) {
		log(`text ${name}: уже готов (${packs.length} паков)`);
		return;
	}

	log(`text ${name}: ${todo.length} паков`);

	for (const pack of todo) {
		if (madeBy(model) >= budget) {
			log(`text ${name}: кончился бюджет запросов`);
			break;
		}

		const flatThemes = [];
		const lines = [`Пак: «${pack.name}»`];

		for (const round of pack.rounds ?? []) {
			for (const theme of round.themes ?? []) {
				const idx = flatThemes.length + 1;
				flatThemes.push({
					idx,
					round: round.round,
					theme: theme.theme,
					roundName: round.name,
					themeName: theme.name,
					questions: theme.questions,
				});
				lines.push(`Тема ${idx} [${round.name}]: ${theme.name}${theme.sample ? ` — примеры: ${theme.sample}` : ''}`);
			}
		}

		if (flatThemes.length === 0) {
			run.packs[pack.id] = { themes: [] };
			continue;
		}

		const input = [{
			type: 'text',
			text: `${MEME_TEXT_RUBRIC}\n\n${lines.join('\n')}`,
		}];
		const questions = {};

		for (const item of flatThemes) {
			questions[`t${item.idx}`] = {
				type: 'choice',
				instructions: `Класс Темы ${item.idx} («${item.themeName}») по рубрике выше (plain или meme).`,
				criteria: MEME_TEXT_CRITERIA,
			};
		}

		const estTokens = Math.ceil(input[0].text.length / 2.2) + flatThemes.length * 40;
		const result = await callDecisions(model, { input, questions }, estTokens);

		run.requests.push({
			packId: pack.id,
			themes: flatThemes.length,
			ms: result.ms,
			prompt: result.usage?.promptTokenCount ?? null,
			total: result.usage?.totalTokenCount ?? null,
			blocked: result.blocked ?? null,
			error: result.error ?? null,
		});

		if (result.quota) {
			writeJson(memeTextRunFile(name), run);
			log(`text ${name}: квота исчерпана на паке #${pack.id}`);
			return;
		}

		if (result.error || result.blocked) {
			run.packs[pack.id] = { error: result.error ?? result.blocked };
			writeJson(memeTextRunFile(name), run);
			log(`  #${pack.id} ${pack.name}: ошибка (${result.error ?? result.blocked})`);
			continue;
		}

		const themes = flatThemes.map(item => {
			const ans = result.value[`t${item.idx}`];
			const pMeme = ans?.probabilities?.meme ?? (ans?.choice === 'meme' ? ans.confidence : 0);
			return {
				round: item.round,
				theme: item.theme,
				roundName: item.roundName,
				themeName: item.themeName,
				questions: item.questions,
				meme: ans?.choice === 'meme',
				pMeme: Number((pMeme ?? 0).toFixed(4)),
			};
		});

		run.packs[pack.id] = { themes };
		writeJson(memeTextRunFile(name), run);
		const hits = themes.filter(theme => theme.pMeme >= 0.5).length;
		log(`  text #${pack.id} ${pack.name}: ${hits}/${themes.length} мемных тем (${result.usage?.promptTokenCount ?? '?'} tok, ${result.ms} мс)`);
	}

	run.finishedAt = Date.now();
	writeJson(memeTextRunFile(name), run);
}

/**
 * Полный замер эталона мемности: визуальные модели + текстовый прогон тем.
 */
export async function measureMeme({
	models = ['gemini-decision-2', 'gemini-3.5-flash-lite'],
	sizes = null,
	resolutions = ['low'],
	budget = 250,
	text = true,
	log = console.log,
} = {}) {
	const units = ordered(loadMemeUnits());

	if (units.length === 0) {
		log('Набор мемности пуст: сначала node scripts/moderation-bench.js collect --meme');
		return;
	}

	fs.mkdirSync(memeRunsDir, { recursive: true });
	const stamp = line => log(`[${new Date().toTimeString().slice(0, 8)}] ${line}`);
	stamp(`Эталон мемности: ${units.length} ед. Модели: ${models.join(', ')}.`);

	// Разные модели идут параллельно: у decision-2 и flash-lite свои очереди и TPM
	await Promise.all(models.map(model => {
		const modelSizes = sizes ?? [isDecisionModel(model) ? 16 : 32];
		return measureVisualModel(model, units, modelSizes, resolutions, budget, stamp);
	}));

	if (text) {
		await measureMemeText({ model: 'gemini-decision-2', budget, log: stamp });
	}
}
