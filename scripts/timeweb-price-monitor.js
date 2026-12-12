// Ежедневный мониторинг дешёвых RU-серверов в Timeweb Cloud.
//
// Только GET: скрипт ничего не создаёт, не меняет и не удаляет. Токен читается
// из data/timeweb-token.txt и никогда не попадает ни в вывод, ни в снимок.
// Последний снимок лежит в data/timeweb-price-monitor.json и служит базой для
// сравнения со следующим запуском.
//
// Запуск: node --no-warnings scripts/timeweb-price-monitor.js

import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tokenPath = process.env.TIMEWEB_TOKEN_FILE || path.join(root, 'data', 'timeweb-token.txt');
const snapshotPath = process.env.TIMEWEB_PRICE_SNAPSHOT || path.join(root, 'data', 'timeweb-price-monitor.json');

const API = 'https://api.timeweb.cloud/api/v1';
const CATALOG_RESOURCES = 'https://timeweb.cloud/landing-api/vds/resources';
const ORDER_PAGE = 'https://timeweb.cloud/my/servers/create';

const IPV4_PRICE = 200;
const CURRENT_PRESET_ID = 4237;
const CURRENT_TOTAL = 1380;
const MAX_PRESET_PRICE = 950;
const BUDGET_PRESET_PRICE = 800;

const LOCATIONS = {
	'ru-1': 'ru-1 (Санкт-Петербург)',
	'ru-2': 'ru-2 (Новосибирск)',
	'ru-3': 'ru-3 (Москва)',
	'ru-4': 'ru-4 (Екатеринбург)',
	'ru-5': 'ru-5 (Казань)',
};

const DISCOUNT_TAG = /discount|sale|promo|акци|скидк/i;

function sleep(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

async function readToken() {
	if (process.env.TIMEWEB_TOKEN) {
		const envToken = process.env.TIMEWEB_TOKEN.trim().replace(/^Bearer\s+/i, '').trim();
		if (envToken.length >= 20) {
			return envToken;
		}
	}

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

async function getJson(url, { token, timeout = 20000 } = {}) {
	const headers = {
		Accept: 'application/json',
		'User-Agent': 'FirePacks-timeweb-price-monitor/1.0',
	};
	if (token) headers.Authorization = `Bearer ${token}`;

	let lastError;
	for (let attempt = 1; attempt <= 2; attempt++) {
		try {
			const response = await fetch(url, {
				method: 'GET',
				headers,
				signal: AbortSignal.timeout(timeout),
			});
			const text = await response.text();
			let body = null;
			try {
				body = text ? JSON.parse(text) : null;
			} catch {
				body = null;
			}
			if (!response.ok) {
				const message = body?.message || body?.error || response.statusText || '';
				throw new Error(`HTTP ${response.status}${message ? `: ${message}` : ''}`);
			}
			if (!body) throw new Error('ответ не JSON');
			return body;
		} catch (error) {
			lastError = error;
			if (attempt < 2) await sleep(1500);
		}
	}
	throw lastError;
}

async function probe(url) {
	const response = await fetch(url, {
		method: 'GET',
		redirect: 'manual',
		headers: {
			Accept: 'text/html',
			'User-Agent': 'FirePacks-timeweb-price-monitor/1.0',
		},
		signal: AbortSignal.timeout(15000),
	});
	return {
		status: response.status,
		location: response.headers.get('location'),
	};
}

function formatMsk(iso) {
	const date = iso ? new Date(iso) : new Date();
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
	return `${Number(value).toLocaleString('ru-RU')} ₽`;
}

function gigabytes(megabytes) {
	return Number((megabytes / 1024).toFixed(2)).toLocaleString('ru-RU');
}

function locationLabel(location) {
	return LOCATIONS[location] || location;
}

function diskLabel(type) {
	const value = String(type || '').toLowerCase();
	if (value === 'nvme') return 'NVMe';
	if (value === 'ssd') return 'SSD';
	if (value === 'hdd') return 'HDD';
	return String(type || '').toUpperCase();
}

function spec(preset) {
	return `${preset.cpu} vCPU / ${gigabytes(preset.ram)} ГБ / ${gigabytes(preset.disk)} ГБ ${diskLabel(preset.diskType)}`;
}

function isCheap(preset) {
	return String(preset.location).startsWith('ru-')
		&& preset.cpu >= 1
		&& preset.ram >= 1024
		&& preset.disk >= 15360
		&& preset.price <= MAX_PRESET_PRICE;
}

function normalizePreset(preset) {
	return {
		id: preset.id,
		location: preset.location,
		name: preset.description_short || preset.description || `#${preset.id}`,
		cpu: preset.cpu,
		ram: preset.ram,
		disk: preset.disk,
		diskType: preset.disk_type || 'nvme',
		price: preset.price,
		bandwidth: preset.bandwidth,
		isDedicatedCpu: Boolean(preset.is_dedicated_cpu),
		tags: [...(preset.tags || [])].sort(),
	};
}

function configuratorPrice(configurator, cpu = 1, ram = 1024, disk = 15360) {
	const requirements = configurator.requirements || {};
	if (requirements.cpu_min != null && cpu < requirements.cpu_min) return null;
	if (requirements.cpu_max != null && cpu > requirements.cpu_max) return null;
	if (requirements.ram_min != null && ram < requirements.ram_min) return null;
	if (requirements.ram_max != null && ram > requirements.ram_max) return null;
	if (requirements.disk_min != null && disk < requirements.disk_min) return null;
	if (requirements.disk_max != null && disk > requirements.disk_max) return null;

	const prices = configurator.prices || {};
	const price = cpu * (prices.cpu || 0)
		+ (ram / 1024) * (prices.ram || 0)
		+ (disk / 1024) * (prices.disk || 0);
	return Math.round(price);
}

function normalizeConfigurator(configurator) {
	return {
		id: configurator.id,
		location: configurator.location,
		diskType: configurator.disk_type || 'nvme',
		tags: [...(configurator.tags || [])].sort(),
		prices: configurator.prices || {},
		requirements: configurator.requirements || {},
		price1: configuratorPrice(configurator),
	};
}

async function checkAvailability() {
	const availability = { catalogOk: false, checkedAt: new Date().toISOString(), zones: {}, orderPage: null };

	try {
		// Параметр t обходит десятиминутный кэш CDN: проверка раз в день, свежесть важнее.
		const resources = await getJson(`${CATALOG_RESOURCES}?t=${Date.now()}`, { timeout: 15000 });
		const list = Array.isArray(resources) ? resources : [];
		availability.catalogOk = true;

		for (const [location, label, groupName] of [
			['ru-4', 'Екатеринбург', 'ekb_nvme'],
			['ru-5', 'Казань', 'kzn_nvme'],
		]) {
			const zone = list.find(item => item.location === location);
			const groups = zone?.preset_groups || [];
			const group = groups.find(item => item.name === groupName) || null;
			// Так же, как на сайте Timeweb: группа считается доступной, если в зоне
			// разрешены ноды хотя бы с одним режимом сети.
			const nodesAllowed = groups.some(item => item.is_allowed_nodes_with_ovn || item.is_allowed_nodes_without_ovn);

			availability.zones[location] = {
				label,
				zoneFound: Boolean(zone),
				presetGroup: groupName,
				presetGroupFound: Boolean(group),
				nodesAllowed,
				withOvn: Boolean(group?.is_allowed_nodes_with_ovn),
				withoutOvn: Boolean(group?.is_allowed_nodes_without_ovn),
				withBgp: Boolean(group?.is_allowed_nodes_with_bgp),
				status: !zone
					? 'зона не найдена в публичном каталоге'
					: nodesAllowed
						? 'каталог: ноды доступны'
						: 'каталог: зона есть, свободных нод по публичному признаку нет (возможен no_free_node)',
			};
		}
	} catch (error) {
		availability.catalogError = error.message;
		for (const [location, label] of [['ru-4', 'Екатеринбург'], ['ru-5', 'Казань']]) {
			availability.zones[location] = {
				label,
				zoneFound: false,
				nodesAllowed: null,
				status: `публичный каталог недоступен: ${error.message}`,
			};
		}
	}

	try {
		const page = await probe(ORDER_PAGE);
		availability.orderPage = {
			status: page.status,
			location: page.location,
			requiresLogin: page.status >= 300 && page.status < 400 && /login/i.test(page.location || ''),
		};
	} catch (error) {
		availability.orderPage = { error: error.message };
	}

	return availability;
}

function configuratorSummary(configurators) {
	const nvme = configurators.filter(item => item.diskType === 'nvme' && item.price1 != null);
	const minRuNvme = nvme.length
		? nvme.reduce((min, item) => (item.price1 < min.price ? item : min), nvme[0])
		: null;
	const prodRu2 = nvme.find(item => item.location === 'ru-2') || null;

	return {
		minRuNvme: minRuNvme ? {
			price: minRuNvme.price1,
			locations: [...new Set(nvme.filter(item => item.price1 === minRuNvme.price1).map(item => item.location))],
		} : null,
		prodRu2: prodRu2 ? { id: prodRu2.id, price: prodRu2.price1 } : null,
	};
}

function diffSnapshots(previous, current) {
	const changes = {
		firstRun: !previous,
		newPresets: [],
		removedPresets: [],
		priceChanges: [],
		tagChanges: [],
		configuratorChanges: [],
		availabilityChanges: [],
	};
	if (!previous) return changes;

	const previousById = new Map((previous.presets || []).map(preset => [preset.id, preset]));
	const currentIds = new Set((current.presets || []).map(preset => preset.id));

	for (const preset of current.presets) {
		const old = previousById.get(preset.id);
		if (!old) {
			if (isCheap(preset)) changes.newPresets.push(preset);
			continue;
		}
		if (old.price !== preset.price) {
			changes.priceChanges.push({ ...preset, oldPrice: old.price });
		}
		const oldTags = new Set(old.tags || []);
		const addedTags = (preset.tags || []).filter(tag => !oldTags.has(tag) && DISCOUNT_TAG.test(tag));
		if (addedTags.length && (isCheap(preset) || preset.id === CURRENT_PRESET_ID)) {
			changes.tagChanges.push({ ...preset, addedTags });
		}
	}

	for (const preset of previous.presets || []) {
		if (!currentIds.has(preset.id) && isCheap(preset)) changes.removedPresets.push(preset);
	}

	const previousConfigurators = new Map((previous.configurators || []).map(item => [item.id, item]));
	for (const configurator of current.configurators) {
		const old = previousConfigurators.get(configurator.id);
		if (old && old.price1 != null && configurator.price1 != null && old.price1 !== configurator.price1) {
			changes.configuratorChanges.push({
				id: configurator.id,
				location: configurator.location,
				diskType: configurator.diskType,
				from: old.price1,
				to: configurator.price1,
			});
		}
	}

	for (const location of ['ru-4', 'ru-5']) {
		const old = previous.availability?.zones?.[location];
		const next = current.availability?.zones?.[location];
		if (old && next && old.status !== next.status) {
			changes.availabilityChanges.push({ location, from: old.status, to: next.status });
		}
	}

	return changes;
}

function printSummary(snapshot, changes) {
	const lines = [];
	const cheap = snapshot.presets
		.filter(isCheap)
		.sort((a, b) => a.price - b.price || a.id - b.id);

	lines.push('Timeweb Cloud · мониторинг дешёвых RU VPS');
	lines.push(`Проверка: ${formatMsk(snapshot.checkedAt)}`);
	lines.push('');

	lines.push(`Топ-${Math.min(6, cheap.length)} RU-тарифов (сервер до ${money(MAX_PRESET_PRICE)}, RAM ≥ 1 ГБ, диск ≥ 15 ГБ):`);
	if (!cheap.length) {
		lines.push('- подходящих тарифов сейчас нет');
	} else {
		cheap.slice(0, 6).forEach((preset, index) => {
			const total = preset.price + IPV4_PRICE;
			const saving = CURRENT_TOTAL - total;
			const budget = preset.price > BUDGET_PRESET_PRICE ? ' · выше бюджета 800 ₽' : '';
			lines.push(`${index + 1}. ${preset.id} · ${locationLabel(preset.location)} · ${spec(preset)} · ${money(preset.price)} + IPv4 ${money(IPV4_PRICE)} = ${money(total)}/мес · экономия ${money(saving)}${budget}`);
		});
	}

	const current = snapshot.current;
	lines.push('');
	if (current) {
		const total = current.price + IPV4_PRICE;
		lines.push(`Текущий тариф 4237: ${current.name} · ${locationLabel(current.location)} · ${spec(current)} · ${money(current.price)} + IPv4 ${money(IPV4_PRICE)} = ${money(total)}/мес.`);
	} else {
		lines.push('Текущий тариф 4237 в списке пресетов не найден.');
	}

	const minConfigurator = snapshot.configuratorSummary.minRuNvme;
	const prodConfigurator = snapshot.configuratorSummary.prodRu2;
	if (minConfigurator && prodConfigurator) {
		const locations = minConfigurator.locations.map(locationLabel).join(', ');
		lines.push(`Конфигуратор 1 vCPU / 1 ГБ / 15 ГБ NVMe: минимум по RU — ${money(minConfigurator.price)} (${locations}); в ru-2, как у прода, — ${money(prodConfigurator.price)}.`);
		if (minConfigurator.price < 1180) {
			lines.push('⚠ Минимальный RU-конфигуратор подешевел ниже 1 180 ₽/мес — стоит посчитать переезд/смену тарифа.');
		}
	} else if (minConfigurator) {
		const locations = minConfigurator.locations.map(locationLabel).join(', ');
		lines.push(`Конфигуратор 1 vCPU / 1 ГБ / 15 ГБ NVMe: минимум по RU — ${money(minConfigurator.price)} (${locations}); в ru-2 сейчас не предлагается.`);
		if (minConfigurator.price < 1180) {
			lines.push('⚠ Минимальный RU-конфигуратор подешевел ниже 1 180 ₽/мес — стоит посчитать переезд/смену тарифа.');
		}
	} else {
		lines.push('Конфигуратор 1 vCPU / 1 ГБ / 15 ГБ NVMe сейчас недоступен.');
	}

	lines.push('');
	lines.push('Изменения с прошлого запуска:');
	if (changes.firstRun) {
		lines.push('- первый запуск, сохранён снимок для сравнения');
	} else {
		lines.push(`- снимок от ${formatMsk(snapshot.previousCheckedAt)}`);
		const changeLines = [];

		for (const preset of changes.newPresets.slice(0, 5)) {
			changeLines.push(`+ новый дешёвый тариф: ${preset.id} · ${locationLabel(preset.location)} · ${spec(preset)} · ${money(preset.price)}`);
		}
		if (changes.newPresets.length > 5) {
			changeLines.push(`+ ещё ${changes.newPresets.length - 5} новых дешёвых тарифов`);
		}

		const relevantPriceChanges = changes.priceChanges
			.filter(item => item.id === CURRENT_PRESET_ID || item.price <= MAX_PRESET_PRICE || item.oldPrice <= MAX_PRESET_PRICE)
			.sort((a, b) => (a.id === CURRENT_PRESET_ID ? -1 : b.id === CURRENT_PRESET_ID ? 1 : a.price - b.price));
		for (const preset of relevantPriceChanges.slice(0, 8)) {
			const delta = preset.price - preset.oldPrice;
			const sign = delta > 0 ? '+' : '';
			changeLines.push(`${preset.id} · ${locationLabel(preset.location)}: ${money(preset.oldPrice)} → ${money(preset.price)} (${sign}${delta.toLocaleString('ru-RU')} ₽)`);
		}
		const otherPriceChanges = changes.priceChanges.length - relevantPriceChanges.length;
		if (otherPriceChanges > 0) {
			changeLines.push(`ещё изменились цены у ${otherPriceChanges} тарифов вне бюджета`);
		}

		for (const preset of changes.tagChanges.slice(0, 5)) {
			changeLines.push(`${preset.id} · ${locationLabel(preset.location)}: новые теги скидок — ${preset.addedTags.join(', ')}`);
		}
		for (const preset of changes.removedPresets.slice(0, 5)) {
			changeLines.push(`− тариф ${preset.id} · ${locationLabel(preset.location)} больше не в списке`);
		}
		for (const configurator of changes.configuratorChanges.slice(0, 5)) {
			changeLines.push(`конфигуратор ${configurator.location} (id ${configurator.id}, ${configurator.diskType}): ${money(configurator.from)} → ${money(configurator.to)}`);
		}
		for (const change of changes.availabilityChanges) {
			changeLines.push(`${change.location}: «${change.from}» → «${change.to}»`);
		}

		if (!changeLines.length) {
			lines.push('- без изменений');
		} else {
			for (const line of changeLines) lines.push(`- ${line}`);
		}
	}

	lines.push('');
	lines.push('Доступность ru-4 / ru-5 (публичный каталог):');
	for (const location of ['ru-4', 'ru-5']) {
		const zone = snapshot.availability?.zones?.[location];
		lines.push(`- ${location} ${zone?.label || ''}: ${zone?.status || 'нет данных'}`.replace(/\s+:/, ':'));
	}
	if (snapshot.availability?.orderPage?.requiresLogin) {
		lines.push('- страница создания сервера требует входа; фактическое наличие нод API без POST не отдаёт, поэтому выше — оценка по публичному каталогу.');
	} else if (snapshot.availability?.orderPage?.status) {
		lines.push(`- страница создания сервера ответила HTTP ${snapshot.availability.orderPage.status}; фактическое наличие нод проверяется только при заказе.`);
	}

	console.log(lines.join('\n'));
}

async function main() {
	const token = await readToken();
	const [presetsBody, configuratorsBody] = await Promise.all([
		getJson(`${API}/presets/servers`, { token }),
		getJson(`${API}/configurator/servers`, { token }),
	]);

	const presets = (presetsBody.server_presets || [])
		.filter(preset => String(preset.location).startsWith('ru-'))
		.map(normalizePreset)
		.sort((a, b) => a.id - b.id);
	if (!presets.length) throw new Error('API не вернул RU-пресеты');

	const configurators = (configuratorsBody.server_configurators || [])
		.filter(configurator => String(configurator.location).startsWith('ru-'))
		.map(normalizeConfigurator)
		.sort((a, b) => a.id - b.id);

	const availability = await checkAvailability();
	const checkedAt = new Date().toISOString();
	const current = presets.find(preset => preset.id === CURRENT_PRESET_ID) || null;

	let previous = null;
	try {
		previous = JSON.parse(await readFile(snapshotPath, 'utf8'));
	} catch {
		previous = null;
	}

	const snapshot = {
		version: 1,
		checkedAt,
		checkedAtMsk: formatMsk(checkedAt),
		previousCheckedAt: previous?.checkedAt || null,
		params: {
			ipv4Price: IPV4_PRICE,
			currentPresetId: CURRENT_PRESET_ID,
			currentTotal: CURRENT_TOTAL,
			maxPresetPrice: MAX_PRESET_PRICE,
			budgetPresetPrice: BUDGET_PRESET_PRICE,
		},
		presets,
		cheapIds: presets.filter(isCheap).sort((a, b) => a.price - b.price || a.id - b.id).map(preset => preset.id),
		current,
		configurators,
		configuratorSummary: configuratorSummary(configurators),
		availability,
	};

	printSummary(snapshot, diffSnapshots(previous, snapshot));

	await mkdir(path.dirname(snapshotPath), { recursive: true });
	const temporaryPath = `${snapshotPath}.tmp`;
	await writeFile(temporaryPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
	await rename(temporaryPath, snapshotPath);
}

main().catch(error => {
	console.error(`Мониторинг не выполнен: ${error.message}`);
	process.exitCode = 1;
});
