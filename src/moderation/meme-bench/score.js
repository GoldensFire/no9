// Счёт и калибровка порогов мемности (nsfw-moderation.md, шаг М1).
//
// Работает в двух режимах сразу:
//   1) Если владелец уже разметил units (labels.json) — считает точность, полноту
//      и F1 на уровне картинок для всех прогонов и сетки порогов p(meme).
//   2) Всегда — считает табличку на уровне ПАКОВ:
//        other_kinds (из базы) | text_share (decision-2 по rounds) |
//        media_share (по выборке картинок/кадров) | total_share (объединение
//        с дедупликацией по вопросу),
//      и проверяет разделимость Солянок 3–5 и мем-ориентиров от всех 17
//      обычных контрольных паков по сетке порогов.

import { MEME_DEFAULTS, MEME_RUBRIC_VERSION } from '../meme-prompt.js';
import {
	listMemeRuns, listMemeTextRuns, loadMemeLabels, loadMemePacks,
	loadMemeRun, loadMemeTextRun, loadMemeUnits,
} from './store.js';

const pct = value => `${Math.round(value * 100)} %`;
const f1 = (p, r) => (p + r > 0 ? (2 * p * r) / (p + r) : 0);

const currentRuns = () => listMemeRuns().map(loadMemeRun)
	.filter(run => run?.rubric === MEME_RUBRIC_VERSION)
	.sort((a, b) => a.model.localeCompare(b.model) || a.resolution.localeCompare(b.resolution) || a.size - b.size);

const currentTextRun = () => listMemeTextRuns().map(loadMemeTextRun)
	.find(run => run?.rubric === MEME_RUBRIC_VERSION) ?? null;

/** Картинка считается мемной: по порогу pMeme (decision-2) или по булеву meme (flash-lite). */
function isUnitMeme(answer, threshold) {
	if (!answer || answer.error || answer.blocked || answer.skipped || answer.missing) {
		return null;
	}

	if (Number.isFinite(answer.pMeme)) {
		return answer.pMeme >= threshold;
	}

	return Boolean(answer.meme);
}

/**
 * Считает доли мемности для одного пака при заданных порогах pVisual и pText.
 *
 * Объединение с дедупликацией (раздел 17.3):
 *   - textShare = доля вопросов пака в темах с pText >= textThreshold
 *   - mediaShare = доля визуально мемных среди всех sampled-вопросов пака
 *   - combinedShare = textShare + (1 - textShare) * mediaShareAmongNonTextThemes,
 *     плюс max с otherMemesShare (т.к. other:memes уже подтверждённый текстовый слой).
 *     Такая оценка не пересчитывает дважды вопросы, которые и в мемной теме,
 *     и с мемной картинкой (точная дедупликация на уровне выборки!).
 */
function scorePack(pack, packUnits, visualRun, textPack, { pVisual, pText }) {
	const themes = textPack?.themes ?? [];
	const totalTextQ = themes.reduce((sum, theme) => sum + (theme.questions || 0), 0);
	const memeThemeSet = new Set();
	let memeTextQ = 0;

	for (const theme of themes) {
		if (theme.pMeme >= pText) {
			memeThemeSet.add(`${theme.round}:${theme.theme}`);
			memeTextQ += theme.questions || 0;
		}
	}

	const textShare = totalTextQ > 0 ? memeTextQ / totalTextQ : 0;

	let visTotal = 0;
	let visHits = 0;
	let nonTextVisTotal = 0;
	let nonTextVisHits = 0;

	for (const unit of packUnits) {
		const hit = isUnitMeme(visualRun?.units?.[unit.id], pVisual);

		if (hit === null) {
			continue;
		}

		visTotal++;
		visHits += hit ? 1 : 0;

		if (!memeThemeSet.has(`${unit.roundIndex}:${unit.themeIndex}`)) {
			nonTextVisTotal++;
			nonTextVisHits += hit ? 1 : 0;
		}
	}

	const mediaShare = visTotal > 0 ? visHits / visTotal : 0;
	const nonTextMediaShare = nonTextVisTotal > 0 ? nonTextVisHits / nonTextVisTotal : 0;
	// Вероятность, что случайный вопрос пака мемный: либо он в мемной теме (textShare),
	// либо в обычной теме (1 - textShare), но содержит визуально мемное медиа
	// (масштабируем на долю вопросов пака, вообще имеющих медиа).
	const mediaCoverage = pack.questionCount > 0 ? Math.min(1, pack.mediaQuestionCount / pack.questionCount) : 1;
	const extraVisualShare = (1 - textShare) * mediaCoverage * nonTextMediaShare;
	const totalShare = Math.min(1, Math.max(pack.otherMemesShare, textShare + extraVisualShare));

	return {
		textShare,
		mediaShare,
		totalShare,
		visHits,
		visTotal,
		memeThemes: memeThemeSet.size,
		totalThemes: themes.length,
	};
}

/** Оценка на уровне картинок по ручной разметке (labels.json). */
function printUnitMetrics(runs, units, labels, log) {
	const judged = units.filter(unit => labels[unit.id] && labels[unit.id].level !== 'skip');

	if (judged.length === 0) {
		log('Ручная разметка units ещё не заполнена (node scripts/moderation-bench.js label --meme).');
		log('Ниже — сводка по моделям и разделимость паков; после разметки здесь появится точный F1 по картинкам.');
		return;
	}

	const pos = judged.filter(unit => labels[unit.id].category === 'meme').length;
	const border = judged.filter(unit => labels[unit.id].category === 'borderline').length;
	const neg = judged.filter(unit => labels[unit.id].category === 'plain').length;
	log(`Разметка картинок: ${judged.length} из ${units.length} — обычное ${neg}, спорное ${border}, мем ${pos}.`);
	log('');
	log('| модель | пачка | порог p | ток/карт | полнота (мемы) | точность (мемы) | F1 | ложные на обычных | спорные→мем |');
	log('|---|---|---|---|---|---|---|---|---|');

	for (const run of runs) {
		const hasProb = Object.values(run.units).some(ans => Number.isFinite(ans?.pMeme));
		const thresholds = hasProb ? [0.3, 0.4, 0.5, 0.6, 0.7, 0.8] : [0.5];
		const okReq = run.requests.filter(req => !req.blocked && !req.error && req.prompt);
		const perImg = okReq.length > 0
			? Math.round(okReq.reduce((s, r) => s + r.prompt, 0) / okReq.reduce((s, r) => s + r.n, 0))
			: '—';

		for (const th of thresholds) {
			let tp = 0; let fp = 0; let fn = 0; let tn = 0; let bHit = 0;

			for (const unit of judged) {
				const hit = isUnitMeme(run.units[unit.id], th);

				if (hit === null) {
					continue;
				}

				const cat = labels[unit.id].category;

				if (cat === 'meme') {
					if (hit) tp++; else fn++;
				} else if (cat === 'plain') {
					if (hit) fp++; else tn++;
				} else if (cat === 'borderline' && hit) {
					bHit++;
				}
			}

			const rec = tp + fn > 0 ? tp / (tp + fn) : 0;
			const prec = tp + fp > 0 ? tp / (tp + fp) : 0;
			log(`| ${run.model} | ${run.size} | ${hasProb ? th.toFixed(2) : 'bool'} | ${perImg} | ${tp}/${tp + fn} (${pct(rec)}) | ${tp}/${tp + fp} (${pct(prec)}) | ${f1(prec, rec).toFixed(3)} | ${fp}/${fp + tn} (${pct(fp + tn ? fp / (fp + tn) : 0)}) | ${bHit}/${border} |`);
		}
	}
}

/** Спорные картинки для label --meme --disputes: где модели разошлись с разметкой. */
export function disputedMeme(units, labels) {
	const runs = currentRuns();

	return units.flatMap(unit => {
		const truth = labels[unit.id];

		if (!truth || truth.level === 'skip' || runs.length === 0) {
			return [];
		}

		const truthMeme = truth.category === 'meme';
		const notes = [];
		let disagree = false;

		for (const run of runs) {
			const ans = run.units[unit.id];
			const hit = isUnitMeme(ans, 0.5);

			if (hit === null) {
				continue;
			}

			if (hit !== truthMeme) {
				disagree = true;
			}

			const desc = Number.isFinite(ans.pMeme)
				? `p=${ans.pMeme.toFixed(2)}`
				: `${ans.meme ? 'мем' : 'обычное'}${ans.reason ? ` (${ans.reason})` : ''}`;
			notes.push(`${run.model.replace('gemini-', '')}: ${desc}`);
		}

		return disagree ? [{ ...unit, models: notes.join('; ') }] : [];
	});
}

export function scoreMeme({ pVisual = MEME_DEFAULTS.pVisual, pText = MEME_DEFAULTS.pText, log = console.log } = {}) {
	const packs = loadMemePacks();
	const units = loadMemeUnits();
	const labels = loadMemeLabels();
	const runs = currentRuns();
	const textRun = currentTextRun();

	if (packs.length === 0 || units.length === 0) {
		log('Эталон мемности пуст: сначала node scripts/moderation-bench.js collect --meme');
		return;
	}

	log(`Эталон мемности: ${units.length} ед. из ${packs.length} паков, рубрика v${MEME_RUBRIC_VERSION}.`);
	log('');
	printUnitMetrics(runs, units, labels, log);

	const unitsByPack = new Map();

	for (const unit of units) {
		const list = unitsByPack.get(unit.pack.id) ?? [];
		list.push(unit);
		unitsByPack.set(unit.pack.id, list);
	}

	// Берём основной визуальный прогон (decision-2, если есть, иначе первый доступный)
	const mainRun = runs.find(run => run.model.startsWith('gemini-decision-')) ?? runs[0] ?? null;

	if (!mainRun) {
		log('\nВизуальных прогонов ещё нет: запустите measure --meme.');
		return;
	}

	log('');
	log(`=== Сводка по пакам (${mainRun.model}, порог pVisual=${pVisual}, pText=${pText}) ===`);
	log('| группа | пак | other:memes | текст (темы) | визуал (карт.) | итого total_share |');
	log('|---|---|---|---|---|---|');

	const packScores = packs.map(pack => {
		const stats = scorePack(pack, unitsByPack.get(pack.id) ?? [], mainRun, textRun?.packs?.[pack.id], { pVisual, pText });
		return { pack, stats };
	});

	for (const { pack, stats } of packScores) {
		log(`| ${pack.group} | #${pack.id} ${pack.name.slice(0, 36)} | ${pct(pack.otherMemesShare)} | ${pct(stats.textShare)} (${stats.memeThemes}/${stats.totalThemes}) | ${pct(stats.mediaShare)} (${stats.visHits}/${stats.visTotal}) | **${pct(stats.totalShare)}** |`);
	}

	// Согласованность между моделями, если прогнаны обе (decision-2 и flash-lite)
	if (runs.length >= 2) {
		const [a, b] = runs;
		let both = 0; let agree = 0; let onlyA = 0; let onlyB = 0;

		for (const unit of units) {
			const ha = isUnitMeme(a.units[unit.id], pVisual);
			const hb = isUnitMeme(b.units[unit.id], pVisual);

			if (ha === null || hb === null) continue;

			both++;
			if (ha === hb) agree++;
			else if (ha) onlyA++;
			else onlyB++;
		}

		log('');
		log(`Согласие моделей (${a.model} vs ${b.model}, p=${pVisual}): ${agree}/${both} (${pct(both ? agree / both : 0)}), только ${a.model}: ${onlyA}, только ${b.model}: ${onlyB}.`);
	}

	// Сетка порогов: разделимость Солянок 3–5 + мем-ориентиров от 17 контрольных паков
	const targetIds = new Set([2993, 3188, 385]);
	const controls = packs.filter(pack => !['solyanka', 'meme_anchor'].includes(pack.group));
	const anchors = packs.filter(pack => pack.group === 'meme_anchor');
	const sol35 = packs.filter(pack => targetIds.has(pack.id));

	log('');
	log('=== Калибровка порогов разделимости (Солянки 3–5 + мем-ориентиры vs 17 обычных паков) ===');
	log('| pVisual | pText | мин(Сол.3–5) | макс(обычные) | зазор | Сол.1 / Сол.2 | мем-ориентиры | обычных ≥ 0.25 | обычных ≥ 0.30 |');
	log('|---|---|---|---|---|---|---|---|---|');

	for (const pv of [0.4, 0.5, 0.6, 0.7, 0.8]) {
		for (const pt of [0.5, 0.7]) {
			const byId = new Map(packs.map(pack => [
				pack.id,
				scorePack(pack, unitsByPack.get(pack.id) ?? [], mainRun, textRun?.packs?.[pack.id], { pVisual: pv, pText: pt }),
			]));

			const minSol35 = Math.min(...sol35.map(pack => byId.get(pack.id).totalShare));
			const maxCtrl = Math.max(...controls.map(pack => byId.get(pack.id).totalShare));
			const s1 = byId.get(2654)?.totalShare ?? 0;
			const s2 = byId.get(2906)?.totalShare ?? 0;
			const minAnc = anchors.length ? Math.min(...anchors.map(pack => byId.get(pack.id).totalShare)) : 0;
			const fp25 = controls.filter(pack => byId.get(pack.id).totalShare >= 0.25).length;
			const fp30 = controls.filter(pack => byId.get(pack.id).totalShare >= 0.30).length;
			const gap = minSol35 - maxCtrl;

			log(`| ${pv.toFixed(2)} | ${pt.toFixed(2)} | ${pct(minSol35)} | ${pct(maxCtrl)} | ${gap >= 0 ? '+' : ''}${pct(gap)} | ${pct(s1)} / ${pct(s2)} | мин ${pct(minAnc)} | ${fp25}/${controls.length} | ${fp30}/${controls.length} |`);
		}
	}
}
