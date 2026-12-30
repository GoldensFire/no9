// Единый каталог скинов, коллекций, GPU-анимаций и пресетов виньетки паков.
// Общее с Worker и сборкой: никаких node:*-импортов (см. AGENTS.md).

export const SKIN_COLLECTIONS = {
	newyear: {
		id: 'newyear',
		name: 'Новогодний конкурс',
		defaultSkin: 'ny-p6',
		tier: 'contest', // 'contest' | 'default' | 'grant'
	},
	classic: {
		id: 'classic',
		name: 'Базовые скины',
		defaultSkin: 'cl-carbon',
		tier: 'default',
	},
};

export const PACK_SKINS = {
	'ny-p1': {
		id: 'ny-p1',
		css: 'ny-p1',
		collection: 'newyear',
		tier: 'contest',
		name: 'Снежинки (индиго)',
		defaultAnim: 'a1',
		icon: 'snowflake',
		tile: 'ny-p1.avif',
		tileLight: 'ny-p1-light.avif',
		swatch: ['#0b1422', '#7dd3fc', '#a7f3d0'],
		swatchLight: ['#d6ecfd', '#0284c7', '#075985'],
	},
	'ny-p2': {
		id: 'ny-p2',
		css: 'ny-p2',
		collection: 'newyear',
		tier: 'contest',
		name: 'Ёлочки и хвоя',
		defaultAnim: 'a2',
		icon: 'pine',
		tile: 'ny-p2.avif',
		tileLight: 'ny-p2-light.avif',
		swatch: ['#0e1c1f', '#5eead4', '#fecdd3'],
		swatchLight: ['#d6f2e8', '#0f766e', '#115e59'],
	},
	'ny-p3': {
		id: 'ny-p3',
		css: 'ny-p3',
		collection: 'newyear',
		tier: 'contest',
		name: 'Игрушки и подарки',
		defaultAnim: 'a4',
		icon: 'gift',
		tile: 'ny-p3.avif',
		tileLight: 'ny-p3-light.avif',
		swatch: ['#150e22', '#fb7185', '#dbeafe'],
		swatchLight: ['#ecdffb', '#db2777', '#86198f'],
	},
	'ny-p4': {
		id: 'ny-p4',
		css: 'ny-p4',
		collection: 'newyear',
		tier: 'contest',
		name: 'Неоновый салют',
		defaultAnim: 'a3',
		icon: 'sparkle',
		tile: 'ny-p4.avif',
		tileLight: 'ny-p4-light.avif',
		swatch: ['#0b0f24', '#60a5fa', '#f9a8d4'],
		swatchLight: ['#dee6fe', '#2563eb', '#9d174d'],
	},
	'ny-p5': {
		id: 'ny-p5',
		css: 'ny-p5',
		collection: 'newyear',
		tier: 'contest',
		name: 'Вязаный свитер',
		defaultAnim: 'a1',
		icon: 'snowflake',
		tile: 'ny-p5.avif',
		tileLight: 'ny-p5-light.avif',
		swatch: ['#0e1826', '#7dd3fc', '#fda4af'],
		swatchLight: ['#f6ebda', '#1d4ed8', '#9f1239'],
	},
	'ny-p6': {
		id: 'ny-p6',
		css: 'ny-p6',
		collection: 'newyear',
		tier: 'contest',
		name: 'Пряники и корица',
		defaultAnim: 'a5',
		icon: 'cookie',
		tile: 'ny-p6.avif',
		tileLight: 'ny-p6-light.avif',
		swatch: ['#1a110d', '#fb923c', '#fed7aa'],
		swatchLight: ['#f9e6ce', '#c2410c', '#7c2d12'],
	},
	'ny-p7': {
		id: 'ny-p7',
		css: 'ny-p7',
		collection: 'newyear',
		tier: 'contest',
		name: 'Мандарины и хвоя',
		defaultAnim: 'a1',
		icon: 'pine',
		tile: 'ny-p7.avif',
		tileLight: 'ny-p7-light.avif',
		swatch: ['#0b1d18', '#fb923c', '#a7f3d0'],
		swatchLight: ['#d7f3e5', '#ea580c', '#065f46'],
	},
	'ny-p8': {
		id: 'ny-p8',
		css: 'ny-p8',
		collection: 'newyear',
		tier: 'contest',
		name: 'Новогодняя гирлянда',
		defaultAnim: 'a6',
		icon: 'bulb',
		tile: 'ny-p8.avif',
		tileLight: 'ny-p8-light.avif',
		swatch: ['#0c1222', '#38bdf8', '#6ee7b7'],
		swatchLight: ['#dce9fe', '#0284c7', '#065f46'],
	},
	'ny-p9': {
		id: 'ny-p9',
		css: 'ny-p9',
		collection: 'newyear',
		tier: 'contest',
		name: 'Морозные узоры',
		defaultAnim: 'a4',
		icon: 'snowflake',
		tile: 'ny-p9.avif',
		tileLight: 'ny-p9-light.avif',
		swatch: ['#0a1422', '#67e8f9', '#e0f2fe'],
		swatchLight: ['#d0eefc', '#0891b2', '#155e75'],
	},
	'ny-p10': {
		id: 'ny-p10',
		css: 'ny-p10',
		collection: 'newyear',
		tier: 'contest',
		name: 'Карамель и конфетти',
		defaultAnim: 'a2',
		icon: 'gift',
		tile: 'ny-p10.avif',
		tileLight: 'ny-p10-light.avif',
		swatch: ['#1d0d1b', '#f43f5e', '#ffe4e6'],
		swatchLight: ['#fcdfea', '#e11d48', '#881337'],
	},
	'ny-p11': {
		id: 'ny-p11',
		css: 'ny-p11',
		collection: 'newyear',
		tier: 'contest',
		name: 'Зимнее сияние',
		defaultAnim: 'a7',
		icon: 'sparkle',
		tile: 'ny-p11.avif',
		tileLight: 'ny-p11-light.avif',
		swatch: ['#0a1424', '#34d399', '#c4b5fd'],
		swatchLight: ['#d3f2f3', '#059669', '#5b21b6'],
	},
	// Базовые сдержанные скины (Этап 2: tier = 'default', включаются рубильником defaultSkinsEnabled).
	// Геометрические микро-SVG-паттерны в web/pack-skins.css — 0 внешних файлов,
	// без конкурсного бейджа и со спокойными анимациями.
	'cl-carbon': {
		id: 'cl-carbon',
		css: 'cl-carbon',
		collection: 'classic',
		tier: 'default',
		name: 'Тёмный карбон',
		defaultAnim: 'none',
		icon: 'layers',
		tile: '',
		tileLight: '',
		swatch: ['#12161f', '#60a5fa', '#94a3b8'],
		swatchLight: ['#e5eaf3', '#2563eb', '#475569'],
	},
	'cl-grid': {
		id: 'cl-grid',
		css: 'cl-grid',
		collection: 'classic',
		tier: 'default',
		name: 'Неоновая сетка',
		defaultAnim: 'a4',
		icon: 'sparkle',
		tile: '',
		tileLight: '',
		swatch: ['#0e1526', '#38bdf8', '#818cf8'],
		swatchLight: ['#e3eefc', '#0284c7', '#4f46e5'],
	},
	'cl-stardust': {
		id: 'cl-stardust',
		css: 'cl-stardust',
		collection: 'classic',
		tier: 'default',
		name: 'Звёздная пыль',
		defaultAnim: 'a2',
		icon: 'sparkle',
		tile: '',
		tileLight: '',
		swatch: ['#131224', '#a78bfa', '#93c5fd'],
		swatchLight: ['#ece8fb', '#7c3aed', '#2563eb'],
	},
	'cl-paper': {
		id: 'cl-paper',
		css: 'cl-paper',
		collection: 'classic',
		tier: 'default',
		name: 'Тёплый пергамент',
		defaultAnim: 'none',
		icon: 'palette',
		tile: '',
		tileLight: '',
		swatch: ['#1c1712', '#f59e0b', '#fde68a'],
		swatchLight: ['#f5ecdc', '#b45309', '#78350f'],
	},
};

export const PACK_SKIN_IDS = Object.keys(PACK_SKINS);

export const PACK_ANIMS = {
	auto: { id: 'auto', name: 'Как у скина', collections: ['*'] },
	none: { id: 'none', name: 'Без анимации', collections: ['*'] },
	a1: { id: 'a1', name: 'Снегопад', collections: ['newyear'] },
	a2: { id: 'a2', name: 'Дрейф узора', collections: ['*'] },
	a3: { id: 'a3', name: 'Искры салюта', collections: ['*'] },
	a4: { id: 'a4', name: 'Ледяной блик', collections: ['*'] },
	a5: { id: 'a5', name: 'Сахарная пудра', collections: ['*'] },
	a6: { id: 'a6', name: 'Огоньки гирлянды', collections: ['newyear'] },
	a7: { id: 'a7', name: 'Северное сияние', collections: ['*'] },
};

export const PACK_ANIM_IDS = Object.keys(PACK_ANIMS);

export const PACK_VIGNETTES = ['soft', 'std', 'deep'];

export const isValidSkinId = id => typeof id === 'string' && Object.hasOwn(PACK_SKINS, id);
export const isValidAnimId = id => typeof id === 'string' && Object.hasOwn(PACK_ANIMS, id);
export const isValidVignette = v => typeof v === 'string' && PACK_VIGNETTES.includes(v);

/**
 * Разобрать строку skin_group из contest_winners ('newyear', 'newyear,classic', '*' или '').
 *
 * @param {string|string[]|null|undefined} raw
 * @returns {string[]}
 */
export function parseSkinGroup(raw) {
	const list = Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,;]+/);
	const out = [];
	const seen = new Set();

	for (const part of list) {
		const key = String(part ?? '').trim().toLowerCase();
		if (!key || key === 'none' || seen.has(key)) continue;
		if (key === '*' || Object.hasOwn(SKIN_COLLECTIONS, key)) {
			seen.add(key);
			out.push(key);
		}
	}

	return out;
}

/**
 * Итоговая GPU-анимация ('a1'..'a7') для рендера на клиенте, или null при 'none'.
 *
 * @param {string} skinId
 * @param {string} [animMode='auto']
 * @returns {string|null}
 */
export function resolvePackAnim(skinId, animMode = 'auto') {
	const skin = PACK_SKINS[skinId];
	if (!skin) return null;
	if (animMode === 'none') return null;
	const fallback = skin.defaultAnim && skin.defaultAnim !== 'none' && Object.hasOwn(PACK_ANIMS, skin.defaultAnim)
		? skin.defaultAnim
		: null;
	if (!animMode || animMode === 'auto') {
		return fallback;
	}
	return Object.hasOwn(PACK_ANIMS, animMode) ? animMode : fallback;
}

/** Дефолтный скин для заданной группы коллекций (или null, если коллекций нет). */
export function defaultSkinForGroup(skinGroup) {
	const groups = parseSkinGroup(skinGroup);
	if (groups.length === 0) return null;
	if (groups.includes('*')) {
		const first = Object.values(SKIN_COLLECTIONS)[0];
		return first?.defaultSkin ?? PACK_SKIN_IDS[0] ?? null;
	}
	for (const g of groups) {
		const col = SKIN_COLLECTIONS[g];
		if (col?.defaultSkin && isValidSkinId(col.defaultSkin)) {
			return col.defaultSkin;
		}
	}
	return null;
}

/** Список скинов, открытых заданными коллекциями (и опциональными отдельными скинами). */
export function skinsInCollections(collectionIds, extraSkinIds = []) {
	const colSet = new Set(collectionIds);
	const all = colSet.has('*');
	const extraSet = new Set(extraSkinIds);
	const out = [];

	for (const skin of Object.values(PACK_SKINS)) {
		if (all || colSet.has(skin.collection) || extraSet.has(skin.id)) {
			out.push(skin);
		}
	}

	return out;
}

/** Список анимаций, доступных для заданного набора коллекций (с опциональным ограничением для базовых скинов). */
export function animsForCollections(collectionIds, { allowAll = false, allowedIds = null } = {}) {
	const colSet = new Set(collectionIds);
	const all = allowAll || colSet.has('*');
	const limitSet = Array.isArray(allowedIds) && allowedIds.length > 0
		? new Set(['auto', 'none', ...allowedIds])
		: null;
	const out = [];

	for (const anim of Object.values(PACK_ANIMS)) {
		if (limitSet && !limitSet.has(anim.id)) {
			continue;
		}
		if (all || anim.collections.includes('*') || anim.collections.some(c => colSet.has(c))) {
			out.push(anim);
		}
	}

	return out;
}

/** Собрать компактный объект skin для передачи в карточку/баннер. */
export function buildClientSkin(skinId, { animMode = 'auto', vignette = 'std', badge = '' } = {}) {
	const skin = PACK_SKINS[skinId];
	if (!skin) return null;
	const cleanAnim = isValidAnimId(animMode) ? animMode : 'auto';
	const cleanVig = isValidVignette(vignette) ? vignette : 'std';
	const out = {
		id: skin.id,
		anim: resolvePackAnim(skin.id, cleanAnim),
		animMode: cleanAnim,
		vig: cleanVig,
		icon: skin.icon || 'trophy',
	};
	if (badge) {
		out.badge = String(badge);
	}
	return out;
}
