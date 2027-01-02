// Жёсткий отсев шума для Rutube ДО сканирования кадров:
//   - телепередача НТВ «Своя игра» (на Rutube сотни перезаливов с датами, сезонами
//     и фамилиями игроков без слова «НТВ», чаще всего длиной 37–45 минут);
//   - размытая морфология поиска Rutube (возвращает Roblox/PUBG/Sigma на «сигейм»);
//   - автоперезаливы-пустышки и гайды по SIQuester.

import { isSvoyakShow, SIGAME_TITLE_RE } from '../twitch/plan.js';
import { hasSigameInMetadata, isSoftSigameTitle } from '../video/soft-filter.js';
import { RUTUBE_MIN_LENGTH_S } from './api.js';

const STRICT_SIGAME_RE = /\bsi\s*-?\s*game|(?:си)?си\s*-?\s*(?:г[еэ]йм|гам[еа])|сиш(?:еч)?к[ауеиой]|(?<![а-яё])пак(?:ом|е|у|а|и|ов)?(?![а-яё])|солянк[ауеиой]|twitch|твич|стрим/i;

const NTV_EXPLICIT_RE = /(?<![а-яёa-z0-9])нтв(?![а-яёa-z0-9])|\bntv\b|(?<![а-яё])(?:выпуск|эфир)\s+от(?![а-яё])|своя\s+игра\s+от\s+\d|(?<![а-яё])новый\s+выпуск(?![а-яё])|телепередача|телеигра|игровой\s+стол\s+нтв|кулешов/i;
const NTV_TOURNAMENT_RE = /четвертьфинал|полуфинал|1\/4\s+финала|1\/2\s+финала|кубок\s+вызова|золотая\s+десятка|золотой\s+фонд|автомобильный\s+кубок|юбилейные\s+игры|командный\s+турнир|суперфинал|(?:летний|осенний|зимний|весенний)\s+сезон|вассерман|друзь|эдигер|либер(?![а-яё])|успанов|белкин|паевский|карлинский|хашимов|друзя|своя\s+игра\s+\d+\s+сезон/i;
const NTV_DATE_TITLE_RE = /своя\s+игра.*(?:\b\d{1,2}[./-]\d{1,2}[./-](?:199\d|20[012]\d)\b|\b(?:199\d|200\d|201[0-7])\b|\b\d{1,2}\s+(?:январ|феврал|март|апрел|ма[йя]|июн|июл|август|сентябр|октябр|ноябр|декабр)[а-яё]*\s+(?:199\d|20[012]\d)\b)/i;
const NTV_DATE_PREFIX_RE = /\b\d{1,2}[./-]\d{1,2}[./-](?:199\d|20[012]\d)\b.*своя\s+игра/i;

const BLOCKED_CHANNEL_RE = /^(?:нтв|ntv|телеканал\s+нтв|своя\s+игра\s*[-—|]?\s*нтв|телеигра\s+своя\s+игра|полный\s+модерн|архив\s+передач|советское\s+телевидение|тв\s+архив|передачи\s+нтв)$/i;
const STUDIO_SHOW_RE = /шоу\s+не\s+своя\s+игра/i;
const PUBG_SOLO_RE = /\bpubg(?:m|mobile\w*)?\b|пабг\s*мобайл/i;
const ROBLOX_RE = /\broblox\b|роблокс/i;
const STALKER_RE = /народная\s+солянка|\bs\.?t\.?a\.?l\.?k\.?e\.?r\.?\b|сталкер.*солянк/i;
const GUIDE_TITLE_RE = /как\s+(?:создать|сделать|написать|собрать|скачать)\s+(?:свой\s+)?пак|гайд.*(?:sigame|сигейм|си\s*гейм)|(?:sigame|сигейм|си\s*гейм).*гайд|how\s+to\s+(?:create|make).*sigame|siquester|siq\s*editor|туториал.*(?:sigame|пак)/i;
const SIGMA_NOISE_RE = /\bsigma\b|сигма/i;

/**
 * Проверить, нужно ли отбросить видео Rutube до снятия кадров.
 *
 * @param {object} video нормализованный объект из src/rutube/api.js
 * @param {{ requireTitleMatch?: boolean, allowSoftTitle?: boolean, minLength?: number }} [opts]
 * @returns {{ skip: boolean, reason?: string }}
 */
export function shouldSkipRutubeVideo(video, {
	requireTitleMatch = true,
	allowSoftTitle = false,
	minLength = RUTUBE_MIN_LENGTH_S,
} = {}) {
	if (!video) return { skip: true, reason: 'нет данных видео' };
	if (video.isDeleted) return { skip: true, reason: 'видео удалено' };
	if (video.isLive) return { skip: true, reason: 'прямой эфир / анонс' };
	if (video.restricted) return { skip: true, reason: 'закрытое / 18+ видео' };
	if (!video.length || video.length < minLength) {
		return { skip: true, reason: minLength < RUTUBE_MIN_LENGTH_S ? 'короче 10 мин' : 'короче 15 мин' };
	}

	const title = String(video.title || '');
	const ch = String(video.channelTitle || '').trim();
	const strictSigame = STRICT_SIGAME_RE.test(title);

	if (ch && BLOCKED_CHANNEL_RE.test(ch)) return { skip: true, reason: 'стоп-канал (НТВ / ТВ)' };
	if (NTV_EXPLICIT_RE.test(title)) return { skip: true, reason: 'телепередача НТВ' };
	if (!strictSigame && NTV_TOURNAMENT_RE.test(title)) return { skip: true, reason: 'телетурнир НТВ' };
	if (!strictSigame && (NTV_DATE_TITLE_RE.test(title) || NTV_DATE_PREFIX_RE.test(title))) {
		return { skip: true, reason: 'архив телепередачи НТВ (дата)' };
	}
	if (STUDIO_SHOW_RE.test(title)) return { skip: true, reason: 'студийное шоу' };
	if (!strictSigame && (PUBG_SOLO_RE.test(title) || ROBLOX_RE.test(title))) {
		return { skip: true, reason: 'PUBG / Roblox / не SIGame' };
	}
	if (STALKER_RE.test(title)) return { skip: true, reason: 'STALKER Солянка' };
	if (GUIDE_TITLE_RE.test(title)) return { skip: true, reason: 'гайд / туториал' };
	if (SIGMA_NOISE_RE.test(title) && !SIGAME_TITLE_RE.test(title)) return { skip: true, reason: 'шум Sigma' };
	if (isSvoyakShow({ title, game: '' })) return { skip: true, reason: 'шоу / геймдев / спам' };

	if (requireTitleMatch && !SIGAME_TITLE_RE.test(title)) {
		if (hasSigameInMetadata(video)) return { skip: false };
		if (allowSoftTitle && isSoftSigameTitle(title)) return { skip: false };
		return { skip: true, reason: 'в названии нет SIGame' };
	}
	return { skip: false };
}
