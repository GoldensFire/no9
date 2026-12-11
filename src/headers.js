// Заголовки безопасности: одни и те же на всё, что сайт отдаёт наружу.
//
// Заведено разбором от 02.09.2026: до него их не было вовсе — ни у статики,
// ни у страниц, которые собирает Worker. Два следствия были разные и оба
// настоящие. Первое: от чужого текста в разметке стерёг один escapeHtml,
// и одна забытая подстановка означала бы исполнение скрипта без всякой помехи.
// Второе: раздел /admin — где бан, мут и снятие пака делаются одним нажатием —
// вставлялся в чужую страницу прозрачной рамкой.
//
// Node-специфичного здесь нет и быть не может: файл читают обе половины —
// и Worker (cf/src/index.js), и сборка статики (scripts/build-web.js).
// Первый — не Node (см. CLAUDE.md). Считать отпечатки здесь поэтому нечем:
// само правило хранит готовый список, а считает и сверяет его сборка.

/**
 * Отпечатки встроенных скриптов — тех, что записаны прямо в вёрстке, а не
 * лежат файлом.
 *
 * Почему они вообще нужны. `script-src 'self'` запрещает встроенные скрипты
 * все разом, а их на сайте семь, и ни один не стоит там по лени:
 *
 *   1. Метка «скрипты работают» и тёмная тема — в шапке каждой страницы.
 *      Выполниться она обязана ДО первой нарисованной точки, иначе сайт моргнёт
 *      светлым (см. пояснение в web/index.html). У «не найдено» тот же кусок
 *      короче — оттого и отпечаток свой.
 *   2. Ходка за выдачей с первых строк главной: пока браузер дочитывает вёрстку
 *      и грузит три скрипта, сервер иначе простаивал бы (см. web/index.html).
 *   3. `window.libraryEmbedded = true` — метка «библиотека тут вложенная»
 *      на странице профиля.
 *   4. `initTopbar()` — в конце страниц, у которых своего скрипта нет.
 *   5. Счётчик Яндекс.Метрики — его дописывает сборка (см. YANDEX_METRIKA
 *      в scripts/build-web.js).
 *   6. `window.homeBoot=1` — эту строку дописывает уже Worker, гостю без отбора
 *      (см. injectHomeBoot в src/meta/home.js), и в собранной вёрстке её нет.
 *
 * Вынести их в файлы значило бы ходку до сервера перед первой отрисовкой —
 * ровно то, от чего они и заведены. Поэтому вместо запрета — отпечаток
 * содержимого: этот скрипт можно, любой другой нельзя.
 *
 * Список руками не поддержать, и поддерживать его руками не нужно: сборка
 * проходит по всей собранной вёрстке, считает отпечаток каждого встроенного
 * скрипта и падает, встретив незнакомый, — с готовой строкой, которую остаётся
 * сюда вписать (см. checkInlineScripts в scripts/build-web.js). То есть правка
 * любого из этих скриптов не «однажды сломает сайт молча», а не соберётся
 * сегодня.
 */
export const INLINE_SCRIPT_HASHES = [
	// Метка «скрипты работают» и тёмная тема: везде и на «не найдено»
	'sha256-GvPVtexK9ESpBp5bGgnjD134Qc0EW9180GBO/ZIdz/k=',
	'sha256-u9/CaosSZehlAJ99yrQpdqu/XReKMSeVJKBpCPZlQ8o=',
	// Ходка за выдачей с первых строк главной и мерка места под баннер над ней
	'sha256-PX0iQqZGXTJlu3keF1IX/jCTcoLm1KjRVTHMzGG5me8=',
	// window.libraryEmbedded = true — профиль
	'sha256-AdQeLZoJQp0rlkEc96UaJv9NKEypo5BHhvKXbMZrN18=',
	// initTopbar() — на страницах без своего скрипта, из-под DOMContentLoaded:
	// связки едут с defer и на месте своего тега уже не выполняются
	'sha256-f2OgeMTCDtY6nkOEIPk9pxFOcM7qYHqi5TyxeAOokaQ=',
	// Счётчик Яндекс.Метрики
	'sha256-bI489q0eurIMH4NrGWTz2xuNDsc5S/pTQNqu38P3F7c=',
	// Правила подгрузки страницы пака по нажатию на ссылку — <script
	// type="speculationrules"> на страницах с карточками (web/index.html и соседи).
	// Встроенные правила браузер пропускает только по отпечатку, как и скрипты:
	// слово 'inline-speculation-rules' Chrome 152 не принял (проверено 05.11.2026)
	'sha256-xzLNaI2wm4jaH7JYzG4WEwg59Jq2+elDhl4BxSssiw4=',
	// window.homeBoot=1 — дописывает Worker, в собранной вёрстке его нет
	'sha256-ZQjD6zOIX5NDWV99vf7VGztKWqYq5KKwoF5KKpi43ew=',
];

/** Счётчики посещений: Яндекс.Метрика и Cloudflare Web Analytics. */
// https://mc.yandex.ru уже покрывается https://*.yandex.ru в ADS, а Вебвизор Метрики
// держит ещё и постоянное соединение — схемы в CSP сравниваются как есть, и wss остаётся
// отдельной строкой (проверено местным Worker'ом).
const METRIKA_WS = 'wss://mc.yandex.ru';
const METRIKA_COM = 'https://mc.yandex.com';
const INSIGHTS = 'https://static.cloudflareinsights.com';

/**
 * Рекламная сеть Яндекса: баннер над выдачей паков (см. web/rtb.js).
 *
 * С yandex.ru приходит context.js, с an.yandex.ru — решение об объявлении,
 * yastatic.net держит код, стили и шрифты. Часть форматов использует Adfox,
 * yandex.com и рамки yandexadexchange.net. Одних картинок и скриптов мало:
 * видео, стили и шрифты тоже должны проходить своё правило.
 * См. https://yandex.ru/support/partner/ru/web/adplatform/csp-configuration
 *
 * Само объявление рисуется в рамке — отсюда frame-src; рамка эта чужая,
 * и что внутри неё, сайт не решает.
 */
const ADS = 'https://yandex.ru https://*.yandex.ru https://yandex.com https://yastatic.net https://*.yandex.net https://*.adfox.ru';
/** Компактный список РСЯ для шрифтов и медиа (освобождает запас под лимит 2000 знаков в _headers). */
const ADS_MEDIA = 'https://yastatic.net https://*.yandex.net';
const ADS_FRAMES = 'https://yandexadexchange.net https://*.yandexadexchange.net';
const INSIGHTS_BEACON = 'https://cloudflareinsights.com';

/**
 * Плееры записей игр: Twitch, YouTube, VK Видео Live, VK Видео и Rutube
 * (см. web/twitch-player.js). Что внутри рамки — дело площадки: её собственные
 * скрипты и картинки правило страницы не касается.
 */
const TWITCH_PLAYER = 'https://player.twitch.tv';
const YOUTUBE_PLAYER = 'https://www.youtube-nocookie.com https://www.youtube.com';
const EXT_PLAYERS = 'https://live.vkvideo.ru https://vkvideo.ru https://rutube.ru';

/**
 * Откуда берутся значки людей. У Discord адрес складывается из номера учётной
 * записи и отпечатка картинки, у ВК, Steam и Twitch приходит готовым
 * (см. avatarUrl в cf/src/auth/avatar.js): у ВК — sun*.userapi.com, vk.com и vk.ru,
 * у Steam — avatars.*.steamstatic.com, у Twitch — static-cdn.jtvnw.net.
 */
const AVATARS = 'https://cdn.discordapp.com https://*.userapi.com https://*.vk.com https://*.vk.ru https://*.steamstatic.com https://static-cdn.jtvnw.net';

/**
 * GIF, стикеры и мемы KLIPY в комментариях (см. cf/src/library/klipy.js
 * и web/klipy-picker.js): API вызывается напрямую из браузера посетителя
 * (требование правил интеграции KLIPY), а картинки раздаёт CDN static*.klipy.com.
 */
const KLIPY = 'https://*.klipy.com';
const KLIPY_API = 'https://api.klipy.com';

/**
 * Правило содержимого — вторая линия против XSS.
 *
 * Первая, escapeHtml, работает и работает хорошо; эта нужна ровно на тот случай,
 * когда первая не сработала. Разбор смотрел прицельно и ни одной незакрытой
 * подстановки не нашёл — правило заведено не по следам дыры, а затем, чтобы
 * будущая забытая подстановка ничего не стоила.
 *
 * Про каждую строку:
 *
 *   script-src   свои файлы, два счётчика и три отпечатка (см. выше). Метрика
 *                грузится в два приёма: встроенный кусок создаёт <script>
 *                на mc.yandex.ru, поэтому там нужен и отпечаток, и хост.
 *   style-src    'unsafe-inline' нужен: размеры и отступы сайт местами ставит
 *                прямо в атрибут style, и отпечатком такое не закрыть. Цена
 *                этому невелика — стилями исполнить чужой код нельзя.
 *   img-src      свои обложки, значки людей, точка Метрики. data: — для
 *                картинок, нарисованных прямо в разметке; blob: — для снимка
 *                карточки, который рисует canvas (см. web/card-shot.js).
 *   connect-src  своё API и оба счётчика — Метрика ещё и постоянным
 *                соединением, отсюда отдельный wss.
 *   frame-src    вебвизор Метрики открывает свою рамку, объявление РСЯ — свою,
 *                плеер Twitch под паком и на странице записей — свою.
 *   frame-ancestors 'none'  — вот это и закрывает /admin от кликджекинга,
 *                и закрывает надёжнее, чем X-Frame-Options: тот про весь сайт
 *                говорит одно слово, а этот понимает и «кроме своих».
 *   base-uri 'none'  — чтобы вставленный <base> не увёл все ссылки со страницы
 *                на чужой адрес.
 *   form-action 'self'  — чтобы вставленная форма не отправила введённое
 *                на сторону.
 */
const CSP = [
	`default-src 'self'`,
	`base-uri 'none'`,
	`object-src 'none'`,
	`frame-ancestors 'none'`,
	`form-action 'self'`,
	// 'unsafe-eval' стоит здесь ради РСЯ и только ради неё: код показа
	// объявления собирает себя на ходу, и без этого разрешения баннер
	// не появляется вовсе. Плата настоящая, и молчать о ней нечестно —
	// но выбор тут между «реклама есть» и «реклама не работает».
	// https://mc.yandex.ru уже покрыт https://*.yandex.ru внутри ADS — не дублируем,
	// чтобы строка Content-Security-Policy в _headers держалась ниже лимита Cloudflare (2000 знаков).
	`script-src 'self' 'unsafe-eval' ${INSIGHTS} ${ADS}${INLINE_SCRIPT_HASHES.map(hash => ` '${hash}'`).join('')}`,
	`style-src 'self' 'unsafe-inline' https://yastatic.net https://*.adfox.ru`,
	`img-src 'self' data: blob: ${AVATARS} ${KLIPY} ${ADS}`,
	`connect-src 'self' blob: ${KLIPY_API} ${METRIKA_WS} ${METRIKA_COM} ${INSIGHTS_BEACON} ${ADS}`,
	`frame-src ${ADS} ${ADS_FRAMES} ${TWITCH_PLAYER} ${YOUTUBE_PLAYER} ${EXT_PLAYERS}`,
	`media-src 'self' blob: data: ${ADS_MEDIA}`,
	// Объявление приходит со своим шрифтом с yastatic.net. Отдельной строкой
	// потому, что своих шрифтов у сайта нет вовсе и до сих пор про них молчал
	// default-src — а он же и запрещал чужие.
	`font-src 'self' data: ${ADS_MEDIA}`,
	`worker-src 'self' blob:`,
].join('; ');

/**
 * Что приписывается к каждому ответу сайта.
 *
 * nosniff — чтобы браузер не решал сам, что за файл ему прислали: JSON,
 * угаданный как HTML, — это тот же XSS с другого конца.
 *
 * Referrer-Policy — чужому сайту, на который человек ушёл по ссылке, достаётся
 * имя нашего сайта, но не адрес страницы: в адресе страницы пака стоит его
 * название, и уносить его в чужие журналы незачем.
 *
 * HSTS — без includeSubDomains нарочно: правило про поддомены распространяется
 * на имена, которых сегодня нет, и завести завтра что-нибудь по http стало бы
 * нельзя. Полгода — обычный срок; в список предзагрузки сайт не просится,
 * оттуда трудно уйти.
 */
export const SECURITY_HEADERS = {
	'Content-Security-Policy': CSP,
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'strict-origin-when-cross-origin',
	'X-Frame-Options': 'DENY',
	'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
	'Strict-Transport-Security': 'max-age=15552000',
};

/**
 * Те же заголовки, но записанные так, как их читает Cloudflare из файла
 * cf/public/_headers, — им он накрывает статику, до которой Worker
 * не просыпается вовсе.
 */
export function headersBlock(pattern = '/*') {
	return `${pattern}\n`
		+ Object.entries(SECURITY_HEADERS).map(([name, value]) => `  ${name}: ${value}`).join('\n');
}
