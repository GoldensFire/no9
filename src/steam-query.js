// Разбор админских запросов и параметров отбора по Мастерской Steam.
//
// Общее с Cloudflare Worker: никаких node:-импортов здесь быть не может.

/** Допустимые ступени плагиата для фильтра plagKind. */
export const PLAG_KINDS = new Set(['pack', 'compiled', 'partial', 'trace']);

/** Допустимые режимы фильтра steamDupes. */
export const STEAM_DUPE_MODES = new Set(['1', 'all', 'exact', 'near', 'near_renamed']);

/**
 * Распознаёт в строке поиска ссылку Мастерской Steam, голый publishedfileid
 * или SteamID64 аккаунта (только для админа — см. steam-moderation-plan.md, раздел 4.3).
 *
 * @returns {{kind: 'steam_id' | 'creator_id', value: string} | null}
 */
export function parseSteamQuery(raw) {
	const text = String(raw ?? '').trim();

	if (!text) {
		return null;
	}

	// Ссылка на элемент Мастерской: steamcommunity.com/sharedfiles/filedetails/?id=3635881022
	const fileUrl = /steamcommunity\.com\/(?:sharedfiles|workshop)\/filedetails\/\?(?:[^#\s]*&)?id=(\d{7,15})/i.exec(text);

	if (fileUrl) {
		return { kind: 'steam_id', value: fileUrl[1] };
	}

	// Ссылка на профиль/Мастерскую SteamID64: steamcommunity.com/profiles/76561198150343711/...
	const profileUrl = /steamcommunity\.com\/profiles\/(7656119\d{10})\b/i.exec(text);

	if (profileUrl) {
		return { kind: 'creator_id', value: profileUrl[1] };
	}

	// Голый SteamID64 (17 цифр, начинается на 7656119)
	if (/^7656119\d{10}$/.test(text)) {
		return { kind: 'creator_id', value: text };
	}

	// Голый publishedfileid Мастерской (8–12 цифр)
	if (/^\d{8,12}$/.test(text)) {
		return { kind: 'steam_id', value: text };
	}

	return null;
}

/** Разобрать список ступеней плагиата из параметра plagKind=pack,compiled. */
export function parsePlagKinds(raw) {
	return [...new Set(
		String(raw ?? '')
			.split(',')
			.map(v => v.trim().toLowerCase())
			.filter(v => PLAG_KINDS.has(v)),
	)];
}

/** Нормализовать режим фильтра steamDupes: '', 'all', 'exact', 'near', 'near_renamed'. */
export function parseSteamDupesMode(raw) {
	const value = String(raw ?? '').trim().toLowerCase();

	if (!STEAM_DUPE_MODES.has(value)) {
		return '';
	}

	return value === '1' ? 'all' : value;
}

/** Проверить SteamID64 / числовой creator_id из параметра steamCreator. */
export function parseSteamCreator(raw) {
	const value = String(raw ?? '').trim();

	return /^\d{5,25}$/.test(value) ? value : '';
}
