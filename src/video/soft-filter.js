// Мягкие сигналы SIGame для подтверждённых каналов (YouTube, VK Видео, Rutube):
//   - проверка description и tags (даже при нейтральном заголовке вроде «Стрим 25.12»);
//   - мягкий фильтр заголовка для каналов с доказанной отдачей (withPacks >= 2 или Twitch-мост),
//     прогоняемых на бесплатном HLS / локальном OCR;
//   - сниженный порог длительности (10 мин вместо 15 мин) для подтверждённых каналов и плейлистов.
//
// Без Node-специфичного кода.

import { isSvoyakShow, SIGAME_TITLE_RE } from '../twitch/plan.js';

/** Сниженный порог длительности (10 мин) для подтверждённых каналов и плейлистов. */
export const MIN_CONFIRMED_LENGTH_S = 600;

const SIGAME_LINK_RE = /(?:firepacks\.net|vk\.com\/topic-135725718|vladimirkhil\.com|siquester)/i;
const STRICT_SIGAME_META_RE = /\bsi\s*-?\s*game|(?:си|со)?си\s*-?\s*(?:г[еэ]йм|гам[еа])|си[шж](?:еч)?к[ауеиой]|firepacks\.net|topic-135725718|vladimirkhil/i;
const NTV_META_RE = /(?<![а-яёa-z0-9])нтв(?![а-яёa-z0-9])|\bntv\b|телепередача|телеигра|кулешов|игровой\s+стол\s+нтв/i;

/**
 * Мягкие маркеры в заголовке ролика на подтверждённом SIGame-канале
 * (используются для бесплатного HLS / локального OCR, где ранний выход на шуме стоит ~5 с).
 */
export const SOFT_CHANNEL_TITLE_RE = /(?<![а-яёa-z0-9])(?:пак(?:ом|е|у|а|и|ов)?|музпак\S*|анимепак\S*|кинопак\S*|игропак\S*|мемопак\S*|солянк[ауеиой]|викторин[ауеыой]|квиз(?:а|у|е|ом|ы)?|запись\s+стрима|записи\s+стримов|вод(?:ы|ов)?|\bvods?\b|стрим\s+(?:от\s+\d+|\d{1,2}[./-]\d{1,2}))(?![а-яёa-z0-9])/i;

/** Высокосигнальные паковые маркеры (безопасны на паковых каналах даже в облачном Gemini-режиме). */
export const STRONG_PACK_TITLE_RE = /(?<![а-яёa-z0-9])(?:музпак\S*|анимепак\S*|кинопак\S*|игропак\S*|мемопак\S*|солянк[ауеиой])(?![а-яёa-z0-9])/i;

/** Мягкий фильтр названий плейлистов на подтверждённом YouTube-канале. */
export const CHANNEL_PLAYLIST_SOFT_RE = /(?<![а-яёa-z0-9])(?:пак(?:и|ов|а)?|стрим(?:ы|ов|а)?|запис(?:и|ей|ь)|вод(?:ы|ов)?|\bvods?\b|архив\S*|солянк\S*|викторин\S*|квиз\S*)(?![а-яёa-z0-9])/i;

/**
 * Проверить описание и теги видео на явное упоминание SIGame / Своей игры / FirePacks.
 * Отсекает случаи, когда в описании явно речь про телепередачу НТВ или геймдев.
 *
 * @param {{ title?: string, description?: string, tags?: string[] }} video
 * @returns {boolean}
 */
export function hasSigameInMetadata(video) {
	if (!video) return false;
	const desc = String(video.description || '');
	if (desc) {
		const hasStrict = STRICT_SIGAME_META_RE.test(desc);
		if (hasStrict || (SIGAME_TITLE_RE.test(desc) && !NTV_META_RE.test(desc) && !isSvoyakShow({ title: desc.slice(0, 600), game: '' }))) {
			return true;
		}
		if (SIGAME_LINK_RE.test(desc) && !/siquester/i.test(desc)) {
			return true;
		}
	}
	const tags = Array.isArray(video.tags) ? video.tags : [];
	if (tags.length) {
		const joined = tags.join(' ');
		if (!NTV_META_RE.test(joined) && tags.some(t => SIGAME_TITLE_RE.test(String(t || '')))) {
			return true;
		}
	}
	return false;
}

/** Совпадает ли заголовок с мягкими маркерами SIGame-канала. */
export function isSoftSigameTitle(title) {
	return SOFT_CHANNEL_TITLE_RE.test(String(title || ''));
}

/** Совпадает ли заголовок с высокосигнальными паковыми маркерами. */
export function isStrongPackTitle(title) {
	return STRONG_PACK_TITLE_RE.test(String(title || ''));
}
