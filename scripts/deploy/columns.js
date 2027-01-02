// Досыл недостающих колонок в таблицы посетителей.
//
// ————— зачем это нужно —————
//
// cf/schema.sql заводит таблицы через CREATE TABLE IF NOT EXISTS: он прогоняется
// перед каждой выкладкой и со второго раза обязан не делать ничего. Обратная
// сторона у этого одна и известная: таблице, которая уже существует, новая
// колонка из этого файла не достанется никогда — «IF NOT EXISTS» видит таблицу
// и уходит, не заглядывая внутрь.
//
// Дописать колонку можно только ALTER'ом, а «ADD COLUMN IF NOT EXISTS» SQLite
// не знает: второй прогон такого запроса — отказ, то есть сорванная выкладка.
// Поэтому здесь сперва спрашивается, чего в таблице не хватает, и дописывается
// только оно.
//
// Дома то же самое и тем же способом делает src/db.js (см. ALTER TABLE packages
// там же) — разница только в том, что дома база под рукой, а сюда приходится
// спрашивать через сеть.
//
// ————— почему это шаг выкладки, а не отдельная команда —————
//
// Отдельной командой сделана перестройка таблицы входов (npm run cf:migrate-auth):
// она сносит и собирает заново таблицу, к которой привязано всё, что накопили
// посетители, и делать такое каждую ночь незачем. Досыл колонки — работа другого
// рода: она ничего не сносит, ничего не переписывает и со второго раза не делает
// ничего.
//
// А ходить она должна сама вот почему. Worker выкладывается тем же запуском,
// что и схема, и новый его код спрашивает у базы новую колонку с первого же
// запроса. Забыли прогнать досыл руками — и сайт отвечает «no such column»
// не в тот момент, когда об этом можно узнать, а всем посетителям сразу.
//
// ————— и почему он идёт ПЕРЕД схемой —————
//
// Потому что на новую колонку в схеме стоит указатель, а «CREATE INDEX …
// (parent_id, …)» по колонке, которой в таблице нет, — это не тихая осечка,
// а отказ базы и сорванная посреди работы выкладка. Схема вправе рассчитывать,
// что все колонки уже на месте; обеспечить это — здешнее дело.
//
// Пустой базе такой порядок не мешает ничем: таблицы там ещё нет вовсе,
// досылать нечего, и заводит её следом схема — сразу нужного вида, вместе
// с колонкой и указателем.

import { askRows } from './d1.js';

/**
 * Что должно быть в таблицах помимо того, с чем их когда-то завели.
 *
 * Колонка называется вместе со своим определением — тем же самым, что стоит
 * в cf/schema.sql. Разойтись им нельзя: чистая база получает колонку оттуда,
 * а живущая — отсюда, и это обязана быть одна и та же колонка.
 *
 * Только необязательные (без NOT NULL без умолчания): SQLite дописывает колонку
 * в существующие строки тем, что в определении, и обязательной колонке
 * без умолчания взяться в старой строке неоткуда.
 */
export const COLUMNS = [
	// На чей комментарий это ответ. Разговор под паком был плоским, ветки
	// в нём появились вместе с этой колонкой (см. cf/src/library/comments.js).
	['comments', 'parent_id', 'INTEGER'],
	// Вложение KLIPY в комментарии: GIF, стикер или мем (JSON, см. cf/src/library/klipy.js)
	['comments', 'media', 'TEXT'],
	// Звенеть ли о разговоре под своим паком и о своём паке на стриме
	// (панель «Уведомления» в настройках профиля, cf/src/library/preferences.js)
	['user_settings', 'notify_comments', 'INTEGER NOT NULL DEFAULT 1'],
	['user_settings', 'notify_streams', 'INTEGER NOT NULL DEFAULT 1'],
	// Иммунитет паков хозяина сайта от плагиата: его паки считаются истинно
	// оригинальными (cf/src/library/preferences.js, scripts/deploy/immunity.js)
	['user_settings', 'plagiarism_immunity', 'INTEGER NOT NULL DEFAULT 1'],
	// Переключатель админского режима для хозяина сайта: при 0 всё скрыто,
	// как с обычного аккаунта (cf/src/library/preferences.js)
	['user_settings', 'admin_mode', 'INTEGER NOT NULL DEFAULT 1'],
	// Скрыть плавающую кнопку «Написать админу» в правом нижнем углу («режим стримера»)
	['user_settings', 'hide_support_btn', 'INTEGER NOT NULL DEFAULT 0'],
	// Настройки библиотеки по умолчанию: скрывать сыгранные и показывать паки из Steam
	['user_settings', 'default_hide_played', 'INTEGER NOT NULL DEFAULT 0'],
	['user_settings', 'default_show_steam', 'INTEGER NOT NULL DEFAULT 0'],
	// Показывать всплывающую плашку в стиле Steam при открытии новых достижений
	['user_settings', 'notify_achievements', 'INTEGER NOT NULL DEFAULT 1'],
	// Что держалось на экране всю игру и метка игры: две записи одного пака —
	// одна совместная трансляция или разные (src/twitch/marks.js). Заводит их
	// и сам обход стримов (src/twitch/store.js), кто бы ни пришёл первым
	['pack_streams', 'marks', 'TEXT'],
	['pack_streams', 'game', 'TEXT'],
	// Запись стрима и ник канала для уведомлений 'stream'/'youtube' (src/twitch/store.js, cf/src/library/notifications.js)
	['notifications', 'vod_id', 'TEXT'],
	['notifications', 'channel', 'TEXT'],
	// Ведущий — встроенный бот «Леонардо да Винчи» большую часть игры пака:
	// 1 = бот, 0 = живой ведущий, NULL = не проверялось или ведущий скрыт (src/twitch/showman.js)
	['pack_streams', 'host_bot', 'INTEGER'],
	// Сколько просмотров у записи Twitch: приходит с GQL при обходе и сверке
	// живости (src/twitch/twitch.js, src/twitch/store.js)
	['twitch_vods', 'views', 'INTEGER'],
	// Сколько кадров с признаками SIGame нашлось на записи: защищает knownChannels()
	// от загрязнения ложными probe-каналами (src/twitch/store.js)
	['twitch_vods', 'signs', 'INTEGER'],
	// Площадки автора помимо Discord и Steam: показываются на странице автора
	// и уходят в sameAs разметки Person (cf/src/library/about.js, src/meta/landing.js)
	['author_texts', 'twitch', "TEXT NOT NULL DEFAULT ''"],
	['author_texts', 'youtube', "TEXT NOT NULL DEFAULT ''"],
	['author_texts', 'vk', "TEXT NOT NULL DEFAULT ''"],
	// SteamID64 основного входа через Steam OpenID (cf/src/auth/steam.js).
	// Без UNIQUE здесь: SQLite не разрешает UNIQUE в ADD COLUMN — уникальность
	// обеспечивает ix_users_steam следом в cf/schema.sql. Все привязанные аккаунты
	// Steam (если их несколько) лежат в таблице user_steam, как user_vk для ВК
	['users', 'steam_id', 'TEXT'],
	// Twitch ID и логин канала основного входа через Twitch (cf/src/auth/twitch.js).
	// Без UNIQUE здесь: SQLite не разрешает UNIQUE в ADD COLUMN — уникальность
	// обеспечивает ix_users_twitch следом в cf/schema.sql. Все привязанные каналы
	// Twitch (если их несколько) лежат в таблице user_twitch
	['users', 'twitch_id', 'TEXT'],
	['users', 'twitch_login', 'TEXT'],
	// Очищенное описание пака из Мастерской Steam (без автошаблона SIGame, см. src/steam-description.js)
	['pack_steam', 'description', 'TEXT'],
	// Предвычисленная корзина игрового времени партии (under30..180plus или '' при выбросе, см. src/buckets.js)
	['pack_duration', 'bucket', 'TEXT'],
	// Поля отзыва жюри на конкурсный пак: общий комментарий, плюсы и минусы (cf/src/library/contest-packs.js)
	['contest_pack_scores', 'note', "TEXT NOT NULL DEFAULT ''"],
	['contest_pack_scores', 'pros', "TEXT NOT NULL DEFAULT ''"],
	['contest_pack_scores', 'cons', "TEXT NOT NULL DEFAULT ''"],
	// Разделение ошибок API на 4xx (клиент/сканеры/401/404) и 5xx (серверные сбои)
	['api_daily_stats', 'errors_4xx', 'INTEGER NOT NULL DEFAULT 0'],
	['api_daily_stats', 'errors_5xx', 'INTEGER NOT NULL DEFAULT 0'],
	// Самообслуживание API-ключей: тарифы, карточка проекта, блокировка, метки и трафик (cf/src/library/api-keys.js)
	['api_access', 'tier', "TEXT NOT NULL DEFAULT 'standard'"],
	['api_access', 'blocked', 'INTEGER NOT NULL DEFAULT 0'],
	['api_access', 'blocked_reason', "TEXT NOT NULL DEFAULT ''"],
	['api_access', 'project_name', "TEXT NOT NULL DEFAULT ''"],
	['api_access', 'project_kind', "TEXT NOT NULL DEFAULT ''"],
	['api_access', 'project_url', "TEXT NOT NULL DEFAULT ''"],
	['api_access', 'contact', "TEXT NOT NULL DEFAULT ''"],
	['api_access', 'custom_rpm', 'INTEGER'],
	['api_access', 'custom_rpd', 'INTEGER'],
	['api_access', 'partner_requested_at', 'INTEGER'],
	['api_access', 'partner_note', "TEXT NOT NULL DEFAULT ''"],
	['api_access', 'tos_accepted_at', 'INTEGER'],
	['api_keys', 'label', "TEXT NOT NULL DEFAULT ''"],
	['api_keys', 'scopes', "TEXT NOT NULL DEFAULT 'catalog:read'"],
	['api_keys', 'last_used_at', 'INTEGER'],
	['api_daily_stats', 'bytes', 'INTEGER NOT NULL DEFAULT 0'],
	// Официальный комментарий жюри к паку-победителю конкурса (cf/src/library/pack-skins.js)
	['contest_winners', 'jury_comment', "TEXT NOT NULL DEFAULT ''"],
];

/**
 * Дописать недостающее. Ходит в базу один раз на таблицу — за её же собственным
 * описанием: sqlite_master отдаёт текст CREATE TABLE, и колонка в нём или есть,
 * или нет.
 *
 * Отдельного указателя это не касается: указатели заводятся через
 * CREATE INDEX IF NOT EXISTS и доезжают до живущей базы сами, схемой.
 */
export async function addMissingColumns() {
	const tables = [...new Set(COLUMNS.map(([table]) => table))];
	const known = new Map();

	for (const table of tables) {
		const [row] = await askRows(
			`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = '${table}'`,
		);

		known.set(table, row?.sql ?? null);
	}

	let added = 0;

	for (const [table, name, definition] of COLUMNS) {
		const sql = known.get(table);

		// Таблицы нет вовсе — значит, база пустая, и заведёт её следом схема,
		// уже с этой колонкой. Дописывать нечего
		if (!sql) {
			continue;
		}

		// Границы слова, чтобы «parent_id» не нашёлся внутри «grandparent_id»
		if (new RegExp(`\\b${name}\\b`).test(sql)) {
			continue;
		}

		console.log(`Дописываем ${table}.${name}: этой колонки в базе ещё нет.`);
		await askRows(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
		added += 1;
	}

	// Без «все колонки на месте»: на пустой базе их нет вовсе, там нет и таблиц,
	// и сказать так значило бы соврать ровно в том случае, ради которого сюда
	// и заглядывают в первый раз
	console.log(added > 0 ? `Дописано колонок: ${added}.` : 'Дописывать нечего.');
}
