// Реестр фоновых задач бэкапа и восстановления (create, restore, dry_run, import, diff_live).
// Обеспечивает single-flight блокировку для тяжёлых/мутирующих задач, отслеживание
// прогресса в реальном времени и корректную отмену через AbortController.

import { generateJobId } from './schema.js';

const MAX_LOG_LINES = 200;

export function createBackupJobRunner({ db }) {
	// Задачи, оставшиеся в статусе running от прошлого процесса, помечаем прерванными
	try {
		db.markRunningJobsInterrupted();
	} catch { /* ignore */ }

	let activeMutatingJobId = null;
	const liveJobs = new Map(); // jobId -> { controller, logs, promise }

	function getActiveJob() {
		if (!activeMutatingJobId) return null;
		return getJob(activeMutatingJobId);
	}

	function getJob(jobId) {
		const row = db.getBackupJob(jobId);
		if (!row) return null;
		const live = liveJobs.get(jobId);
		return {
			...row,
			logs: live ? [...live.logs] : [],
			canCancel: Boolean(live && row.status === 'running'),
		};
	}

	function listJobs(limit = 20) {
		return db.listBackupJobs({ limit }).map(row => {
			const live = liveJobs.get(row.id);
			return {
				...row,
				logs: live ? live.logs.slice(-20) : [],
				canCancel: Boolean(live && row.status === 'running'),
			};
		});
	}

	function cancelJob(jobId) {
		const live = liveJobs.get(jobId);
		if (!live) {
			return { ok: false, error: 'Активная задача не найдена или уже завершена' };
		}
		live.logs.push({ ts: Date.now(), text: 'Запрошена отмена задачи…' });
		live.controller.abort(new Error('Задача отменена пользователем'));
		return { ok: true, jobId };
	}

	/**
	 * Запускает асинхронную фоновую задачу и сразу возвращает объект задачи (jobId) + promise.
	 */
	function startJob({
		type,
		backupId = null,
		guildId = '',
		startedBy = '',
		options = {},
		totalSteps = 10,
		exclusive = true,
	}, executor) {
		if (exclusive && activeMutatingJobId) {
			const cur = db.getBackupJob(activeMutatingJobId);
			throw new Error(`Уже выполняется другая задача (${cur?.type || 'backup'}, ID: ${activeMutatingJobId})`);
		}

		const jobId = generateJobId();
		const controller = new AbortController();
		const logs = [{ ts: Date.now(), text: `Старт задачи: ${type}` }];

		const initial = db.insertBackupJob({
			id: jobId,
			type,
			backupId,
			guildId,
			status: 'running',
			startedAt: Date.now(),
			startedBy,
			stage: 'Инициализация…',
			doneSteps: 0,
			totalSteps,
			options,
			result: {},
			error: '',
		});

		if (exclusive) {
			activeMutatingJobId = jobId;
		}

		const ctx = {
			jobId,
			signal: controller.signal,
			log(text) {
				logs.push({ ts: Date.now(), text: String(text ?? '') });
				if (logs.length > MAX_LOG_LINES) logs.shift();
			},
			progress({ stage, doneSteps, totalSteps: nextTotal, backupId: nextBakId } = {}) {
				const patch = {};
				if (stage !== undefined) {
					patch.stage = String(stage);
					ctx.log(stage);
				}
				if (doneSteps !== undefined) patch.doneSteps = Number(doneSteps);
				if (nextTotal !== undefined) patch.totalSteps = Number(nextTotal);
				if (nextBakId !== undefined) patch.backupId = nextBakId;
				db.updateBackupJob(jobId, patch);
			},
		};

		const promise = (async () => {
			try {
				const result = await executor(ctx);
				const cancelled = controller.signal.aborted;
				db.updateBackupJob(jobId, {
					status: cancelled ? 'cancelled' : 'done',
					finishedAt: Date.now(),
					stage: cancelled ? 'Отменено' : 'Готово',
					backupId: result?.backupId ?? result?.backup?.id ?? backupId,
					result: result ?? {},
					error: cancelled ? 'Задача отменена пользователем' : '',
				});
				return getJob(jobId);
			} catch (err) {
				const isAbort = err?.name === 'AbortError' || controller.signal.aborted;
				const msg = isAbort ? 'Задача отменена пользователем' : (err?.message || String(err));
				ctx.log(`Ошибка: ${msg}`);
				db.updateBackupJob(jobId, {
					status: isAbort ? 'cancelled' : 'failed',
					finishedAt: Date.now(),
					stage: isAbort ? 'Отменено' : 'Ошибка',
					error: msg,
				});
				return getJob(jobId);
			} finally {
				if (activeMutatingJobId === jobId) {
					activeMutatingJobId = null;
				}
				// Держим логи в памяти ещё 15 минут после завершения для поллинга UI
				const t = setTimeout(() => {
					liveJobs.delete(jobId);
				}, 15 * 60_000);
				t.unref?.();
			}
		})();

		liveJobs.set(jobId, { controller, logs, promise });
		return {
			job: { ...initial, logs: [...logs], canCancel: true },
			promise,
		};
	}

	return {
		startJob,
		getJob,
		getActiveJob,
		listJobs,
		cancelJob,
	};
}
