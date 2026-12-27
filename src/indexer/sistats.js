// Статистика и сложность с сервиса SIGame (vladimirkhil.com/sistatistics).
//
// Единственное о паке, что не выводится из самого файла: сколько раз в него
// играли и как в этих играх отвечали. Отсюда же берётся уровень сложности —
// он считается по доле взятых вопросов, а её знает только сервис.
//
// Название файла нарочно не stats.js: рядом лежит src/stats.js, и это разные
// вещи — там правила счёта, здесь шаг обхода, который эти правила зовёт.

import { config } from '../config.js';
import { db } from '../db.js';
import { fetchPackageStats, summarize, themeStats, toLevel } from '../stats.js';
import { targeted } from './options.js';
import { drain, sleep } from './pipeline.js';
import { say } from './progress.js';
import { queueNote, targetSql } from './queue.js';
import { upsertStats } from './store.js';

/** Сколько подряд сетевых отказов / 5xx означает, что vladimirkhil.com лежит. */
const STATS_NET_STREAK_LIMIT = 15;
const STATS_STATE_KEY = 'stats_update_status';

function classifyStatsError(error) {
	const status = Number(error?.status) || 0;
	const msg = String(error?.message ?? error ?? 'неизвестная ошибка');
	const name = String(error?.name ?? '');

	if (name === 'TimeoutError' || name === 'AbortError' || /timed out|aborted due to timeout|ETIMEDOUT/i.test(msg)) {
		return { isServiceFault: true, reasonCode: 'sigame_timeout', reason: 'серверы SIGame не отвечают', detail: msg };
	}

	if (status >= 500) {
		return { isServiceFault: true, reasonCode: 'sigame_http_5xx', reason: `серверы SIGame ответили HTTP ${status}`, detail: msg };
	}

	if (status > 0 && status < 500) {
		return { isServiceFault: false, reasonCode: 'sigame_http_4xx', reason: `HTTP ${status}`, detail: msg };
	}

	return { isServiceFault: true, reasonCode: 'sigame_unreachable', reason: 'серверы SIGame недоступны', detail: msg };
}

/** Сохранить итог обновления статистики в site_state (для индикатора логотипа в шапке). */
function writeStatsUpdateState(payload) {
	try {
		db.exec(`
			CREATE TABLE IF NOT EXISTS site_state (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL,
				updated_at INTEGER NOT NULL
			)
		`);
		const now = Date.now();
		db.prepare(`
			INSERT INTO site_state (key, value, updated_at)
			VALUES (?, ?, ?)
			ON CONFLICT(key) DO UPDATE SET
				value = excluded.value,
				updated_at = excluded.updated_at
		`).run(STATS_STATE_KEY, JSON.stringify({ ...payload, at: now }), now);
	} catch {
		// Не мешаем обходу, если таблица недоступна
	}
}

/**
 * Статистика и сложность с сервиса SIGame.
 *
 * Шага этого два, и это не удвоение, а разные вопросы. Полный обход спрашивает
 * заново про все пять тысяч паков: числа игр живут своей жизнью, и обновлять их
 * надо целиком, иначе позавчерашняя сложность так и останется позавчерашней.
 * Стоит он полчаса и пять тысяч запросов к чужому сервису.
 *
 * Второй спрашивает только про тех, у кого статистики нет вовсе, — про паки,
 * добавленные этой ночью. Это десятки запросов вместо тысяч, и после разбора
 * новых паков нужен обычно именно он: у остальных числа и так вчерашние.
 *
 * @param {'all'|'new'} scope
 */
export async function refreshStats(scope = 'all') {
	const step = scope === 'new' ? 'statsnew' : 'stats';

	// «Только новые» — это те, кого ни разу не спрашивали. Пак, про который сервис
	// ответил «не знаю» (found = 0), новым уже не считается: строка у него есть,
	// и переспрашивать его каждую ночь означало бы вечную очередь из тех, кого
	// статистика не знает и знать не будет.
	const fresh = scope === 'new'
		? 'AND NOT EXISTS (SELECT 1 FROM stats s WHERE s.package_id = p.id)'
		: '';

	const target = targetSql();

	const pending = db.prepare(`
		SELECT p.id, p.name, p.authors
		FROM packages p
		WHERE p.status IN ('ok', 'staged') AND p.name IS NOT NULL ${fresh}${target.where}
		ORDER BY p.id
	`);

	const params = target.params;

	// Раунды и число тёзок — по одному паку, на месте, а не в общем списке выше:
	// раунды с образцами тем весят по десятку килобайт на пак, и список на пять
	// тысяч паков, который drain перечитывает, тащил бы их все разом
	const layout = db.prepare('SELECT rounds, stats_twins FROM packages WHERE id = ?');

	const statsJobs = Math.max(1, config.statsJobs);

	say(step, `запрашиваю ${pending.all(...params).length} паков${scope === 'new' ? ' без статистики' : ''}`
		+ `${queueNote(false)}, по ${statsJobs} разом`);

	let found = 0;
	let rated = 0;
	let reached = 0;
	let netStreak = 0;
	let netFailures = 0;
	let statsServiceDown = false;
	let lastFault = null;

	await drain({
		step,
		jobs: statsJobs,
		stop: () => statsServiceDown,
		take: () => pending.all(...params),
		work: async (row, bar) => {
			if (statsServiceDown) {
				return;
			}

			const authors = JSON.parse(row.authors);

			try {
				const raw = await fetchPackageStats(row.name, authors);
				netStreak = 0;
				reached++;

				if (!raw) {
					upsertStats.run(row.id, 0, 0, 0, 0, 0, 0, null, null, null, 0, Date.now(), null);
				} else {
					const summary = summarize(raw);
					const level = toLevel(summary);

					if (level !== null) {
						rated++;
					}

					found++;

					// По темам — только у пака, которому статистика принадлежит одному.
					// У тёзок она общая на всех (см. stats_twins в src/db.js), и места
					// «раунд:тема» в ней — от разных файлов сразу
					const own = layout.get(row.id);
					const themes = own && own.stats_twins <= 1
						? themeStats(raw, JSON.parse(own.rounds ?? '[]'))
						: null;

					upsertStats.run(
						row.id,
						summary.startedGames,
						summary.completedGames,
						summary.shown,
						summary.answered,
						summary.correct,
						summary.wrong,
						summary.rightPercent,
						summary.takePercent,
						level,
						1,
						Date.now(),
						themes ? JSON.stringify(themes) : null,
					);
				}
			} catch (error) {
				const fault = classifyStatsError(error);

				if (fault.isServiceFault) {
					netStreak++;
					netFailures++;
					lastFault = fault;

					if (netStreak >= STATS_NET_STREAK_LIMIT) {
						if (!statsServiceDown) {
							statsServiceDown = true;
							say(step, `сервис vladimirkhil.com недоступен (${netStreak} сетевых отказов подряд: ${fault.detail}) — `
								+ 'прерываю шаг, сохранённые данные не затронуты.');
						}
						return;
					}
				} else {
					netStreak = 0;
					reached++;
				}

				say(step, `${row.name}: ${error.message}`);
			}

			if (bar.milestone(100)) {
				say(step, bar.line);
			}

			await sleep(config.statsDelayMs);
		},
	});

	// Обновляем публичное состояние обновления статистики (не при точечном --packs/--authors)
	if (!targeted) {
		if (statsServiceDown || (reached === 0 && netFailures >= (scope === 'all' ? 1 : 3))) {
			writeStatsUpdateState({
				ok: false,
				scope,
				reasonCode: lastFault?.reasonCode ?? 'sigame_unreachable',
				reason: lastFault?.reason ?? 'серверы SIGame недоступны',
				detail: lastFault?.detail ?? '',
				found,
				rated,
				netFailures,
			});
		} else if (scope === 'all' && reached > 0) {
			writeStatsUpdateState({
				ok: true,
				scope,
				found,
				rated,
			});
		}
	}

	say(step, `статистика найдена у ${found} паков, оценку сложности получили ${rated}.`);
}
