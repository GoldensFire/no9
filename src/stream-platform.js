// Площадки записей стримов и видео: однозначное определение по префиксу vod_id
// в pack_streams и общие свойства площадок (архивная дата публикации против
// точного времени эфира, срок жизни записей, формат идентификатора канала).
//
// Общий модуль для Node-сканеров и Worker (cf/src/**): ничего Node-специфичного
// (node:fs и т. д.) сюда тащить нельзя.

/** Все поддерживаемые площадки записей. */
export const STREAM_PLATFORMS = ['twitch', 'youtube', 'vklive', 'vkvideo', 'rutube'];

/** Префиксы vod_id в pack_streams (у Twitch префикса нет — голые цифры). */
export const PLATFORM_PREFIX = {
	twitch: '',
	youtube: 'yt:',
	vklive: 'vkl:',
	vkvideo: 'vk:',
	rutube: 'rt:',
};

/**
 * Определить площадку по vod_id из pack_streams.
 *
 * @param {string|number|null|undefined} vodId
 * @returns {'twitch'|'youtube'|'vklive'|'vkvideo'|'rutube'}
 */
export function streamPlatformOf(vodId) {
	const s = String(vodId || '');
	if (s.startsWith('yt:')) return 'youtube';
	if (s.startsWith('vkl:')) return 'vklive';
	if (s.startsWith('vk:')) return 'vkvideo';
	if (s.startsWith('rt:')) return 'rutube';
	return 'twitch';
}

/** Убрать префикс площадки из vod_id. */
export function stripPlatformPrefix(vodId) {
	const s = String(vodId || '');
	const idx = s.indexOf(':');
	return idx > 0 ? s.slice(idx + 1) : s;
}

/**
 * Архивная ли площадка (известна только дата загрузки, а не точное время эфира):
 * при склейке одного стола (sameTable / linkGames) используется окно ±14 дней
 * вместо строгого перекрытия времени.
 */
export function isArchivePlatform(platform) {
	return platform === 'youtube' || platform === 'vkvideo' || platform === 'rutube';
}

/**
 * Быстро сгорающая ли площадка (Twitch хранит VOD 7–60 дней): только на ней
 * старые записи отсекаются порогом NOTIFY_MAX_AGE при звонке автору.
 */
export function isEphemeralPlatform(platform) {
	return platform === 'twitch';
}

/**
 * Идентификатор канала технический (YouTube UC..., числовой owner_id VK Видео
 * или author_id Rutube) — его бессмысленно искать на экране игры в loginSeen().
 */
export function isOpaqueChannelId(channel) {
	const s = String(channel || '').trim();
	return /^UC[\w-]{20,}$/.test(s) || /^-?\d+$/.test(s);
}
