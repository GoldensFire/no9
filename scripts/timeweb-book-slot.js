// Автоматическая охота за дешёвым RU-сервером в Timeweb Cloud.
//
// Скрипт делает только GET, пока не пройдены все предохранители. POST бывает
// не больше одного успешного: после создания сервера пишется замок
// data/timeweb-booked.json, а метка [SCHEDULE_OFF] говорит агенту снять
// расписание. Повторный запуск при существующем замке ничего не заказывает.
//
// В публичной схеме create-server нет поля is_backups: бэкапы и так выключены,
// поэтому в теле заказа их нет. DDoS-защита тоже явно выключена.
//
// Токен читается из data/timeweb-token.txt и никуда не печатается.
//
// Запуск:            node --no-warnings scripts/timeweb-book-slot.js
// Проверка без POST: node --no-warnings scripts/timeweb-book-slot.js --dry-run

import { readFile, writeFile, rename, open, unlink, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tokenPath = process.env.TIMEWEB_TOKEN_FILE || path.join(root, 'data', 'timeweb-token.txt');
const bookedPath = process.env.TIMEWEB_BOOKED_FILE || path.join(root, 'data', 'timeweb-booked.json');
const runLockPath = path.join(root, 'data', 'timeweb-booking.lock');
const monitorPath = path.join(root, 'scripts', 'timeweb-price-monitor.js');

const API = 'https://api.timeweb.cloud/api/v1';
const CURRENT_SERVER_ID = 9800771;
const MIN_BALANCE = 150;
const OS_ID = 99;
const SSH_KEY_ID = 893849;
const SERVER_NAME = 'firepacks-ru-cheap';
const RUN_LOCK_STALE_MS = 10 * 60 * 1000;
const dryRun = process.argv.includes('--dry-run');

// Порядок важен: сначала 350 ₽ в Казани и Екатеринбурге, потом 550 ₽.
// Лимит — максимальная цена, которую ещё готовы платить за этот пресет.
const PRESETS = [
	{ id: 6769, limit: 400, location: 'ru-5', label: 'Cloud KZN 15' },
	{ id: 6767, limit: 400, location: 'ru-4', label: 'Cloud EKB 15' },
	{ id: 6773, limit: 600, location: 'ru-5', label: 'Cloud KZN 30' },
	{ id: 6771, limit: 600, location: 'ru-4', label: 'Cloud EKB 30' },
];

const LOCATIONS = {
	'ru-4': 'ru-4 (Екатеринбург)',
	'ru-5': 'ru-5 (Казань)',
};

function sleep(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

function formatMsk(date = new Date()) {
	if (Number.isNaN(date.getTime())) return 'неизвестно';
	return new Intl.DateTimeFormat('ru-RU', {
		timeZone: 'Europe/Moscow',
		day: '2-digit',
		month: '2-digit',
		year: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
		hour12: false,
	}).format(date) + ' МСК';
}

function money(value) {
	return `${Number(value).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽`;
}

function locationLabel(location) {
	return LOCATIONS[location] || location;
}

function gigabytes(megabytes) {
	return Number((Number(megabytes) / 1024).toFixed(2)).toLocaleString('ru-RU');
}

function spec(preset) {
	return `${preset.cpu} vCPU / ${gigabytes(preset.ram)} ГБ / ${gigabytes(preset.disk)} ГБ NVMe`;
}

async function readToken() {
	const raw = await readFile(tokenPath, 'utf8');
	const line = raw
		.replace(/^\uFEFF/, '')
		.split(/\r?\n/)
		.map(value => value.trim())
		.find(Boolean) || '';
	const token = line.replace(/^Bearer\s+/i, '').trim();
	if (token.length < 20) {
		throw new Error(`в ${path.relative(root, tokenPath)} нет токена`);
	}
	return token;
}

async function requestJson(url, { token, method = 'GET', body, timeout = 30000 } = {}) {
	const headers = {
		Accept: 'application/json',
		'User-Agent': 'FirePacks-timeweb-book-slot/1.0',
	};
	if (token) headers.Authorization = `Bearer ${token}`;
	if (body !== undefined) headers['Content-Type'] = 'application/json';

	const response = await fetch(url, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: AbortSignal.timeout(timeout),
	});
	const text = await response.text();
	let data = null;
	try {
		data = text ? JSON.parse(text) : null;
	} catch {
		data = null;
	}
	return { status: response.status, ok: response.ok, data, text };
}

function apiError(result) {
	const data = result.data;
	const value = data?.message ?? data?.error?.message ?? data?.error ?? data?.error_code ?? data?.detail;
	const message = typeof value === 'string'
		? value
		: value
			? JSON.stringify(value)
			: result.text.slice(0, 300);
	return `HTTP ${result.status}${message ? `: ${message}` : ''}`;
}

function shortError(result) {
	const data = result.data;
	const code = data?.error_code || data?.code || '';
	const value = data?.message ?? data?.error?.message ?? data?.error;
	const message = typeof value === 'string' ? value : '';
	return [code, message].filter(Boolean).join(': ') || `HTTP ${result.status}`;
}

function isNoFreeNode(result) {
	if (![400, 409, 422].includes(result.status)) return false;
	const haystack = [
		result.data?.error_code,
		result.data?.code,
		result.data?.message,
		result.data?.error,
		result.data?.detail,
		result.text,
	]
		.filter(Boolean)
		.join(' ')
		.toLowerCase();
	return /no_free_node|servers_is_run_out_error|no free node|no free nodes|run out|нет свободных|свободных нод|свободных мест|не осталось свободн/.test(haystack);
}

async function getJson(url, options) {
	let lastError;
	for (let attempt = 1; attempt <= 2; attempt++) {
		try {
			const result = await requestJson(url, options);
			if (!result.ok) throw new Error(apiError(result));
			if (!result.data) throw new Error('ответ не JSON');
			return result.data;
		} catch (error) {
			lastError = error;
			if (attempt < 2) await sleep(1500);
		}
	}
	throw lastError;
}

async function readBookedLock() {
	try {
		const raw = await readFile(bookedPath, 'utf8');
		try {
			return { exists: true, data: JSON.parse(raw) };
		} catch {
			return { exists: true, data: null, invalid: true };
		}
	} catch (error) {
		if (error.code === 'ENOENT') return { exists: false };
		// Нечитаемый замок считаем существующим: лучше не заказать, чем заказать дважды.
		return { exists: true, data: null, unreadable: error.message };
	}
}

async function acquireRunLock() {
	for (let attempt = 0; attempt < 2; attempt++) {
		let handle;
		try {
			handle = await open(runLockPath, 'wx');
			await handle.writeFile(`${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
			return handle;
		} catch (error) {
			if (handle) {
				try {
					await handle.close();
				} catch {
					// Уже закрыт.
				}
				try {
					await unlink(runLockPath);
				} catch {
					// Уже удалён.
				}
			}
			if (error.code !== 'EEXIST') throw error;
			try {
				const info = await stat(runLockPath);
				if (Date.now() - info.mtimeMs > RUN_LOCK_STALE_MS) {
					await unlink(runLockPath);
					continue;
				}
			} catch {
				// Файл исчез между проверками — попробуем ещё раз.
			}
			return null;
		}
	}
	return null;
}

async function releaseRunLock(handle) {
	try {
		await handle.close();
	} catch {
		// Уже закрыт.
	}
	try {
		await unlink(runLockPath);
	} catch {
		// Уже удалён или не наш.
	}
}

async function writeBookedLock(lock) {
	const temporaryPath = `${bookedPath}.tmp`;
	let lastError;
	for (let attempt = 1; attempt <= 3; attempt++) {
		try {
			await writeFile(temporaryPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
			await rename(temporaryPath, bookedPath);
			return;
		} catch (error) {
			lastError = error;
			try {
				await unlink(temporaryPath);
			} catch {
				// Временного файла уже нет.
			}
			if (attempt < 3) await sleep(500);
		}
	}
	throw lastError;
}

function bookingBody(preset) {
	return {
		name: SERVER_NAME,
		preset_id: Number(preset.id),
		os_id: OS_ID,
		ssh_keys_ids: [SSH_KEY_ID],
		is_ddos_guard: false,
		comment: 'auto-booked cheap slot for FirePacks',
	};
}

function lockLines(booked) {
	const lines = [];
	if (booked.data) {
		const data = booked.data;
		if (data.server_id != null) lines.push(`- уже забронирован сервер ${data.server_id}${data.location ? ` · ${locationLabel(data.location)}` : ''}`);
		if (data.preset_id != null) lines.push(`- тариф ${data.preset_id}${data.price != null ? ` · ${money(data.price)}` : ''}`);
		if (data.booked_at) lines.push(`- забронирован: ${formatMsk(new Date(data.booked_at))}`);
	} else if (booked.invalid) {
		lines.push('- файл замка есть, но не читается как JSON');
	} else if (booked.unreadable) {
		lines.push(`- файл замка есть, но недоступен: ${booked.unreadable}`);
	}
	lines.push('[SCHEDULE_OFF] Замок уже существует — новые серверы не заказываются. Расписание нужно отключить.');
	return lines;
}

async function run(token) {
	const lines = ['Предохранители:'];

	const booked = await readBookedLock();
	if (booked.exists) {
		lines.push('- замок: уже существует');
		return { lines: [...lines, ...lockLines(booked)], monitor: false };
	}
	lines.push('- замок: нет');

	let servers;
	try {
		servers = await getJson(`${API}/servers`, { token });
	} catch (error) {
		lines.push(`[STOP] Не удалось получить список серверов: ${error.message}`);
		return { lines, monitor: false };
	}

	const list = Array.isArray(servers.servers) ? servers.servers : null;
	if (!list) {
		lines.push('[STOP] API не вернул список серверов. Заказ не выполняется.');
		return { lines, monitor: false };
	}
	const total = Number(servers.meta?.total);
	if (Number.isFinite(total) && total !== 1) {
		lines.push(`[STOP] API сообщает ${total} сервер(ов), а ожидался ровно 1 (${CURRENT_SERVER_ID}). Заказ не выполняется.`);
		return { lines, monitor: false };
	}
	if (list.length !== 1) {
		lines.push(`[STOP] На аккаунте ${list.length} сервер(ов), а ожидался ровно 1 (${CURRENT_SERVER_ID}). Заказ не выполняется.`);
		return { lines, monitor: false };
	}
	const only = list[0];
	if (Number(only.id) !== CURRENT_SERVER_ID) {
		lines.push(`[STOP] На аккаунте сервер ${only.id}, а не ${CURRENT_SERVER_ID}. Заказ не выполняется.`);
		return { lines, monitor: false };
	}
	lines.push(`- серверы: 1 · ${only.id}${only.name ? ` ${only.name}` : ''}`);

	let finances;
	try {
		finances = await getJson(`${API}/account/finances`, { token });
	} catch (error) {
		lines.push(`[STOP] Не удалось получить баланс: ${error.message}`);
		return { lines, monitor: false };
	}
	const balance = Number(finances.finances?.balance);
	if (!Number.isFinite(balance)) {
		lines.push('[STOP] API не вернул баланс. Заказ не выполняется.');
		return { lines, monitor: false };
	}
	if (balance < MIN_BALANCE) {
		lines.push(`[STOP] Баланс ${money(balance)} меньше ${money(MIN_BALANCE)}. Заказ не выполняется, пополните счёт.`);
		return { lines, monitor: false };
	}
	lines.push(`- баланс: ${money(balance)}`);

	let presetsBody;
	try {
		presetsBody = await getJson(`${API}/presets/servers`, { token });
	} catch (error) {
		lines.push(`[STOP] Не удалось получить пресеты: ${error.message}`);
		return { lines, monitor: false };
	}
	const presets = Array.isArray(presetsBody.server_presets) ? presetsBody.server_presets : [];
	if (!presets.length) {
		lines.push('[STOP] API не вернул пресеты. Заказ не выполняется.');
		return { lines, monitor: false };
	}

	const byId = new Map(presets.map(preset => [Number(preset.id), preset]));
	const eligible = [];
	lines.push('');
	lines.push('Белый список:');

	for (const rule of PRESETS) {
		const preset = byId.get(rule.id);
		if (!preset) {
			lines.push(`- ${rule.id} · ${rule.label} · ${locationLabel(rule.location)}: нет в каталоге — пропуск`);
			continue;
		}

		const reasons = [];
		if (Number(preset.price) > rule.limit) {
			reasons.push(`цена ${money(preset.price)} выше лимита ${money(rule.limit)}`);
		}
		if (preset.location !== rule.location) {
			reasons.push(`локация ${preset.location}, а не ${rule.location}`);
		}
		if (Number(preset.ram) < 1024) reasons.push(`RAM ${preset.ram} МБ меньше 1024`);
		if (Number(preset.disk) < 15360) reasons.push(`диск ${preset.disk} МБ меньше 15360`);

		if (reasons.length) {
			lines.push(`- ${rule.id} · ${rule.label} · ${locationLabel(rule.location)}: ${reasons.join('; ')} — пропуск`);
			continue;
		}

		lines.push(`- ${rule.id} · ${rule.label} · ${locationLabel(rule.location)} · ${spec(preset)} · ${money(preset.price)} — подходит`);
		eligible.push({ rule, preset });
	}

	if (!eligible.length) {
		lines.push('');
		lines.push('Итог: подходящих пресетов нет, заказ не создан.');
		return { lines, monitor: true };
	}

	lines.push('');
	lines.push('Попытки заказа:');

	if (dryRun) {
		for (const { rule, preset } of eligible) {
			lines.push(`- ${rule.id} · ${locationLabel(rule.location)} · ${money(preset.price)}: проверка без POST (--dry-run)`);
		}
		lines.push('');
		lines.push('Итог: dry run, заказ не создавался.');
		return { lines, monitor: true };
	}

	for (let index = 0; index < eligible.length; index++) {
		const { rule, preset } = eligible[index];
		if (index > 0) await sleep(2000);

		let result;
		try {
			result = await requestJson(`${API}/servers`, {
				token,
				method: 'POST',
				body: bookingBody(preset),
				timeout: 60000,
			});
		} catch (error) {
			lines.push(`[STOP] Сетевая ошибка при заказе ${rule.id}: ${error.message}. Повторных попыток в этом запуске нет.`);
			recoveryHint(lines, preset);
			return { lines, monitor: false };
		}

		if (result.status === 200 || result.status === 201) {
			const server = result.data?.server;
			const serverId = server?.id ?? null;
			const lock = {
				server_id: serverId,
				name: server?.name || SERVER_NAME,
				preset_id: Number(server?.preset_id ?? preset.id),
				location: server?.location || preset.location,
				price: Number(server?.price ?? preset.price),
				booked_at: new Date().toISOString(),
			};

			try {
				await writeBookedLock(lock);
			} catch (error) {
				lines.push(`[CRITICAL] Сервер создан, но замок ${path.relative(root, bookedPath)} не записан: ${error.message}. Проверьте панель и создайте замок вручную.`);
			}

			lines.push('');
			lines.push('СЛОТ ПОЙМАН И ЗАБРОНИРОВАН');
			lines.push(`- id: ${serverId ?? 'API не вернул id — проверьте панель'}`);
			lines.push(`- имя: ${lock.name}`);
			lines.push(`- локация: ${locationLabel(lock.location)}`);
			lines.push(`- тариф: ${lock.preset_id} · ${spec(preset)}`);
			lines.push(`- цена: ${money(lock.price)}/мес + IPv4 отдельно`);
			if (serverId == null) {
				lines.push('[CRITICAL] Ответ успешный, но без server.id. Замок записан, новых заказов не будет.');
			}
			lines.push('[SCHEDULE_OFF] Больше не заказывать: расписание нужно отключить.');
			return { lines, monitor: false };
		}

		if (isNoFreeNode(result)) {
			lines.push(`- ${rule.id} · ${locationLabel(rule.location)}: свободных мест нет (${shortError(result)})`);
			continue;
		}

		lines.push(`[STOP] Ошибка заказа ${rule.id}: ${apiError(result)}. Следующие пресеты не пробуем.`);
		recoveryHint(lines, preset);
		return { lines, monitor: false };
	}

	lines.push('');
	lines.push('Итог: свободных мест нет, заказ не создан.');
	return { lines, monitor: true };
}

function recoveryHint(lines, preset) {
	lines.push(`[CHECK] Если сервер всё-таки появился, проверьте аккаунт вручную. Пресет ${preset.id}, ${locationLabel(preset.location)}.`);
}

function runMonitor() {
	console.log('');
	console.log('--- Мониторинг цен ---');
	const result = spawnSync(process.execPath, ['--no-warnings', monitorPath], {
		cwd: root,
		stdio: 'inherit',
		timeout: 180000,
	});
	if (result.error) {
		console.error(`Мониторинг цен не выполнен: ${result.error.message}`);
	} else if (result.status !== 0) {
		console.error(`Мониторинг цен завершился с кодом ${result.status}.`);
	}
}

function printHeader(checkedAt) {
	console.log('Timeweb Cloud · автоматическое бронирование дешёвого RU VPS');
	console.log(`Проверка: ${formatMsk(checkedAt)}`);
	console.log('');
}

async function main() {
	const checkedAt = new Date();

	// Замок проверяем до всего остального: при нём даже токен не читаем.
	const booked = await readBookedLock();
	if (booked.exists) {
		printHeader(checkedAt);
		console.log(['Предохранители:', '- замок: уже существует', ...lockLines(booked)].join('\n'));
		return;
	}

	const runLock = await acquireRunLock();
	if (!runLock) {
		printHeader(checkedAt);
		console.log('[STOP] Уже идёт другой запуск бронирования (data/timeweb-booking.lock). Этот запуск ничего не заказывает.');
		return;
	}

	let report;
	try {
		// Пока брали замок запуска, успел появиться замок брони? Проверяем ещё раз.
		const bookedAgain = await readBookedLock();
		if (bookedAgain.exists) {
			report = { lines: ['Предохранители:', '- замок: уже существует', ...lockLines(bookedAgain)], monitor: false };
		} else {
			const token = await readToken();
			report = await run(token);
		}
	} finally {
		await releaseRunLock(runLock);
	}

	printHeader(checkedAt);
	console.log(report.lines.join('\n'));

	if (report.monitor) runMonitor();
}

main().catch(error => {
	console.error(`[STOP] Бронирование не выполнено: ${error.message}`);
	process.exitCode = 1;
});
