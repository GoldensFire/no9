// Название пака в адресе его страницы: «Аниме пак №5» → «anime-pak-5».
//
// Отдельным файлом, потому что считать его должны все трое: домашний сайт
// (src/server.js), его двойник на Cloudflare (cf/) и карта сайта, которую они
// отдают поисковикам. Браузер сюда не заглядывает вовсе — готовый кусок приезжает
// к нему вместе с паком (см. поле slug в toPackage), и второго набора правил
// перевода на сайте нет.
//
// Сам адрес паком не опознаётся: открывает страницу номер, стоящий перед
// названием, а название — для человека и поисковой выдачи. Поэтому пак, которого
// переименовали, по старой ссылке по-прежнему открывается.

/**
 * Русские буквы латиницей. Это не научная транслитерация, а то написание,
 * которое привычно читается в адресе: «щ» — «sch», «ю» — «yu».
 */
const TRANSLIT = {
	а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i',
	й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't',
	у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '',
	э: 'e', ю: 'yu', я: 'ya',
	// Украинские и белорусские буквы: паки с такими названиями в базе есть,
	// и без них от названия оставалась бы пара чёрточек
	і: 'i', ї: 'yi', є: 'ye', ґ: 'g', ў: 'u',
};

/** Сколько знаков названия остаётся в адресе. Дальше начинается не ссылка, а простыня. */
const MAX = 60;

/**
 * Кусок адреса по названию пака. Пустая строка — тоже ответ: у пака без названия
 * (и у названия из одних значков) адрес остаётся коротким, из одного номера.
 */
export function packSlug(name) {
	const slug = String(name ?? '')
		.toLowerCase()
		.replace(/[а-яёіїєґў]/g, letter => TRANSLIT[letter] ?? '')
		// Всё, что не буква и не цифра, становится чёрточкой: пробелы, знаки
		// препинания, эмодзи в названиях (их там хватает) и любая другая латиница
		// с диакритикой, которую в адресе видеть незачем
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');

	if (slug.length <= MAX) {
		return slug;
	}

	// Обрезаем по границе слова, а не посередине: «anime-pak-po-garri-pott» читается
	// как ошибка, хотя это просто конец отведённой длины
	const cut = slug.slice(0, MAX);
	const border = cut.lastIndexOf('-');

	return (border > 20 ? cut.slice(0, border) : cut).replace(/-+$/, '');
}

/** Адрес страницы пака целиком: номер решает, какой пак, название — для читающего. */
export function packPath(id, name) {
	const slug = packSlug(name);
	return slug ? `/pack/${id}-${slug}` : `/pack/${id}`;
}

/**
 * Номер пака из адреса его страницы. Всё, что после номера, отбрасывается:
 * пак могли переименовать, ссылку — сократить руками, а открываться она должна
 * по-прежнему.
 */
export function packIdFromPath(pathname) {
	const found = /^\/pack\/(\d+)(?:[-/].*)?$/.exec(pathname);
	return found ? parseInt(found[1], 10) : null;
}

/**
 * Адрес страницы тематики: /topic/anime.
 *
 * Ключ здесь тот же, что в базе и в отборе выдачи (primary_topic), и в адрес
 * он попадает как есть: он и так латиницей, и придумывать ему второе написание
 * значило бы держать перевод в двух местах. Множественного числа в «/topic/»
 * нет нарочно — страница про одну тематику, как /pack/ про один пак.
 */
export const topicPath = (key, page = 1) => (page > 1 ? `/topic/${key}/${page}` : `/topic/${key}`);

/** Ключ тематики из адреса. Ничего, кроме самого ключа, после /topic/ не бывает. */
export function topicKeyFromPath(pathname) {
	const found = /^\/topic\/([a-z]+)\/?$/.exec(pathname);
	return found ? found[1] : null;
}

/**
 * Кусок адреса по ключу типа пака: «counter strike» → «counter-strike».
 *
 * Ключ считает src/subject.js, и он уже сведён к латинице и словам через
 * пробел. Здесь остаётся только то, что можно писать в адресе: пробелы
 * становятся чёрточками, всё остальное выбрасывается.
 *
 * Пустая строка — законный ответ: у предмета, чьё название целиком не латиница
 * и не цифры (иероглифы такие в базе есть), адреса не будет вовсе, и страницы
 * ему не полагается.
 */
export function subjectSlug(key) {
	return String(key ?? '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
}

/** Адрес страницы типа пака: /subjects/dota. Продолжение списка, лежащего в /subjects. */
export const subjectPath = (key, page = 1) => (page > 1
	? `/subjects/${subjectSlug(key)}/${page}`
	: `/subjects/${subjectSlug(key)}`);

/**
 * Кусок адреса после /subjects/. Сам по себе он ничего не открывает: ключи
 * типов сведены и лежат в базе, и найти по этому куску нужную группу может
 * только тот, у кого весь список на руках (см. subjectBySlug в src/meta/sections.js).
 */
export function subjectSlugFromPath(pathname) {
	const found = /^\/subjects\/([a-z0-9-]+)\/?$/.exec(pathname);
	return found ? found[1] : null;
}

/**
 * Оторвать от адреса раздела номер страницы: /topic/anime/3 → {path: '/topic/anime', page: 3}.
 *
 * Отдельно от topicKeyFromPath и subjectSlugFromPath нарочно. Те отвечают
 * на вопрос «какой это раздел», и номер страницы им ни к чему — раздел
 * у /topic/anime и /topic/anime/3 один и тот же. Разобрать номер здесь один раз
 * и отдать им уже чистый путь дешевле, чем учить обоих одному и тому же
 * и следить, чтобы они не разошлись.
 *
 * Ни с чем это не путается: ключ тематики — одни буквы, ключ темы сведён
 * к латинице с чёрточками, и косой черты внутри ни у того, ни у другого
 * не бывает (см. subjectSlug выше).
 *
 * Номера страницы нет — значит, первая: /topic/anime и /topic/anime/1 были бы
 * одной и той же страницей по двум адресам, и второго адреса у неё нет
 * (см. landingCanonical в src/meta/landing.js).
 */
export function splitLandingPage(pathname) {
	const found = /^(\/(?:topic|subjects|author|tag|for|level|collections)\/[a-z0-9-]+|\/new)\/(\d+)\/?$/.exec(pathname);

	return found
		? { path: found[1], page: parseInt(found[2], 10) }
		: { path: pathname, page: 1 };
}

/**
 * Кусок адреса по имени автора: «GoldensFire» → «goldensfire», «Бурмалда» →
 * «burmalda».
 *
 * Правило то же самое, что у названия пака, и это не совпадение: и там,
 * и там в адрес кладётся написанное человеком имя, и второго набора правил
 * перевода на сайте быть не должно.
 *
 * Пустая строка — законный ответ: у подписи, написанной целиком не латиницей
 * и не кириллицей (иероглифы и одни значки в подписях встречаются), адреса
 * не будет вовсе, и страницы ей не полагается.
 */
export const authorSlug = name => packSlug(name);

/** Адрес страницы автора: /author/goldensfire. */
export const authorPath = (slug, page = 1) => (page > 1
	? `/author/${slug}/${page}`
	: `/author/${slug}`);

/**
 * Кусок адреса страницы посетителя без своих паков: 51 → «id51».
 *
 * Все профили людей на сайте живут по единому пути /author/<slug>: у авторов
 * там стоит их ник (/author/xcmotpitel), у обычных игроков — постоянный номер
 * учётной записи (/author/id51), который не ломается при смене ника в Discord
 * или Steam. Как только игрок выкладывает паки и подтверждает авторство,
 * /author/id51 перенаправляет на его настоящий /author/<slug>.
 */
export const userAuthorSlug = userId => `id${Math.trunc(Number(userId))}`;

/** Номер пользователя из куска адреса вида «id51», или null. */
export function userIdFromAuthorSlug(slug) {
	const found = /^id(\d+)$/.exec(String(slug ?? ''));

	if (!found) {
		return null;
	}

	const id = parseInt(found[1], 10);
	return Number.isFinite(id) && id > 0 ? id : null;
}

/**
 * Кусок адреса после /author/. Сам по себе он ничего не открывает: по нему надо
 * найти имя автора, а перечень имён со своими страницами знает только сервер
 * (см. authors в prebuilt.json).
 */
export function authorSlugFromPath(pathname) {
	const found = /^\/author\/([a-z0-9-]+)\/?$/.exec(pathname);
	return found ? found[1] : null;
}

/**
 * Кусок адреса после /tag/ — у страницы, которой больше нет.
 *
 * Страницы ярлыков с сайта убраны: ярлык под паком пишет тот, кто его выложил,
 * и сайт эти слова не читает нигде (см. шапку src/content.js). Адреса же
 * остались — они стояли в карте сайта и в чужих ссылках, — и по ним отвечают
 * отсылкой на страницу темы (см. movedFromTag в src/server/pages.js и тот же
 * разбор в cf/src/index.js). Кроме как для этой отсылки, кусок ни на что
 * не нужен.
 */
export function tagSlugFromPath(pathname) {
	const found = /^\/tag\/([a-z0-9-]+)\/?$/.exec(pathname);
	return found ? found[1] : null;
}

/**
 * Адреса трёх последних разделов — тех, что стоят на готовых ключах, а не
 * на содержимом базы.
 *
 * /level/easy — сложность, посчитанная по статистике игр;
 * /for/history — вид «прочего», названный моделью;
 * /new — паки, выложенные за последний месяц.
 *
 * Ключи в адрес попадают как есть: они и так латиницей, и придумывать им второе
 * написание значило бы держать перевод в двух местах (см. LEVEL_PAGES
 * и KIND_PAGES в src/meta/sections.js).
 */
export const levelPath = (key, page = 1) => (page > 1 ? `/level/${key}/${page}` : `/level/${key}`);
export const kindPath = (key, page = 1) => (page > 1 ? `/for/${key}/${page}` : `/for/${key}`);
export const collectionPath = (key, page = 1) => (page > 1 ? `/collections/${key}/${page}` : `/collections/${key}`);
export const newPath = (page = 1) => (page > 1 ? `/new/${page}` : '/new');

export function levelKeyFromPath(pathname) {
	const found = /^\/level\/([a-z-]+)\/?$/.exec(pathname);
	return found ? found[1] : null;
}

export function kindKeyFromPath(pathname) {
	const found = /^\/for\/([a-z]+)\/?$/.exec(pathname);
	return found ? found[1] : null;
}

export function collectionKeyFromPath(pathname) {
	const found = /^\/collections\/([a-z0-9-]+)\/?$/.exec(pathname);
	return found ? found[1] : null;
}
