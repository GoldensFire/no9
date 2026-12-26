// Как шаг перемалывает свою очередь: несколько работников разом, добавка
// на ходу и ещё одна попытка после обрыва.
//
// Общее у всех шагов, а не забота каждого порознь. Полосы идут одновременно
// (см. шапку src/indexer.js), и «очередь может прибыть, пока я работаю» —
// свойство самого устройства обхода: разбор берёт паки, которые обход ВК ещё
// только находит, статистика и модель — те, что разбор ещё только разбирает.

import { config } from '../config.js';
import { db } from '../db.js';
import { DeadLinkError, openRemoteZip, StaleLinkError } from '../zip.js';
import { hasVkUserToken, refreshDocumentUrl } from '../vkapi.js';
import { isSteamTransientError, openSteamPack, SteamGoneError } from '../steam/session.js';
import { limit, outOfTime } from './options.js';
import { track } from './progress.js';
import { isRunning, STEPS } from './steps.js';
import { markPackSteamState, readBurialState, restoreBuried, updateFailed, updateUrl } from './store.js';

const readSteamManifest = db.prepare('SELECT steam_id, hcontent, state FROM pack_steam WHERE package_id = ?');

/** Является ли строка паком из Мастерской Steam (source_key = 'steam:<id>'). */
export const isSteamPack = row => Boolean(row?.source_key?.startsWith('steam:'));

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Прогоняет список через несколько одновременных работников.
 *
 * Порядок выполнения при этом теряется, и полагаться на него нельзя: строки
 * базы друг от друга не зависят, а вот нумерация в выводе считается не по месту
 * в очереди, а по числу законченных, — иначе номера скакали бы взад-вперёд.
 */
async function runPool(items, jobs, worker, stop = () => false) {
	let next = 0;

	const workers = Array.from({ length: Math.min(jobs, items.length) }, async () => {
		while (next < items.length && !stop()) {
			await worker(items[next++]);
		}
	});

	await Promise.all(workers);
}

/**
 * Полоса работы, у которой работа может прибывать по ходу дела.
 *
 * Шаги теперь идут одновременно, и очередь шага уже нельзя посчитать один раз
 * в начале: разбор берёт паки, которые обход ВК ещё только находит, статистика
 * и модель — те, что разбор ещё только разбирает. Поэтому очередь спрашивается
 * у базы заново, пока есть кому её пополнять: `growing` отвечает, работают ли
 * ещё те шаги, что кормят этот. Как только они закончились и очередь пуста —
 * закончился и этот.
 *
 * `seen` нужен не для порядка, а по существу: статистика перезапрашивает всех
 * разобранных паков, и без памяти о том, кого уже спросили в этот заход, второй
 * запрос к базе вернул бы те же пять тысяч по второму кругу.
 *
 * `group` — необязательный делитель очереди на пачки: с ним работник берёт
 * не строку, а список строк. Нужен шагу «Всё о паке», где несколько паков
 * уезжают к модели одним запросом (см. groupForAnalysis в src/indexer/marking.js).
 */
export async function drain({ step, jobs, take, work, group = null, stop = () => false }) {
	const bar = track(step);
	const seen = new Set();

	// Отпущенное время кончается для всех шагов разом и проверяется здесь одним
	// местом, а не в каждом stop по отдельности: срок дан обходу целиком,
	// и «статистика доработает, а разметка нет» было бы правилом ниоткуда
	const done = () => stop() || outOfTime();

	// Кто может подкинуть работы этому шагу, записано в STEPS одним местом (feeds),
	// чтобы «разбору подносит обход ВК» не приходилось помнить в двух файлах
	const feeds = STEPS.find(item => item.key === step)?.feeds ?? [];
	const growing = () => feeds.some(isRunning);

	let taken = 0;

	while (!done()) {
		const room = limit === Infinity ? Infinity : limit - taken;

		if (room <= 0) {
			return;
		}

		bar.growing = growing();

		const batch = take()
			.filter(row => !seen.has(row.id))
			.slice(0, room === Infinity ? undefined : room);

		if (batch.length === 0) {
			if (!growing()) {
				return;
			}

			// Полоса опустела, но кормящий шаг ещё работает: ждём добавки.
			// Секунда — не темп опроса базы, а верхняя граница простоя: запрос
			// этот местный и стоит миллисекунды.
			await sleep(1000);
			continue;
		}

		for (const row of batch) {
			seen.add(row.id);
		}

		taken += batch.length;
		bar.expand(batch.length);

		// Работу можно раздавать не по строке, а пачками: шаг «Всё о паке»
		// спрашивает у Gemini сразу несколько паков одним запросом, и работник
		// там берёт не пак, а пачку паков (см. group в refreshAnalysis)
		// Без group работник берёт строку, как и раньше; с ним — сразу пачку строк
		const units = group ? group(batch) : batch;

		await runPool(units, jobs, async unit => {
			await work(unit, bar);
			bar.tick(Array.isArray(unit) ? unit.length : 1);
		}, done);
	}
}

/**
 * Обрыв соединения — обычное дело на больших файлах, стоит просто попробовать
 * ещё раз. Сюда же и ответ 5xx от хранилища ВК: файл там на месте, отвечает
 * сервер (см. StaleLinkError в src/zip.js).
 */
function isNetworkGlitch(error) {
	if (error?.cached) {
		return false;
	}

	return error instanceof StaleLinkError
		|| isSteamTransientError(error)
		|| error?.name === 'TimeoutError'
		|| /terminated|fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|timed out|aborted due to timeout/i
			.test(String(error?.message ?? ''));
}

export async function retryNetwork(action, attempts = 3) {
	let lastError = null;

	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			return await action();
		} catch (error) {
			lastError = error;

			if (!isNetworkGlitch(error) || attempt === attempts) {
				throw error;
			}

			await sleep(2000 * attempt);
		}
	}

	throw lastError;
}

/**
 * Ссылки ВК умирают, а полученные через API ещё и протухают по времени.
 * Если есть ключ — просим у ВК свежую ссылку и повторяем попытку один раз.
 *
 * Оба случая идут сюда: и «документ удалён» (тогда свежей ссылки не дадут
 * и пак действительно мёртв), и «хранилище ответило 502» — а вот тут свежую
 * ссылку дадут, и по ней всё откроется. Различать их снаружи нельзя: с виду
 * это одна и та же страница ошибки (см. StaleLinkError в src/zip.js).
 */
// Память одного прогона о паках, чей шард хранилища ВК (psv4.userapi.com)
// устойчиво отдаёт 502/504: после двух попыток не мучаем тот же битый файл
// заново в 4–5 соседних шагах подряд (formats, durations, prints, plagdetails).
const vkStaleHits = new Map();
const VK_STALE_LIMIT = 2;

const SITE_URL = (process.env.VPS_URL || 'https://firepacks.net').replace(/\/+$/, '');
const IS_VPS_LOCAL = Boolean(process.env.VPS_DB_PATH);
let siteRefreshFails = 0;

/**
 * Достать свежую подписанную ссылку ВК у живого сайта (/pack/{id}/download).
 *
 * Подпись `?hash=...` у ссылок ВК живёт 1–2 недели. На самом VPS ночной
 * полный обход обновляет все 11+ тыс. ссылок каждую ночь, а локальная копия
 * `data/sibase.db` со временем протухает — при этом `docs.getById` чужие
 * документы не отдаёт. Вместо ложной `DeadLinkError` на протухшем `hash`
 * локальный запуск берёт свежий 302 Location с сайта, проверяет, что ключ
 * документа (`doc<owner>_<id>`) тот же самый, и сохраняет ссылку в базу.
 */
async function refreshUrlFromSite(row) {
	if (IS_VPS_LOCAL || siteRefreshFails >= 3) {
		return null;
	}

	const id = Number(row?.id);
	const key = /^doc-?\d+_\d+$/.test(String(row?.source_key ?? ''))
		? String(row.source_key)
		: (/\/(doc-?\d+_\d+)(?:[/?#]|$)/.exec(String(row?.url ?? ''))?.[1] ?? '');

	if (!Number.isInteger(id) || id <= 0 || !key) {
		return null;
	}

	try {
		const response = await fetch(`${SITE_URL}/pack/${id}/download`, {
			headers: { 'User-Agent': config.userAgent },
			redirect: 'manual',
			signal: AbortSignal.timeout(8000),
		});
		const location = response.headers.get('location') ?? '';
		response.body?.cancel?.().catch(() => {});

		if (response.status >= 500) {
			siteRefreshFails++;
			return null;
		}

		siteRefreshFails = 0;

		if (response.status < 300 || response.status >= 400 || !location) {
			return null;
		}

		const parsed = new URL(location);

		if (!/(?:^|\.)vk\.(?:com|ru)$/i.test(parsed.hostname)) {
			return null;
		}

		const locKey = /^\/(doc-?\d+_\d+)$/.exec(parsed.pathname)?.[1] ?? '';

		if (locKey !== key) {
			return null;
		}

		return location;
	} catch {
		siteRefreshFails++;
		return null;
	}
}

export async function withFreshUrl(row, action) {
	const prev = row?.id ? vkStaleHits.get(row.id) : null;

	if (prev && prev.hits >= VK_STALE_LIMIT) {
		throw Object.assign(new StaleLinkError(prev.status), { cached: true });
	}

	try {
		const result = await action(row.url);

		if (row?.id) {
			vkStaleHits.delete(row.id);
		}

		vkDeadStreak = 0;
		return result;
	} catch (error) {
		const refreshable = error instanceof DeadLinkError || error instanceof StaleLinkError;

		if (refreshable) {
			// Сначала docs.getById (если есть пользовательский ключ), затем —
			// живой /pack/{id}/download сайта (на локальной базе с протухшими hash)
			let fresh = hasVkUserToken()
				? await refreshDocumentUrl(row.source_key).catch(() => null)
				: null;

			if (!fresh || fresh === row.url) {
				fresh = await refreshUrlFromSite(row);
			}

			if (fresh && fresh !== row.url) {
				if (row?.id) {
					updateUrl.run(fresh, row.id);
				}

				row.url = fresh;
				const result = await action(fresh);

				if (row?.id) {
					vkStaleHits.delete(row.id);
				}

				vkDeadStreak = 0;
				return result;
			}
		}

		if (error instanceof StaleLinkError && row?.id) {
			const hits = (vkStaleHits.get(row.id)?.hits ?? 0) + 1;
			vkStaleHits.set(row.id, { hits, status: error.status });

			if (hits >= VK_STALE_LIMIT) {
				error.cached = true;
			}
		}

		throw error;
	}
}

/**
 * Единая точка открытия архива пака (ВК или Мастерская Steam).
 *
 * Для ВК идёт прежний путь withFreshUrl + openRemoteZip; для Steam-паков
 * (source_key = 'steam:<id>') — чанковый SteamPipeReader поверх одной общей
 * сессии CM на прогон. Если Steam-пак был «повышен» ВК-дублем (url <> '')
 * и сам элемент Мастерской удалён — прозрачно читаем по его ВК-ссылке.
 */
export async function withPackArchive(row, action) {
	if (isSteamPack(row)) {
		const info = readSteamManifest.get(row.id);

		if (info && info.state === 'ok' && info.hcontent && info.hcontent !== '0') {
			const archive = await openSteamPack({ steamId: info.steam_id, hcontent: info.hcontent });
			return action(archive);
		}

		// Если элемент Мастерской пропал, но у карточки есть живое ВК-зеркало — читаем оттуда
		if (row.url) {
			return withFreshUrl(row, async url => action(await openRemoteZip(url)));
		}

		throw new SteamGoneError(`для пака ${row.source_key} нет живого манифеста Steam`);
	}

	return withFreshUrl(row, async url => action(await openRemoteZip(url)));
}

/**
 * Пак, до файла которого больше не добраться, — мёртвый пак.
 *
 * ————— зачем это понадобилось всем шагам сразу —————
 *
 * Мёртвую ссылку хоронил только разбор (см. parsePackages в parse.js), а он
 * берёт лишь новые и перезалитые паки. Всё остальное — отпечатки вопросов,
 * длительность медиа, спецвопросы, обложки — ходит в те же архивы по тем же
 * ссылкам, натыкается на те же похороны и молча считает это своей неудачей:
 * `failed++`, строка в лог, до свидания. Пак при этом остаётся «ok»
 * и завтра встаёт в ту же очередь.
 *
 * Стоило это ровно того, о чём спрашивают, глядя на страницу обновления:
 * «почему отпечатки не сняты у трёх паков». Не потому, что шаг их пропускает,
 * а потому, что качать оттуда нечего с апреля — документы из ВК удалены, —
 * а сказать об этом было некому. Очередь на три пака, вечная.
 *
 * Хоронится только настоящая смерть — DeadLinkError, то есть двухсотый ответ
 * со страницей ошибки ВК. Ответ сервера (502 и прочие 5xx) сюда не попадает
 * вовсе: он приходит отдельным видом и означает не смерть, а протухшую подпись
 * (см. StaleLinkError в src/zip.js). До этого места он и не доходит — его
 * повторяет retryNetwork, а ссылку обновляет withFreshUrl.
 *
 * Ссылка к этому мигу уже обновлялась: withFreshUrl просит у ВК свежую
 * и повторяет попытку, и только если и по свежей приходит та же страница
 * ошибки — документа в ВК больше нет. Просьба эта, впрочем, помогает редко:
 * docs.getById чужие документы не отдаёт вовсе, ни с каким ключом.
 *
 * ————— и почему у похорон есть потолок —————
 *
 * Потому что «страница вместо файла» — это ещё и то, чем ВК отвечает, когда
 * ему надоели наши запросы. Отличить «документ удалён» от «уйдите, вы частите»
 * по ответу нельзя: и там и там двухсотый с HTML. Разница только в числе —
 * авторы удаляют свои паки поодиночке, а отказ приходит сразу всем.
 *
 * Похороны поэтому идут, пока их немного. Перевалило за сотню за один запуск —
 * значит, дело не в паках, и хоронить дальше нельзя: очередь у длительности
 * медиа на тысячи строк, и один неудачный час мог бы вымести с сайта половину
 * библиотеки. Оставшиеся при этом никуда не денутся — попадут в ту же очередь
 * следующей ночью, когда ВК отойдёт.
 *
 * @returns {boolean} похоронен ли пак
 */
// Пороги похорон: для ВК они строгие и с откатом всей пачки, потому что ВК
// отвечает тем же «200 text/html», когда ему надоели наши запросы. Прежний
// порог в 100 штук без отката каждую ночь расстреливал до 100 живых паков
// за минуту (1–9 декабря 2026 так легли больше 400 живых паков подряд).
//
// Как только набирается больше VK_BURY_LIMIT за запуск ИЛИ VK_DEAD_STREAK_LIMIT
// подряд без единого успешного открытия архива ВК — значит, ВК перешёл в отказ:
// похороны ВК в этом запуске останавливаются, а все уже похороненные в этот
// запуск ВК-паки откатываются обратно в свой прежний статус.
const VK_BURY_LIMIT = 15;
const VK_DEAD_STREAK_LIMIT = 6;
const STEAM_BURY_LIMIT = 100;

let vkBuried = 0;
let vkDeadStreak = 0;
let vkBuryStopped = false;
const vkBuriedLog = [];

let steamBuried = 0;
let steamBuryStopped = false;

/** Перешёл ли ВК в режим массового отказа HTML в этом запуске. */
export const isVkBuryStopped = () => vkBuryStopped;

function rollbackVkBurials(reason) {
	vkBuryStopped = true;
	const count = vkBuriedLog.length;

	if (count > 0) {
		db.exec('BEGIN');

		try {
			for (const item of vkBuriedLog) {
				restoreBuried.run(item.status, item.error, item.indexedAt, item.id);
			}

			db.exec('COMMIT');
		} catch (rollbackError) {
			db.exec('ROLLBACK');
			throw rollbackError;
		}

		vkBuriedLog.length = 0;
	}

	console.error(`[обход] ${reason} — это не удалённые паки, а отказ ВК отдавать файлы. `
		+ `${count > 0 ? `Откатил ${count} похорон этого запуска и больше` : 'Больше'} никого не хороню; `
		+ 'кто и правда удалён, дождётся следующей ночи.');
}

export function buryDeadLink(row, error) {
	if (error instanceof SteamGoneError) {
		if (steamBuried >= STEAM_BURY_LIMIT) {
			if (!steamBuryStopped) {
				steamBuryStopped = true;
				console.error(`[обход] мёртвых ссылок Steam за один запуск больше ${STEAM_BURY_LIMIT} — `
					+ 'больше никого не хороню; кто и правда удалён, дождётся следующей ночи.');
			}

			return false;
		}

		steamBuried++;
		updateFailed.run('dead', error.message, Date.now(), row.id);

		if (isSteamPack(row)) {
			markPackSteamState.run('dead', Date.now(), row.id);
		}

		return true;
	}

	if (!(error instanceof DeadLinkError)) {
		return false;
	}

	if (vkBuryStopped) {
		return false;
	}

	vkBuried++;
	vkDeadStreak++;

	if (vkDeadStreak >= VK_DEAD_STREAK_LIMIT) {
		rollbackVkBurials(`${vkDeadStreak} мёртвых ссылок ВК подряд без единого успешного открытия`);
		return false;
	}

	if (vkBuried > VK_BURY_LIMIT) {
		rollbackVkBurials(`мёртвых ссылок ВК за один запуск больше ${VK_BURY_LIMIT}`);
		return false;
	}

	const prev = readBurialState.get(row.id);

	if (prev && prev.status !== 'dead') {
		vkBuriedLog.push({ id: row.id, status: prev.status, error: prev.error, indexedAt: prev.indexed_at });
	}

	updateFailed.run('dead', error.message, Date.now(), row.id);
	return true;
}
