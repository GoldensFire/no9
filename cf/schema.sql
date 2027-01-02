-- Таблицы, которые заводятся в D1 один раз и живут своей жизнью.
--
-- Здесь лежит всё, что накопили посетители: кто вошёл, кто что оценил, кто что
-- спрятал, кто во что играл. Сама база паков сюда не входит нарочно — её
-- каждый раз заливают заново из домашней sibase.db (см. scripts/export-d1.js),
-- и будь оценки в том же файле, очередная заливка стирала бы их подчистую.
--
-- Отсюда же и IF NOT EXISTS: этот файл прогоняется перед каждой выкладкой,
-- и второй прогон обязан ничего не сделать.

-- Вошедшие. Ничего кроме имени и аватара не храним: сайту больше ничего
-- и не нужно, а лишнее пришлось бы охранять.
--
-- Входов четыре: Discord, ВК, Steam и Twitch, и у человека может быть заведён
-- как один, так и несколько: колонки discord_id, vk_id, steam_id и twitch_id
-- необязательны, но пустыми сразу все не бывают — строка тогда никому не
-- принадлежала бы. UNIQUE (и отдельные уникальные указатели ix_users_steam и
-- ix_users_twitch, т. к. колонки досылаются через ALTER TABLE в
-- scripts/deploy/columns.js) не дают завести двух хозяев одному входу.
--
-- Почему это одна таблица с колонками входов, а не «пользователи» и «входы»
-- порознь. Таблица входов стоила бы лишнего чтения D1 при каждом открытии
-- страницы — а именно этим запросом начинается любое обращение к сайту
-- (см. currentUser в cf/src/auth/session.js).
--
-- Страницы ВК, аккаунты Steam и каналы Twitch, признанные своими, лежат отдельно
-- (user_vk, user_steam и user_twitch) — их у человека бывает несколько, и по ним
-- считается авторство, записи стримов и вход любым из привязанных аккаунтов.
--
-- ————— как эта таблица получилась у уже живущей базы —————
--
-- Здесь она заводится в готовом виде — то есть только на чистой базе. У той,
-- что работает с прошлого года, discord_id стоит NOT NULL, и снять это ALTER'ом
-- SQLite не умеет: таблицу надо пересобрать. Такое делается однажды и руками
-- (`npm run cf:migrate-auth`, файл cf/migrate-auth.sql), а не этим файлом,
-- который прогоняется перед каждой выкладкой: пересборка таблицы посетителей
-- каждую ночь — это триста шестьдесят пять возможностей их потерять в год
-- ради одной правки.
CREATE TABLE IF NOT EXISTS users (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	discord_id TEXT UNIQUE,
	vk_id TEXT UNIQUE,
	steam_id TEXT,
	twitch_id TEXT,
	twitch_login TEXT,
	username TEXT NOT NULL,
	global_name TEXT,
	avatar TEXT,
	created_at INTEGER NOT NULL,
	seen_at INTEGER NOT NULL
);

-- Уникальность users.steam_id и users.twitch_id вынесена отдельными указателями,
-- чтобы чистая и живущая базы (где колонки досылаются через ALTER TABLE ADD COLUMN)
-- получали ровно одни и те же указатели без дублирования.
CREATE UNIQUE INDEX IF NOT EXISTS ix_users_steam ON users (steam_id);
CREATE UNIQUE INDEX IF NOT EXISTS ix_users_twitch ON users (twitch_id);

-- ————— страницы ВК, признанные своими —————
--
-- Одна строка на страницу; у человека их бывает несколько — первую он получает
-- входом через ВК, остальные привязывает в настройках профиля. Это и есть
-- ответ на вопрос «его ли это паки»: подпись под паком считается подтверждённой,
-- когда номер страницы, к которой её свёл обход (pack_authors.canon_account),
-- лежит здесь за этим человеком (см. cf/src/library/authorship.js).
--
-- vk_id первичным ключом, а не парой с хозяином: одна страница ВК не может
-- принадлежать двоим — иначе авторство подтверждали бы вдвоём, по очереди.
CREATE TABLE IF NOT EXISTS user_vk (
	vk_id TEXT PRIMARY KEY,
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	added_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_user_vk_user ON user_vk (user_id);

-- ————— аккаунты Steam, признанные своими —————
--
-- Устроено ровно как user_vk: одна строка на SteamID64, у человека их бывает
-- несколько — первый он получает входом через Steam, остальные привязывает
-- в настройках профиля. По этой же таблице сайт узнаёт автора Steam-паков:
-- подпись считается подтверждённой, когда её создатель в Мастерской
-- (pack_authors.canon_steam) лежит здесь за этим человеком
-- (см. cf/src/library/authorship.js).
--
-- steam_id первичным ключом, а не парой с хозяином: один аккаунт Steam не может
-- принадлежать двоим — иначе авторство подтверждали бы вдвоём, по очереди.
CREATE TABLE IF NOT EXISTS user_steam (
	steam_id TEXT PRIMARY KEY,
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	added_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_user_steam_user ON user_steam (user_id);

-- ————— каналы Twitch, признанные своими —————
--
-- Устроено как user_vk и user_steam: поддерживает несколько привязанных каналов
-- на одну учётную запись, хранит актуальные login (в нижнем регистре) и
-- display_name и связывает профиль пользователя с его записями в pack_streams.
CREATE TABLE IF NOT EXISTS user_twitch (
	twitch_id TEXT PRIMARY KEY,
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	login TEXT NOT NULL,
	display_name TEXT NOT NULL DEFAULT '',
	added_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_user_twitch_user ON user_twitch (user_id);
CREATE INDEX IF NOT EXISTS ix_user_twitch_login ON user_twitch (login);

-- Одноразовые заявки на подтверждение слияния двух учётных записей (TTL 10 минут).
CREATE TABLE IF NOT EXISTS account_merges (
	token TEXT PRIMARY KEY,
	initiator_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	other_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	provider TEXT NOT NULL,
	external_id TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	done_at INTEGER
);

CREATE INDEX IF NOT EXISTS ix_account_merges_expires ON account_merges (expires_at);

-- Старые номера учётных записей после слияния: 301-редирект со ссылок /author/id<old>
-- и /user?id=<old> на объединённый профиль вместо 404.
CREATE TABLE IF NOT EXISTS user_redirects (
	old_id INTEGER PRIMARY KEY,
	new_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	merged_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_user_redirects_new ON user_redirects (new_id);

-- Заявки на привязку страницы ВК сообщением в сообщество FirePacks
-- (см. cf/src/auth/vk-community.js). Одна строка — один выданный код: кому
-- выдан, до какой поры годен и чем кончился. vk_id и done_at заполняет приход
-- сообщения с этим кодом; error — отказ (страница уже чья-то).
--
-- Живут строки минуты: новая заявка того же человека стирает прежние,
-- а заодно уходит всё, что старше суток. Ничего, кроме номера страницы,
-- здесь нет — текст сообщений сайт не хранит.
CREATE TABLE IF NOT EXISTS vk_claims (
	code TEXT PRIMARY KEY,
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	vk_id TEXT,
	done_at INTEGER,
	error TEXT
);

CREATE INDEX IF NOT EXISTS ix_vk_claims_user ON vk_claims (user_id);

-- Входы. В базе лежит не сам ключ из куки, а его хеш: утёкшая база не должна
-- давать возможности войти чужим именем.
CREATE TABLE IF NOT EXISTS sessions (
	token_hash TEXT PRIMARY KEY,
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_sessions_user ON sessions (user_id);
CREATE INDEX IF NOT EXISTS ix_sessions_expires ON sessions (expires_at);

-- Оценки паков по десятибалльной шкале.
CREATE TABLE IF NOT EXISTS ratings (
	pack_key TEXT NOT NULL,
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	score INTEGER NOT NULL,
	rated_at INTEGER NOT NULL,
	PRIMARY KEY (pack_key, user_id)
);

CREATE INDEX IF NOT EXISTS ix_ratings_user ON ratings (user_id);

-- Личный чёрный список: kind = 'author' (author_key) или 'pack' (pack_key).
-- Общего ЧС нет намеренно — это не модерация, а «не показывайте мне вот это».
CREATE TABLE IF NOT EXISTS blacklist (
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	kind TEXT NOT NULL,
	value TEXT NOT NULL,
	label TEXT NOT NULL DEFAULT '',
	added_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, kind, value)
);

-- Отметки «сыграно». Дома они принадлежат установке и лежат по номеру строки
-- в таблице паков; здесь у каждой обязан быть хозяин — иначе один отметил бы,
-- а погасло бы у всех, — и лежат они по общему ключу пака, а не по номеру.
--
-- Ключ вместо номера здесь не мелочь. Номера раздаёт AUTOINCREMENT домашней
-- базы, и очередная заливка вполне может выдать тому же паку другой: отметки,
-- привязанные к номерам, после такой заливки указывали бы на чужие паки.
-- Ключ же считается из самого файла (см. src/keys.js) и переживает заливку,
-- а заодно накрывает все копии пака разом — как и оценка, и чёрный список.
CREATE TABLE IF NOT EXISTS played (
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	pack_key TEXT NOT NULL,
	marked_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, pack_key)
);

CREATE INDEX IF NOT EXISTS ix_played_key ON played (pack_key);

-- Запланированное: паки, отобранные на будущий вечер. Устроено ровно как
-- played, и по тем же причинам — хозяин обязателен, ключ вместо номера.
--
-- Отдельная таблица, а не признак у played, потому что это не состояние одной
-- отметки, а две разные: «во что играли» — прошлое, «во что собираемся» —
-- будущее, и пак вполне бывает и там, и там сразу.
CREATE TABLE IF NOT EXISTS planned (
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	pack_key TEXT NOT NULL,
	marked_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, pack_key)
);

CREATE INDEX IF NOT EXISTS ix_planned_key ON planned (pack_key);

-- ————— переезд отметок на новый ключ пака —————
--
-- Ключ пака раньше складывался из идентификатора внутри файла и названия,
-- а теперь это номер оставшегося пака (см. packKey в src/keys.js). Правило
-- сменилось потому, что старое склеивало разные паки в один: у МакКайлы
-- четырнадцать паков с одним идентификатором и одним названием «Вопросы SIGame»,
-- у автора «Different» таких двадцать два. Всё, что посетители про такой пак
-- сказали, лежало под общим ключом на всю пачку.
--
-- Оценки, отметки «сыграно», отложенное и чёрный список живут только здесь —
-- домашняя база их не знает, и заливка их не трогает. Значит, и переложить их
-- на новый ключ можно только отсюда.
--
-- Как узнаётся старый ключ: в нём стоит перевод строки — он разделял
-- идентификатор и название. У нового ключа это просто число, и переводу строки
-- в нём взяться неоткуда. Поэтому второй прогон не находит ни одной строки,
-- и файл этот остаётся тем, чем был, — прогоняемым перед каждой выкладкой
-- и ничего не делающим со второго раза.
--
-- Какому паку достаётся отметка, когда старый ключ был общим на четырнадцать:
-- самому раннему. Разобрать, какой из них человек имел в виду, нельзя вовсе —
-- ключ был один, — а самый ранний и есть тот, что на сайте показывался.
--
-- Отметка от пропавшего пака остаётся при старом ключе: подставить ей NULL
-- нельзя (колонка обязательная), а придумать номер неоткуда. Такая строка мертва
-- и была мертва до всякого переезда.
--
-- «UPDATE OR REPLACE» — на случай, когда у одного и того же человека две отметки
-- сходятся в одну: пусть останется одна, чем не пройдёт весь запрос.

UPDATE OR REPLACE ratings SET pack_key = (
	SELECT CAST(MIN(p.id) AS TEXT) FROM packages p
	WHERE TRIM(p.pack_id) || CHAR(10) || TRIM(COALESCE(p.name, '')) = ratings.pack_key
)
WHERE instr(pack_key, CHAR(10)) > 0 AND EXISTS (
	SELECT 1 FROM packages p
	WHERE TRIM(p.pack_id) || CHAR(10) || TRIM(COALESCE(p.name, '')) = ratings.pack_key
);

UPDATE OR REPLACE played SET pack_key = (
	SELECT CAST(MIN(p.id) AS TEXT) FROM packages p
	WHERE TRIM(p.pack_id) || CHAR(10) || TRIM(COALESCE(p.name, '')) = played.pack_key
)
WHERE instr(pack_key, CHAR(10)) > 0 AND EXISTS (
	SELECT 1 FROM packages p
	WHERE TRIM(p.pack_id) || CHAR(10) || TRIM(COALESCE(p.name, '')) = played.pack_key
);

UPDATE OR REPLACE planned SET pack_key = (
	SELECT CAST(MIN(p.id) AS TEXT) FROM packages p
	WHERE TRIM(p.pack_id) || CHAR(10) || TRIM(COALESCE(p.name, '')) = planned.pack_key
)
WHERE instr(pack_key, CHAR(10)) > 0 AND EXISTS (
	SELECT 1 FROM packages p
	WHERE TRIM(p.pack_id) || CHAR(10) || TRIM(COALESCE(p.name, '')) = planned.pack_key
);

-- В чёрном списке ключ пака лежит только у строк kind = 'pack': у автора
-- там его подпись, и перевода строки в ней не бывает, но условие всё равно
-- стоит явно — читающему этот файл не придётся об этом догадываться.
UPDATE OR REPLACE blacklist SET value = (
	SELECT CAST(MIN(p.id) AS TEXT) FROM packages p
	WHERE TRIM(p.pack_id) || CHAR(10) || TRIM(COALESCE(p.name, '')) = blacklist.value
)
WHERE kind = 'pack' AND instr(value, CHAR(10)) > 0 AND EXISTS (
	SELECT 1 FROM packages p
	WHERE TRIM(p.pack_id) || CHAR(10) || TRIM(COALESCE(p.name, '')) = blacklist.value
);

-- ————— комментарии к пакам —————
--
-- Лежат по общему ключу пака (COALESCE(copy_of, id) строкой) — по тому же,
-- по которому лежат оценки и отметки, и ровно по той же причине: у пака бывают
-- копии, разговор у них общий, а номера строк переживают не всякую заливку.
--
-- Удалённое не стирается, а помечается временем в deleted_at: на комментарий
-- ссылаются лайки, а у автора и у модератора должно оставаться место, куда
-- смотреть, когда спорят, что именно было написано. Наружу такие строки
-- не отдаются вовсе.
--
-- Правка хранится двумя полями: body — то, что видно сейчас, original — то,
-- что было написано в первый раз. Второе заполняется ровно один раз, при первой
-- же правке, и дальше не трогается: показывать под наводкой надо исходное,
-- а не предпоследнее. Ни разу не правленный комментарий держит здесь NULL.
--
-- parent_id — на чей комментарий это ответ. NULL у тех, с кого разговор
-- начинается; у ответа стоит номер верхнего комментария — и только верхнего.
-- Ветка тут ровно одна вглубь: ответ на ответ приписывается тому же самому
-- верхнему (см. addComment в cf/src/library/comments.js). Так и задумано —
-- разговор под паком короткий, а дерево на пять уровней в него не помещается
-- ни по ширине, ни по смыслу: спорят там о самом паке, а не строят ветки.
CREATE TABLE IF NOT EXISTS comments (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	pack_key TEXT NOT NULL,
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	body TEXT NOT NULL,
	media TEXT,
	original TEXT,
	parent_id INTEGER,
	created_at INTEGER NOT NULL,
	edited_at INTEGER,
	deleted_at INTEGER,
	deleted_by INTEGER
);

-- Указатель составной и не случайно: страница пака спрашивает разом «чьи это»
-- и «в каком порядке», а живые от удалённых отделяет deleted_at. По одному
-- pack_key планировщик D1 (у которого нет sqlite_stat1 и который выбирает
-- указатель наугад) складывал бы найденное в память ради сортировки.
CREATE INDEX IF NOT EXISTS ix_comments_pack ON comments (pack_key, deleted_at, created_at);

-- А этот — для частоты отправки и для поиска дублей: оба вопроса задаются
-- про одного человека и про последние его строки (см. cf/src/library/spam.js).
CREATE INDEX IF NOT EXISTS ix_comments_user ON comments (user_id, created_at);

-- Ответы к странице разговора: сперва отбираются верхние комментарии, потом
-- одним запросом — все ответы к ним. Указатель ровно под этот второй вопрос:
-- «чьи это ответы, живые ли и в каком порядке».
CREATE INDEX IF NOT EXISTS ix_comments_parent ON comments (parent_id, deleted_at, created_at);

-- Лайки комментариев. Один человек — один лайк, отсюда и составной ключ:
-- второе нажатие снимает своё, а не добавляет ещё одно.
CREATE TABLE IF NOT EXISTS comment_likes (
	comment_id INTEGER NOT NULL REFERENCES comments (id) ON DELETE CASCADE,
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	liked_at INTEGER NOT NULL,
	PRIMARY KEY (comment_id, user_id)
);

CREATE INDEX IF NOT EXISTS ix_comment_likes_user ON comment_likes (user_id);

-- ————— наказания —————
--
-- Одна строка на человека, а не журнал: у наказания нет истории, у него есть
-- нынешнее состояние — «молчит до среды» или «забанен». Снятие удаляет строку.
--
-- kind: 'mute' — нельзя писать комментарии; 'ban' — нельзя ничего, что человек
-- оставляет от своего имени: ни комментариев, ни лайков, ни оценок.
-- until: до какого времени, NULL — бессрочно. Мут без срока тоже бывает,
-- и это не то же самое, что бан: бан снимает и оценки тоже.
CREATE TABLE IF NOT EXISTS punishments (
	user_id INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
	kind TEXT NOT NULL,
	until INTEGER,
	reason TEXT NOT NULL DEFAULT '',
	set_at INTEGER NOT NULL,
	set_by INTEGER
);

-- ————— паки, снятые с публикации —————
--
-- Сам запрет живёт не здесь, а в самой строке пака: у неё становится
-- status = 'hidden', и пак пропадает разом отовсюду — из выдачи, из поиска,
-- из счётчиков, из карты сайта, со своей страницы, — потому что все запросы
-- сайта и так спрашивают status = 'ok'. Ни одного нового условия в них
-- добавлять не пришлось, а значит, и ни одной лишней прочитанной строки:
-- у D1 они считаны по тарифу (см. cf/src/library/counts.js).
--
-- Тогда зачем таблица. Затем, что таблица packages приезжает из домашней базы
-- и переписывается заливкой (см. scripts/export-d1.js), а домашняя база про
-- снятые паки не знает вовсе: там нет ни модерации, ни посетителей. Первая же
-- заливка изменившегося пака вернула бы ему status = 'ok'. Здесь лежит список,
-- по которому запрет накладывается заново после каждой заливки — этим и занят
-- cf/hidden.sql, который выкладка прогоняет сразу за паками.
CREATE TABLE IF NOT EXISTS hidden_packs (
	pack_key TEXT PRIMARY KEY,
	reason TEXT NOT NULL DEFAULT '',
	hidden_at INTEGER NOT NULL,
	hidden_by INTEGER
);

-- ————— журнал: паки, ушедшие из выдачи или вернувшиеся в неё —————
--
-- Число паков у автора на карточке лежит готовым в статике, а статику собирает
-- только выкладка из дома. Паки же умирают, хоронятся, снимаются и признаются
-- копиями каждую ночь — прямо здесь, мимо сборки. Чтобы счёт не ждал выкладки,
-- каждый такой переход пишется сюда, и Worker поправляет готовое число на всё,
-- что сменилось после сборки (см. withPackMoves в cf/src/library/author-counts.js).
--
-- Пишут сюда не запросы, а триггеры на packages, и заводит их выкладка уже
-- после заливки паков (см. scripts/deploy/moves.js): полная заливка таблицу
-- packages пересоздаёт, а триггеры уходят вместе с ней.
--
-- was и now — статус до и после; в журнал идут только переходы, задевающие
-- 'ok'. writers — подписи пака на момент перехода: «подпись␟канон␟имя»
-- через ␞. authors — сырые подписи из поля пака: у удалённого пака строк
-- pack_authors к этой минуте уже нет (заливка сносит их первыми), и узнать
-- его авторов больше неоткуда. Старше девяноста дней строки триггер убирает сам.
CREATE TABLE IF NOT EXISTS pack_moves (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	id INTEGER NOT NULL,
	at INTEGER NOT NULL,
	was TEXT,
	now TEXT,
	writers TEXT,
	authors TEXT
);

CREATE INDEX IF NOT EXISTS ix_pack_moves_at ON pack_moves (at);

-- ————— уведомления —————
--
-- Колокольчик в шапке: кому и о чём сайт должен сказать, когда тот придёт
-- в следующий раз. Ни почты, ни пушей — только значок у профиля.
--
-- kind: 'comment' — написали под паком, чьё авторство за этим человеком
-- подтверждено; 'answer' — ответили ему самому, прямо под его комментарием;
-- 'reply' — в разговоре, где он и сам писал, появилось новое; 'like' — лайкнули
-- его комментарий; 'admin' — новый комментарий на сайте, это уведомление
-- получает хозяин.
--
-- 'answer' появился вместе с ответами в разговоре; до них ответить было нельзя
-- вовсе, и 'reply' значил ровно то, что значит сейчас, — «рядом с тобой
-- написали». Старые строки поэтому и остались при своём виде: он не поменял
-- смысла (см. cf/src/library/notifications.js).
--
-- Своих действий человек не получает: положить строку самому себе — значит
-- звенеть на собственный комментарий. Это отсекается при записи
-- (см. cf/src/library/notifications.js), а не здесь: условие с двумя колонками
-- одной таблицы SQLite в CHECK бы и принял, но объяснение ему место рядом
-- с тем, кто пишет.
--
-- read_at: когда прочитано, NULL — ещё нет. Прочитанное не стирается сразу
-- (человек открыл список и хочет посмотреть, что было), а подчищается
-- по сроку — иначе таблица растёт вечно.
CREATE TABLE IF NOT EXISTS notifications (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	kind TEXT NOT NULL,
	pack_key TEXT NOT NULL DEFAULT '',
	comment_id INTEGER,
	actor_id INTEGER,
	created_at INTEGER NOT NULL,
	read_at INTEGER,
	vod_id TEXT,
	channel TEXT
);

-- Указатель составной и ровно под тот вопрос, который задаётся на каждой
-- открытой странице: «сколько непрочитанного у этого человека». read_at
-- вторым полем — по нему и отсекается прочитанное, не поднимая его строк;
-- created_at третьим — список отдаётся свежим вперёд, и сортировать в памяти
-- уже нечего.
CREATE INDEX IF NOT EXISTS ix_notifications_user ON notifications (user_id, read_at, created_at);

-- А этот — для подчистки прочитанного по сроку: она спрашивает про всех разом
-- и только по времени.
CREATE INDEX IF NOT EXISTS ix_notifications_read ON notifications (read_at);


-- ————— оригинальные авторы, назначенные вручную —————
--
-- Второй способ признать авторство — рядом с тем, что уже есть.
--
-- Первый работает сам и ничего не спрашивает: человек входит через ВК, сайт
-- сверяет номер его страницы с тем, к которому обход свёл подпись, и паки
-- становятся его (см. cf/src/library/authorship.js). Способ этот лучший, но
-- работает он не для всех: подпись, встретившаяся у двух страниц ВК, остаётся
-- без номера; пак, выложенный в обсуждение не автором, а третьим лицом, тоже;
-- а у автора, который в ВК вовсе не заходит, номера нет и не будет.
--
-- Здесь — ручная развязка для таких случаев: хозяин сайта видит список
-- вошедших и назначает человеку подпись. Дальше всё то же самое, что и
-- у признанных через ВК: галочка у имени и уведомления о новых комментариях
-- под его паками.
--
-- author_key — подпись, сведённая к одному написанию (buildAuthorKey
-- в src/keys.js). Не canon_key нарочно: канон считает обход, и при следующей
-- заливке он может свести подпись к другому человеку — а назначение хозяина
-- обязано пережить заливку. Сопоставление подписи с каноном делается при
-- чтении, по той же таблице pack_authors, что и всё остальное.
--
-- Одному человеку можно назначить несколько подписей, и одна подпись может
-- принадлежать нескольким людям: паки пишут вдвоём, и обе галочки честные.
CREATE TABLE IF NOT EXISTS author_badges (
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	author_key TEXT NOT NULL,
	author_name TEXT NOT NULL DEFAULT '',
	granted_at INTEGER NOT NULL,
	granted_by INTEGER,
	PRIMARY KEY (user_id, author_key)
);

CREATE INDEX IF NOT EXISTS ix_author_badges_key ON author_badges (author_key);


-- ————— подписки на авторов —————

-- «Скажи мне, когда у него выйдет новый пак».
--
-- Ключ — canon_key, то есть человек, а не написание подписи: подписываются
-- на автора, а не на то, как он подписал один из своих файлов. Написаний
-- у него бывает несколько, и все они ведут к одному canon_key
-- (см. mergeAuthors в src/indexer/authors.js).
--
-- ————— зачем здесь seen_ts —————
--
-- Новый пак — это не событие, о котором сайту кто-то сообщает: паки приезжают
-- ночной заливкой базы целой пачкой, и никакого «мига появления» у них нет.
-- Значит, узнать о новом можно только сравнив: что у автора есть сейчас против
-- того, что было, когда подписчику про него говорили в последний раз. Это
-- сравнение и держит seen_ts — время самого свежего пака автора, о котором
-- этому подписчику уже сказано.
--
-- Заводится строка временем самого свежего пака автора на минуту подписки:
-- иначе первое же открытие сайта после подписки завалило бы человека
-- уведомлениями про все паки, которые он и так уже видел на странице автора.
CREATE TABLE IF NOT EXISTS author_subs (
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	author_key TEXT NOT NULL,
	author_name TEXT NOT NULL DEFAULT '',
	added_at INTEGER NOT NULL,
	seen_ts INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (user_id, author_key)
);

-- Для вопроса «сколько у автора подписчиков»: по первичному ключу отвечает
-- только «на кого подписан я».
CREATE INDEX IF NOT EXISTS ix_author_subs_key ON author_subs (author_key);


-- ————— описание пака словами автора —————

-- Описание пака на сайте — это текст сообщения из обсуждения ВК, тот самый,
-- которым его выложили (packages.comment_text). Меняться он не может: обход
-- перечитывает обсуждение каждую ночь и перезаписывает базу целиком.
--
-- Автору при этом сказать о своём паке чаще всего есть что: сообщение писалось
-- в спешке, там нет ни состава, ни правил, ни ссылки на продолжение. Здесь
-- и лежит то, что он написал взамен, — а заливка паков этой таблицы не касается
-- вовсе, как и оценок с отметками.
--
-- Ключ — общий ключ пака, тот же, по которому лежат оценки, отметки и разговор:
-- один и тот же файл бывает выложен в обсуждение дважды, и описание у него одно
-- на обе выкладки.
--
-- Кто написал — рядом: описание правит автор, но снять его должен уметь
-- и хозяин сайта, а для этого надо видеть, чьё оно.
CREATE TABLE IF NOT EXISTS pack_texts (
	pack_key TEXT PRIMARY KEY,
	body TEXT NOT NULL,
	user_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
	updated_at INTEGER NOT NULL
);

-- ————— автор о себе —————

-- Рассказ автора о себе и ссылки на его места в сети — то, что стоит на его
-- странице под именем.
--
-- Взяться этому в библиотеке неоткуда: про автора сайт знает ровно то, что
-- написано в поле <author> внутри .siq, — одну подпись и ничего больше. Всё
-- остальное на его странице сайт СЧИТАЕТ: сколько паков, сколько игр, какие
-- оценки. Сказать же о себе словами — «пишу музыкальные паки, вопросы шлите
-- в Discord» — до сих пор было негде.
--
-- Ключ — canon_key, человек, а не написание подписи: «Vieldy» и «vieldy_» —
-- один автор, и рассказ у него один на все свои файлы (см. mergeAuthors
-- в src/indexer/authors.js). По той же причине ключ здесь тот же, что
-- у подписки на автора (author_subs выше).
--
-- Ссылок ровно две, и обе отдельными колонками, а не списком: значков на
-- странице автора два — Discord и Steam, — и каждый из них или есть, или нет.
-- Список «ссылка + подпись» превратил бы страницу автора в место, куда пишут
-- что угодно и сколько угодно; именованные колонки этого не позволяют
-- по устройству. Что можно положить в каждую, решает не база, а проверка
-- при записи (см. cf/src/library/about.js): чужой адрес сюда не ложится вовсе.
--
-- Кто написал — рядом, и ровно затем же, зачем в pack_texts: правит рассказ
-- сам автор, а снять его должен уметь и хозяин сайта.
CREATE TABLE IF NOT EXISTS author_texts (
	author_key TEXT PRIMARY KEY,
	body TEXT NOT NULL DEFAULT '',
	discord TEXT NOT NULL DEFAULT '',
	steam TEXT NOT NULL DEFAULT '',
	twitch TEXT NOT NULL DEFAULT '',
	youtube TEXT NOT NULL DEFAULT '',
	vk TEXT NOT NULL DEFAULT '',
	user_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
	updated_at INTEGER NOT NULL
);

-- ————— ник, выбранный автором —————
--
-- Под каким из своих написаний автор стоит на сайте. Выбирают только из
-- подписей своих же паков и только тот, чьи паки все выложены с одной его
-- страницы ВК и написаны без соавторов (см. src/author-names.js).
--
-- Ключ — номер страницы ВК, а не canon_key: канон каждую ночь считает обход
-- заново, а страница, с которой выложены паки, у человека та же. Проверяются
-- условия не при записи только, а при каждом применении: выложил автор
-- совместный пак — выбор перестаёт действовать сам.
--
-- Колонки те же, что у копии этой таблицы дома (AUTHOR_NAMES_TABLE_SQL
-- в src/author-names.js): выкладка забирает её туда целиком, чтобы сборка
-- статики звала автора так же, как сайт. Ссылка на users — только здесь:
-- посетителей дома нет.
CREATE TABLE IF NOT EXISTS author_names (
	vk_id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	user_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
	updated_at INTEGER NOT NULL
);

-- ————— ручные правила развязки авторов (Контур 3) —————
--
-- Три вида правил, которые хозяин сайта задаёт в /admin → «Авторы»
-- (см. src/author-rules.js и cf/src/library/author-rules-admin.js):
--   • split_account — не сливать разные подписи одного аккаунта ВК/Steam
--                     (source_key: 'vk:863765889' или 'steam:7656…');
--   • merge         — свести профиль source_key в профиль target_key
--                     (например, 'lord_buba' → 'lord');
--   • override      — задать ручное имя (display_name) и/или фиксированный
--                     URL-слаг (custom_slug) для canon_key.
--
-- Заливка паков эту таблицу не трогает; перед сборкой статики и шагом
-- mergeAuthors её копия приезжает домой (scripts/deploy/author-rules.js).
CREATE TABLE IF NOT EXISTS author_rules (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	kind TEXT NOT NULL,
	source_key TEXT NOT NULL,
	target_key TEXT,
	display_name TEXT,
	custom_slug TEXT,
	note TEXT NOT NULL DEFAULT '',
	updated_at INTEGER NOT NULL,
	updated_by INTEGER REFERENCES users (id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_author_rules_kind_source
	ON author_rules (kind, source_key);

-- ————— друзья —————
--
-- Одна строка на направление: «я позвал его». Дружба считается состоявшейся,
-- когда есть обе строки, — то есть подтверждение хранится не признаком,
-- а встречной строкой.
--
-- Почему так, а не колонкой state на одной строке. Вопросов к этой таблице
-- три, и все три задаются про одного человека: «кого я позвал», «кто позвал
-- меня», «с кем у нас взаимно». Направленные строки отвечают на первые два
-- по первичному ключу и по указателю, а на третий — их пересечением; строка
-- же с состоянием заставляла бы каждый из трёх вопросов смотреть в обе колонки
-- сразу, то есть читать вдвое больше.
--
-- Своей строки к себе не бывает: она не значила бы ничего, а в списке друзей
-- человек видел бы сам себя.
CREATE TABLE IF NOT EXISTS friends (
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	friend_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, friend_id)
);

-- Для вопроса «кто позвал меня»: по первичному ключу отвечает только обратный.
CREATE INDEX IF NOT EXISTS ix_friends_back ON friends (friend_id);

-- ————— настройки посетителя —————
--
-- Пока настройка одна: закрыть от чужих глаз свои списки паков — сыгранное,
-- запланированное и оценки. Списки эти видны на публичной странице человека
-- и друзьям на карточках паков, и «пусть никто не видит, во что я играл» —
-- просьба, на которую сайт обязан уметь отвечать.
--
-- Строка заводится при первой же правке; её отсутствие и есть значение
-- по умолчанию — «видно всем». Отдельная таблица, а не колонки в users,
-- потому что users переписывается входом (имя и аватар обновляются с каждым
-- приходом), и настройке там не место.
--
-- notify_comments, notify_streams — звенеть ли колокольчику о разговоре
-- под своим паком и о своём паке на стриме Twitch (панель «Уведомления»
-- в настройках профиля). По умолчанию звенит.
--
-- plagiarism_immunity — иммунитет паков хозяина сайта от плагиата: все его
-- паки считаются истинно оригинальными (показывается и меняется только хозяину
-- в настройках профиля, читается шагом plagiarism через scripts/deploy/immunity.js).
--
-- admin_mode — показывать ли хозяину сайта функции администратора (по умолчанию 1;
-- при 0 сайт выглядит и работает как с обычного аккаунта, кроме самого переключателя
-- в настройках учётной записи).
CREATE TABLE IF NOT EXISTS user_settings (
	user_id INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
	private_lists INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	notify_comments INTEGER NOT NULL DEFAULT 1,
	notify_streams INTEGER NOT NULL DEFAULT 1,
	plagiarism_immunity INTEGER NOT NULL DEFAULT 1,
	admin_mode INTEGER NOT NULL DEFAULT 1,
	hide_support_btn INTEGER NOT NULL DEFAULT 0,
	default_hide_played INTEGER NOT NULL DEFAULT 0,
	default_show_steam INTEGER NOT NULL DEFAULT 0,
	notify_achievements INTEGER NOT NULL DEFAULT 1
);


-- ————— заказы паков —————
--
-- Доска «Заказать пак»: человек пишет, какой пак ему нужен и сколько он готов
-- за него заплатить, а авторы откликаются по его ссылке на контакты. Сам сайт
-- в сделке не участвует — ни денег, ни переписки здесь нет, только объявление
-- (см. cf/src/library/orders.js).
--
-- topic — ключ типа пака из тех, что есть на сайте (mixed, anime, …, misc;
-- см. TOPICS и EXTRA_TOPICS в src/names.js). price — рубли, целым числом.
-- Снятый заказ стирается строкой, а не помечается: хранить его незачем.
CREATE TABLE IF NOT EXISTS pack_orders (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	title TEXT NOT NULL,
	topic TEXT NOT NULL,
	price INTEGER NOT NULL,
	description TEXT NOT NULL,
	contact TEXT NOT NULL,
	created_at INTEGER NOT NULL
);

-- Доска читается от свежих к старым, а свои заказы считаются перед новым
CREATE INDEX IF NOT EXISTS ix_pack_orders_created ON pack_orders (created_at);
CREATE INDEX IF NOT EXISTS ix_pack_orders_user ON pack_orders (user_id);

-- ————— ключи API —————
--
-- Кому открыто хранилище в формате SIStorage — тот же поиск, справочники
-- и паки, что у сайта, но для чужого сервера (см. cf/src/sistorage/api.js).
-- Ключ выдаёт хозяин сайта в /admin учётной записи человека: так видно, чей он,
-- и отзывается он одной строкой, без смены чего-либо у остальных.
--
-- Сам ключ здесь не лежит — только его sha256, как у сессий: утёкшая база
-- не должна давать доступа к API. tail — последние четыре знака, чтобы в списке
-- было видно, какой из ключей человека какой.
--
-- Отозванный ключ не стирается, а помечается: в списке остаётся, кому и когда
-- он был выдан (см. cf/src/library/api-keys.js).
CREATE TABLE IF NOT EXISTS api_keys (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	key_hash TEXT NOT NULL UNIQUE,
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	note TEXT NOT NULL DEFAULT '',
	tail TEXT NOT NULL DEFAULT '',
	label TEXT NOT NULL DEFAULT '',
	scopes TEXT NOT NULL DEFAULT 'catalog:read',
	created_at INTEGER NOT NULL,
	created_by INTEGER,
	revoked_at INTEGER,
	last_used_at INTEGER
);

-- Профиль разработчика API (тариф, карточка проекта, лимиты, блокировка).
-- Строка заводится при первой регистрации проекта или выдаче доступа админом
-- (см. cf/src/library/api-keys.js).
CREATE TABLE IF NOT EXISTS api_access (
	user_id INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
	note TEXT NOT NULL DEFAULT '',
	granted_at INTEGER NOT NULL,
	granted_by INTEGER,
	tier TEXT NOT NULL DEFAULT 'standard',
	blocked INTEGER NOT NULL DEFAULT 0,
	blocked_reason TEXT NOT NULL DEFAULT '',
	project_name TEXT NOT NULL DEFAULT '',
	project_kind TEXT NOT NULL DEFAULT '',
	project_url TEXT NOT NULL DEFAULT '',
	contact TEXT NOT NULL DEFAULT '',
	custom_rpm INTEGER,
	custom_rpd INTEGER,
	partner_requested_at INTEGER,
	partner_note TEXT NOT NULL DEFAULT '',
	tos_accepted_at INTEGER
);

-- Действующий ключ человека ищется по нему самому
CREATE INDEX IF NOT EXISTS ix_api_keys_user ON api_keys (user_id, revoked_at);

-- ————— состояние самого сайта —————

-- Одна строка на признак: сейчас в ней живёт единственный — идут ли технические
-- работы (см. cf/src/library/status.js). Ключ и значение, а не колонка на каждый
-- признак, потому что признаки эти появляются и исчезают, а менять схему боевой
-- базы ради одного логического значения — работа несоразмерная.
--
-- Значение — строка JSON: { on, note, since }. Разбирает её тот, кто читает;
-- базе она безразлична.
--
-- Пишет сюда выкладка, напрямую через D1 REST (см. scripts/deploy/works.js),
-- и заливка паков этой таблицы не касается вовсе — как и таблиц посетителей.
CREATE TABLE IF NOT EXISTS site_state (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);

-- ————— стримы Twitch под паками —————

-- Какие записи Twitch уже просмотрены и чем кончилось — чтобы не смотреть
-- дважды. Пишет только обход стримов (scripts/twitch.js, src/twitch/store.js);
-- он же заводит таблицу сам перед записью: выкладка схему не применяет.
--
-- status: done — просмотрена; error — не вышло (повтор, пока tries < 3);
-- subonly — только для подписчиков; gone — удалена. Другой plan_key
-- (версия сверки) — повод смотреть заново, пока запись жива.
CREATE TABLE IF NOT EXISTS twitch_vods (
	vod_id TEXT PRIMARY KEY,
	channel TEXT NOT NULL,
	title TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL,
	length_s INTEGER NOT NULL,
	source TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL,
	frames INTEGER NOT NULL DEFAULT 0,
	plan_key TEXT,
	scanned_at INTEGER,
	tries INTEGER NOT NULL DEFAULT 0,
	error TEXT,
	views INTEGER,
	signs INTEGER
);

CREATE INDEX IF NOT EXISTS ix_twitch_vods_created ON twitch_vods (created_at);

-- Паки, сыгранные на стримах Twitch: что нашёл обход стримов на записи.
-- Пишет тот же обход (src/twitch/store.js) и сам же заводит таблицу; читает
-- страница пака (cf/src/library/streams.js) — нет таблицы, и полосы нет.
--
-- alive = 1 — запись жива и стоит в полосе со ссылкой на минуту игры;
-- alive = 0 — Twitch её удалил (VOD живут 7–60 дней): строка остаётся
-- историей и статистикой «играли на стримах N раз». pack_key — copy_of ?? id.
--
-- marks — что держалось на экране всю игру, кроме тем пака: ники игроков
-- на табло, подписи оверлея (слова через пробел); game — метка игры: у строк
-- одной совместной трансляции она одна. Сверяет и ставит их обход стримов
-- (src/twitch/marks.js, linkGames в src/twitch/store.js). Пусто — запись
-- сама по себе игра; так и у строк, записанных до 13.11.2026.
CREATE TABLE IF NOT EXISTS pack_streams (
	vod_id TEXT NOT NULL,
	pack_key TEXT NOT NULL,
	channel TEXT NOT NULL,
	channel_name TEXT,
	played_at INTEGER NOT NULL,
	t_from INTEGER NOT NULL,
	t_to INTEGER NOT NULL,
	themes INTEGER NOT NULL,
	alive INTEGER NOT NULL DEFAULT 1,
	checked_at INTEGER NOT NULL,
	marks TEXT,
	game TEXT,
	host_bot INTEGER,
	PRIMARY KEY (vod_id, pack_key)
);

CREATE INDEX IF NOT EXISTS ix_pack_streams_pack ON pack_streams (pack_key, alive, played_at);
CREATE INDEX IF NOT EXISTS ix_pack_streams_alive_played ON pack_streams (alive, played_at DESC, vod_id);
CREATE INDEX IF NOT EXISTS ix_pack_streams_channel ON pack_streams (channel, alive, played_at DESC);

-- Каналы, замеченные в живой категории SIGame и RU Just Chatting (по заголовку/тегам)
-- поллером Worker'а (см. cf/src/twitch-live.js, расписание */10 * * * *). Ловит даже мелкие
-- каналы с 0–1 зрителем, которые SullyGnome отсекает, и тех, у кого SIGame
-- шла не первой игрой стрима. Старые строки (старше 61 дня) чистит ночной cron.
CREATE TABLE IF NOT EXISTS twitch_seen_channels (
	channel TEXT PRIMARY KEY,
	seen_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_twitch_seen_at ON twitch_seen_channels (seen_at);

-- Окна живых стримов Just Chatting с заголовком или тегом SIGame: если стример
-- позже сменил название стрима на другую игру, обход всё равно знает, в каком
-- часу внутри VOD шла SIGame. Старые строки чистит ночной cron.
CREATE TABLE IF NOT EXISTS twitch_seen_windows (
	channel TEXT NOT NULL,
	stream_id TEXT NOT NULL,
	first_seen INTEGER NOT NULL,
	last_seen INTEGER NOT NULL,
	PRIMARY KEY (channel, stream_id)
);

CREATE INDEX IF NOT EXISTS ix_twitch_seen_windows_last ON twitch_seen_windows (last_seen);

-- Служебный кэш поллера Twitch Helix: app access token (helix_token, с запасом
-- по сроку) и идентификатор игры SIGame (sigame_game_id, бессрочно), чтобы
-- обычный запуск cron делал ровно один запрос к api.twitch.tv/helix/streams.
CREATE TABLE IF NOT EXISTS twitch_kv (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	expires_at INTEGER
);

-- ————— конкурс паков —————
--
-- Паки попадают в конкурс автоматически из библиотеки по хештегам и словам
-- (см. cf/src/library/contest-packs.js), без ручной загрузки файлов.
-- contest_id — какой это конкурс ('newyear-2026'): его задаёт хозяин в /admin,
-- и страница показывает работы только текущего.

-- Жюри. Роль без привязки к конкурсу: хозяин назначает и снимает руками
CREATE TABLE IF NOT EXISTS jury (
	user_id INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
	added_at INTEGER NOT NULL
);

-- Отметки жюри для паков из библиотеки, попавших в конкурс по хештегам и словам
-- (см. cf/src/library/contest-packs.js).
CREATE TABLE IF NOT EXISTS contest_pack_scores (
	contest_id TEXT NOT NULL,
	package_id INTEGER NOT NULL,
	jury_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	played INTEGER NOT NULL DEFAULT 0,
	score INTEGER CHECK (score BETWEEN 1 AND 10),
	note TEXT NOT NULL DEFAULT '',
	pros TEXT NOT NULL DEFAULT '',
	cons TEXT NOT NULL DEFAULT '',
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (contest_id, package_id, jury_id)
);

CREATE INDEX IF NOT EXISTS ix_contest_pack_scores_contest ON contest_pack_scores (contest_id);
CREATE INDEX IF NOT EXISTS ix_contest_pack_scores_jury ON contest_pack_scores (jury_id, package_id);

-- Паки, исключённые организатором из конкретного конкурса (например, хештег
-- попал в описание случайно или работа не соответствует условиям).
CREATE TABLE IF NOT EXISTS contest_excluded (
	contest_id TEXT NOT NULL,
	package_id INTEGER NOT NULL,
	excluded_at INTEGER NOT NULL,
	PRIMARY KEY (contest_id, package_id)
);

-- Паки, убранные организатором из отбора жюри (заведомо слабые работы, которые
-- жюри нет смысла играть и оценивать). Для обычных посетителей ничего не меняется —
-- пак остаётся в общем списке; разделение видно только жюри и хозяину сайта
-- (см. cf/src/library/contest-packs.js).
CREATE TABLE IF NOT EXISTS contest_rejected (
	contest_id TEXT NOT NULL,
	package_id INTEGER NOT NULL,
	rejected_by INTEGER,
	rejected_at INTEGER NOT NULL,
	PRIMARY KEY (contest_id, package_id)
);

-- Заявки админа на точечный перескан пака выбранной моделью Gemini
-- (см. cf/src/library/rescan.js и scripts/deploy/rescan.js).
CREATE TABLE IF NOT EXISTS pack_rescans (
	pack_id INTEGER PRIMARY KEY,
	model TEXT NOT NULL,
	requested_by INTEGER NOT NULL,
	requested_at INTEGER NOT NULL,
	status TEXT NOT NULL DEFAULT 'pending',
	done_at INTEGER,
	error TEXT
);

-- ————— записи «Своей игры» на YouTube —————
--
-- Рядом с twitch_vods: сканер YouTube (scripts/youtube.js, src/youtube/)
-- смотрит ролики напрямую через Gemini Video API и складывает найденные паки
-- в ту же таблицу pack_streams с префиксом vod_id = 'yt:' || video_id.
--
-- youtube_videos — какие ролики уже просмотрены (status: done | error | gone | restricted),
-- сколько запросов и входных токенов ушло, сколько просмотров и можно ли
-- встраивать видео рамкой (embeddable, age_restricted).
CREATE TABLE IF NOT EXISTS youtube_videos (
	video_id TEXT PRIMARY KEY,
	channel_id TEXT NOT NULL,
	channel_title TEXT NOT NULL DEFAULT '',
	title TEXT NOT NULL DEFAULT '',
	published_at INTEGER NOT NULL,
	length_s INTEGER NOT NULL,
	source TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL,
	calls INTEGER NOT NULL DEFAULT 0,
	tokens_in INTEGER NOT NULL DEFAULT 0,
	signs INTEGER,
	plan_key TEXT,
	scanned_at INTEGER,
	tries INTEGER NOT NULL DEFAULT 0,
	error TEXT,
	views INTEGER,
	embeddable INTEGER NOT NULL DEFAULT 1,
	age_restricted INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS ix_youtube_videos_pub ON youtube_videos (published_at);
CREATE INDEX IF NOT EXISTS ix_youtube_videos_ch ON youtube_videos (channel_id);

-- Известные YouTube-каналы с SIGame: найденные поиском, подтверждённые
-- сканером и подтянутые из socialMedias Twitch-стримеров.
CREATE TABLE IF NOT EXISTS youtube_channels (
	channel_id TEXT PRIMARY KEY,
	title TEXT NOT NULL DEFAULT '',
	handle TEXT,
	twitch_login TEXT,
	source TEXT NOT NULL DEFAULT '',
	sigame_videos INTEGER NOT NULL DEFAULT 0,
	last_checked_at INTEGER,
	added_at INTEGER NOT NULL
);

-- ————— модерация Мастерской Steam (плагиат и дубликаты) —————
--
-- Отметки разбора элементов Мастерской хозяином сайта (см. steam-moderation-plan.md).
-- Живут только в D1 и не стираются заливкой паков (как hidden_packs):
--   • banned_steam — забанен в Мастерской Steam; ежечасный steam-scan сверяет
--     эти steam_id через GetPublishedFileDetails и окончательно хоронит их в sibase.db;
--   • approved     — оправдан / свои вопросы; запоминает hcontent файла на момент
--     проверки: если автор обновит пак новым файлом, пак вернётся на проверку;
--   • snoozed      — отложен на потом.
CREATE TABLE IF NOT EXISTS steam_mod_marks (
	steam_id TEXT PRIMARY KEY,
	package_id INTEGER,
	status TEXT NOT NULL,
	reason TEXT NOT NULL DEFAULT '',
	hcontent TEXT,
	marked_at INTEGER NOT NULL,
	marked_by INTEGER
);

CREATE INDEX IF NOT EXISTS ix_steam_mod_status ON steam_mod_marks (status, marked_at);

-- Ручные связки «SteamID64 автора ↔ страница ВК / подпись автора», которые
-- хозяин сайта задаёт на карточке или в /admin → Мастерская. Шаг plagiarism
-- забирает их из D1 (см. scripts/deploy/steam-mod.js) и навсегда снимает
-- ложный плагиат со всех паков этого автора.
--
-- target_kind: 'vk_url' (https://vk.com/id…) | 'canon_key' | 'author_key'.
CREATE TABLE IF NOT EXISTS steam_author_links (
	creator_id TEXT NOT NULL,
	target_kind TEXT NOT NULL,
	target_value TEXT NOT NULL,
	note TEXT NOT NULL DEFAULT '',
	linked_at INTEGER NOT NULL,
	linked_by INTEGER,
	PRIMARY KEY (creator_id, target_kind, target_value)
);

CREATE INDEX IF NOT EXISTS ix_steam_author_links_creator ON steam_author_links (creator_id);

-- Просмотренные записи стримов и видео на уровне учётной записи: чтобы отметка
-- «просмотрено» синхронизировалась между устройствами (компьютер, телефон).
-- watch_key — тот же ключ, что собирает streamWatchKey(vod, packId) в web/twitch-player.js.
CREATE TABLE IF NOT EXISTS watched_streams (
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	watch_key TEXT NOT NULL,
	watched_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, watch_key)
);

CREATE INDEX IF NOT EXISTS ix_watched_streams_user ON watched_streams (user_id, watched_at DESC);

-- ————— внешние видеоплощадки (VK Видео Live, VK Видео, Rutube) —————
--
-- Единая пара таблиц для всех HLS-площадок: сканеры (src/vklive/, src/vkvideo/,
-- src/rutube/) складывают найденные паки в ту же pack_streams с префиксом
-- vod_id ('vkl:...', 'vk:...', 'rt:...'), а метаданные записи и готовый embed_url
-- (в том числе с hash для VK Видео) хранят здесь.
CREATE TABLE IF NOT EXISTS ext_videos (
	vod_id TEXT PRIMARY KEY,
	platform TEXT NOT NULL,
	channel_id TEXT NOT NULL,
	channel_title TEXT NOT NULL DEFAULT '',
	title TEXT NOT NULL DEFAULT '',
	published_at INTEGER NOT NULL,
	length_s INTEGER NOT NULL,
	source TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL,
	frames INTEGER NOT NULL DEFAULT 0,
	signs INTEGER,
	plan_key TEXT,
	scanned_at INTEGER,
	tries INTEGER NOT NULL DEFAULT 0,
	error TEXT,
	views INTEGER,
	embed_url TEXT,
	embeddable INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS ix_ext_videos_plat_pub ON ext_videos (platform, published_at);
CREATE INDEX IF NOT EXISTS ix_ext_videos_ch ON ext_videos (platform, channel_id);

-- Кэш редкости достижений (сколько зарегистрированных пользователей имеют
-- каждое достижение уровня I+ и сколько всего пользователей в таблице users).
-- Обновляется лениво раз в 6 часов в cf/src/library/achievement-rarity.js.
CREATE TABLE IF NOT EXISTS achievement_rarity (
	role TEXT NOT NULL,
	ach_id TEXT NOT NULL,
	holders INTEGER NOT NULL,
	total_users INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (role, ach_id)
);

-- Снимок открытых достижений пользователя: хранит дату первого открытия,
-- максимальный достигнутый уровень (защита от повторных плашек при снятии отметки)
-- и последний уровень, о котором пользователь уже получил Steam-плашку.
CREATE TABLE IF NOT EXISTS user_achievements (
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	role TEXT NOT NULL,
	ach_id TEXT NOT NULL,
	level INTEGER NOT NULL,
	max_level INTEGER NOT NULL,
	notified_level INTEGER NOT NULL DEFAULT 0,
	unlocked_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, role, ach_id)
);

CREATE INDEX IF NOT EXISTS ix_user_ach_pending
	ON user_achievements (user_id, notified_level, level)
	WHERE level > notified_level;

-- Известные каналы внешних площадок: из категории SIGame, поиска, live-поллера
-- и моста из socialMedias Twitch-стримеров.
CREATE TABLE IF NOT EXISTS ext_channels (
	platform TEXT NOT NULL,
	channel_id TEXT NOT NULL,
	title TEXT NOT NULL DEFAULT '',
	twitch_login TEXT,
	source TEXT NOT NULL DEFAULT '',
	sigame_videos INTEGER NOT NULL DEFAULT 0,
	last_checked_at INTEGER,
	added_at INTEGER NOT NULL,
	PRIMARY KEY (platform, channel_id)
);

-- ————— счётчик запросов к API (внешний SIStorage и внутренний /api/*) —————
--
-- Показывает хозяину сайта в /admin → «Запросы API», куда уходят запросы,
-- сколько их в день, на какие методы и сколько шлёт каждый внешний ключ
-- (см. cf/src/library/api-metrics.js).
--
-- Пишется не на каждый запрос, а пачками из памяти изолята через ctx.waitUntil
-- (раз в ~15 секунд или каждые 50 обращений), поэтому на скорость ответа не влияет
-- и почти не тратит записи D1. Старше 60 дней подчищается ежедневным cron.
CREATE TABLE IF NOT EXISTS api_daily_stats (
	day TEXT NOT NULL,
	scope TEXT NOT NULL,
	endpoint TEXT NOT NULL,
	key_id INTEGER NOT NULL DEFAULT 0,
	hits INTEGER NOT NULL DEFAULT 0,
	cached INTEGER NOT NULL DEFAULT 0,
	errors INTEGER NOT NULL DEFAULT 0,
	errors_4xx INTEGER NOT NULL DEFAULT 0,
	errors_5xx INTEGER NOT NULL DEFAULT 0,
	bytes INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (day, scope, endpoint, key_id)
);

CREATE INDEX IF NOT EXISTS ix_api_daily_stats_day ON api_daily_stats (day);

-- Готовые списки похожих паков по всей тематике (см. scripts/build-neighbors.js
-- и cf/src/library/neighbors.js). Хранятся в SQLite вместо 113 файлов статики.
-- data — v1 (контроль A/B), data_v2 — v2 (новый алгоритм Фаз 1 и 3).
CREATE TABLE IF NOT EXISTS pack_neighbors (
	package_id INTEGER PRIMARY KEY REFERENCES packages (id) ON DELETE CASCADE,
	data TEXT NOT NULL,
	data_v2 TEXT,
	updated_at INTEGER NOT NULL DEFAULT 0
);

-- Семантические эмбеддинги паков (gemini-embedding-2, 256-dim int8 ≈ 3,8 МБ на всю базу).
-- Заполняется инкрементально (scripts/build-embeddings.js) и читается build-neighbors.js.
CREATE TABLE IF NOT EXISTS pack_embeddings (
	package_id INTEGER PRIMARY KEY REFERENCES packages (id) ON DELETE CASCADE,
	model TEXT NOT NULL,
	dim INTEGER NOT NULL,
	vec BLOB NOT NULL,
	text_hash TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);

-- Внутренний контур обратной связи блока «Похожие паки» (cf/src/library/similar-feedback.js):
-- клики, конверсии (скачивания/запуски/отметки) и быстрые возвраты (pogo) по парам и алгоритмам.
CREATE TABLE IF NOT EXISTS similar_feedback (
	day TEXT NOT NULL,
	src_id INTEGER NOT NULL,
	dst_id INTEGER NOT NULL,
	part TEXT NOT NULL DEFAULT 'similar',
	rare INTEGER NOT NULL DEFAULT 0,
	algo TEXT NOT NULL DEFAULT 'v1',
	clicks INTEGER NOT NULL DEFAULT 0,
	converts INTEGER NOT NULL DEFAULT 0,
	pogos INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (day, src_id, dst_id, part, rare, algo)
);

CREATE INDEX IF NOT EXISTS ix_similar_feedback_day ON similar_feedback (day);
CREATE INDEX IF NOT EXISTS ix_similar_feedback_algo ON similar_feedback (algo, day);
CREATE INDEX IF NOT EXISTS ix_similar_feedback_pair ON similar_feedback (src_id, dst_id);

-- Видимые показы блока «Похожие паки» по дням, тематикам, раскладкам и алгоритмам (для Viewable CTR/CTD).
CREATE TABLE IF NOT EXISTS similar_daily_views (
	day TEXT NOT NULL,
	topic TEXT NOT NULL DEFAULT '',
	algo TEXT NOT NULL DEFAULT 'v1',
	layout TEXT NOT NULL DEFAULT 'side',
	views INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (day, topic, algo, layout)
);

CREATE INDEX IF NOT EXISTS ix_similar_daily_views_day ON similar_daily_views (day);

-- ————— чат «Написать админу» (хранится строго 14 дней) —————
--
-- На боевом VPS эти таблицы живут в отдельной изолированной базе support.db
-- (вне горячих бэкапов и state.tgz, с PRAGMA secure_delete = ON; см. scripts/vps/support-db.js).
-- Здесь они продублированы для fallback-режима на единой базе (dev / Wrangler / D1).
CREATE TABLE IF NOT EXISTS support_threads (
	user_id INTEGER PRIMARY KEY,
	created_at INTEGER NOT NULL,
	last_msg_at INTEGER NOT NULL,
	user_read_at INTEGER NOT NULL DEFAULT 0,
	admin_read_at INTEGER NOT NULL DEFAULT 0,
	blocked INTEGER NOT NULL DEFAULT 0,
	blocked_at INTEGER
);

CREATE INDEX IF NOT EXISTS ix_support_threads_last ON support_threads (last_msg_at DESC);

CREATE TABLE IF NOT EXISTS support_messages (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	user_id INTEGER NOT NULL,
	from_admin INTEGER NOT NULL,
	admin_id INTEGER,
	body TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	edited_at INTEGER
);

CREATE INDEX IF NOT EXISTS ix_support_msg_user ON support_messages (user_id, id DESC);
CREATE INDEX IF NOT EXISTS ix_support_msg_expires ON support_messages (expires_at);

CREATE TABLE IF NOT EXISTS support_reactions (
	message_id INTEGER NOT NULL,
	from_admin INTEGER NOT NULL,
	emoji TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (message_id, from_admin)
);

CREATE INDEX IF NOT EXISTS ix_support_react_msg ON support_reactions (message_id);

-- ————— модерация паков 18+ и мемность (nsfw-moderation.md, шаги М3–М6) —————
--
-- Хранятся отдельными таблицами (в packages уже 99–100 колонок из 100 в D1).
-- Заливка паков эти таблицы не стирает; пишет в них конвейер модерации
-- (scripts/moderation.js, scripts/memes-text.js, src/moderation/store.js).
-- Ручные решения (manual_state, manual_by, manual_at, …) автопрогоном не затираются.

CREATE TABLE IF NOT EXISTS pack_moderation (
	pack_key TEXT PRIMARY KEY,
	state TEXT NOT NULL,
	level TEXT NOT NULL DEFAULT 'clean',
	algo_ver INTEGER NOT NULL,
	content_key TEXT,
	checked_at INTEGER NOT NULL,
	files_total INTEGER NOT NULL DEFAULT 0,
	files_checked INTEGER NOT NULL DEFAULT 0,
	files_unread INTEGER NOT NULL DEFAULT 0,
	summary TEXT,
	manual_state TEXT,
	manual_by INTEGER,
	manual_at INTEGER,
	manual_note TEXT,
	manual_content_key TEXT
);

CREATE INDEX IF NOT EXISTS ix_pack_mod_state ON pack_moderation (state, checked_at);

CREATE TABLE IF NOT EXISTS pack_findings (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	pack_key TEXT NOT NULL,
	round INTEGER NOT NULL,
	theme INTEGER NOT NULL,
	question INTEGER NOT NULL,
	side TEXT NOT NULL,
	file TEXT NOT NULL DEFAULT '',
	timecode INTEGER,
	sha256 TEXT NOT NULL DEFAULT '',
	level TEXT NOT NULL,
	category TEXT NOT NULL,
	status TEXT NOT NULL,
	first_detector TEXT,
	first_result TEXT,
	confirm_detector TEXT,
	confirm_result TEXT,
	algo_ver INTEGER NOT NULL,
	found_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_pack_findings_pack ON pack_findings (pack_key);

CREATE TABLE IF NOT EXISTS pack_memes (
	pack_key TEXT PRIMARY KEY,
	text_share REAL,
	media_share REAL,
	total_share REAL NOT NULL DEFAULT 0,
	meme_questions INTEGER NOT NULL DEFAULT 0,
	total_questions INTEGER NOT NULL DEFAULT 0,
	state TEXT NOT NULL DEFAULT 'plain',
	algo_ver INTEGER NOT NULL,
	content_key TEXT,
	checked_at INTEGER NOT NULL,
	manual_state TEXT,
	manual_by INTEGER,
	manual_at INTEGER
);

CREATE INDEX IF NOT EXISTS ix_pack_memes_state ON pack_memes (state, total_share DESC);

-- ————— неиграбельные паки (одни и те же вопросы / пустые вопросы) —————
-- Хранятся отдельной таблицей (в packages уже 99–100 колонок из 100 в D1).
-- Скрываются по умолчанию только в библиотеке, оставаясь на странице автора,
-- в личных списках и по прямой ссылке /pack/…. Ручные решения (manual_*)
-- автопрогоном не затираются (см. src/unplayable.js, cf/src/library/unplayable.js).
CREATE TABLE IF NOT EXISTS pack_unplayable (
	pack_key TEXT PRIMARY KEY,
	state TEXT NOT NULL DEFAULT 'unplayable',
	reason TEXT NOT NULL,
	question_count INTEGER NOT NULL DEFAULT 0,
	unique_questions INTEGER NOT NULL DEFAULT 0,
	dup_questions INTEGER NOT NULL DEFAULT 0,
	empty_questions INTEGER NOT NULL DEFAULT 0,
	max_same INTEGER NOT NULL DEFAULT 0,
	content_key TEXT,
	checked_at INTEGER NOT NULL,
	manual_state TEXT,
	manual_reason TEXT,
	manual_by INTEGER,
	manual_at INTEGER,
	manual_content_key TEXT
);

CREATE INDEX IF NOT EXISTS ix_pack_unplayable_state
	ON pack_unplayable (state, manual_state);

-- ————— самые частые вопросы библиотеки (/stats) —————
-- Наполняется фоновым шагом src/indexer/common-questions.js; страница /stats
-- читает готовый топ за < 1 мс без сканирования pack_prints в рантайме.
CREATE TABLE IF NOT EXISTS library_common_questions (
	fp TEXT NOT NULL,
	media_bytes INTEGER NOT NULL DEFAULT 0,
	kind TEXT NOT NULL,
	authors_count INTEGER NOT NULL,
	packs_count INTEGER NOT NULL,
	recent_180 INTEGER NOT NULL DEFAULT 0,
	first_ts INTEGER,
	top_theme TEXT NOT NULL DEFAULT '',
	sample_pack_id INTEGER,
	sample_packs TEXT NOT NULL DEFAULT '[]',
	text TEXT,
	answer TEXT,
	media_kind TEXT,
	media_name TEXT,
	obscene INTEGER NOT NULL DEFAULT 0,
	hidden INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (fp, media_bytes)
);

CREATE INDEX IF NOT EXISTS ix_common_q_rank
	ON library_common_questions (kind, hidden, obscene, authors_count DESC, packs_count DESC);

-- ————— ежемесячные снимки позиций авторов (/authors) —————
-- Одна строка — один снимок (обычно 1-е число месяца, UTC, YYYY-MM-DD) и период ('all').
-- data: построчный TSV «canon_key\tplace_games\tplace_avg\tplace_packs».
-- Заливка паков эту таблицу не трогает (см. src/author-rank.js, cf/src/library/author-rank-history.js).
CREATE TABLE IF NOT EXISTS author_rank_snapshots (
	day TEXT NOT NULL,
	period TEXT NOT NULL DEFAULT 'all',
	total INTEGER NOT NULL,
	data TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (day, period)
);

-- ————— собственная компактная телеметрия (cf/src/library/telemetry.js) —————
--
-- Никаких сырых логов каждого клика: события схлопываются в памяти по
-- (day, entity_key) и сбрасываются пачкой раз в 60 секунд (или по порогу ключей).
-- Питает /admin?tab=analytics, а в дальнейшем — «Кабинет автора», тренды и /stats.

CREATE TABLE IF NOT EXISTS pack_daily_events (
	day TEXT NOT NULL,
	pack_id INTEGER NOT NULL,
	views INTEGER NOT NULL DEFAULT 0,
	downloads INTEGER NOT NULL DEFAULT 0,
	plays INTEGER NOT NULL DEFAULT 0,
	steam_clicks INTEGER NOT NULL DEFAULT 0,
	details_opens INTEGER NOT NULL DEFAULT 0,
	shares INTEGER NOT NULL DEFAULT 0,
	shots INTEGER NOT NULL DEFAULT 0,
	stream_plays INTEGER NOT NULL DEFAULT 0,
	stream_own_plays INTEGER NOT NULL DEFAULT 0,
	src_search INTEGER NOT NULL DEFAULT 0,
	src_similar INTEGER NOT NULL DEFAULT 0,
	src_catalog INTEGER NOT NULL DEFAULT 0,
	src_author INTEGER NOT NULL DEFAULT 0,
	src_ext INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (day, pack_id)
);

CREATE INDEX IF NOT EXISTS ix_pack_daily_events_pack ON pack_daily_events (pack_id, day);

CREATE TABLE IF NOT EXISTS pack_event_totals (
	pack_id INTEGER PRIMARY KEY,
	views INTEGER NOT NULL DEFAULT 0,
	downloads INTEGER NOT NULL DEFAULT 0,
	plays INTEGER NOT NULL DEFAULT 0,
	steam_clicks INTEGER NOT NULL DEFAULT 0,
	details_opens INTEGER NOT NULL DEFAULT 0,
	shares INTEGER NOT NULL DEFAULT 0,
	shots INTEGER NOT NULL DEFAULT 0,
	stream_plays INTEGER NOT NULL DEFAULT 0,
	stream_own_plays INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS stream_daily_events (
	day TEXT NOT NULL,
	vod_id TEXT NOT NULL,
	pack_id INTEGER NOT NULL DEFAULT 0,
	platform TEXT NOT NULL DEFAULT 'twitch',
	plays_total INTEGER NOT NULL DEFAULT 0,
	plays_own_pack INTEGER NOT NULL DEFAULT 0,
	plays_own_stream INTEGER NOT NULL DEFAULT 0,
	plays_author_other INTEGER NOT NULL DEFAULT 0,
	plays_played INTEGER NOT NULL DEFAULT 0,
	plays_fresh INTEGER NOT NULL DEFAULT 0,
	plays_guest INTEGER NOT NULL DEFAULT 0,
	ext_clicks INTEGER NOT NULL DEFAULT 0,
	embed_ok INTEGER NOT NULL DEFAULT 0,
	embed_fail INTEGER NOT NULL DEFAULT 0,
	engaged_60s INTEGER NOT NULL DEFAULT 0,
	to_pack INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (day, vod_id, pack_id)
);

CREATE INDEX IF NOT EXISTS ix_stream_daily_events_day ON stream_daily_events (day, platform);

CREATE TABLE IF NOT EXISTS search_daily_stats (
	day TEXT NOT NULL,
	query_norm TEXT NOT NULL,
	searches INTEGER NOT NULL DEFAULT 0,
	zero_hits INTEGER NOT NULL DEFAULT 0,
	fuzzy_hits INTEGER NOT NULL DEFAULT 0,
	results_sum INTEGER NOT NULL DEFAULT 0,
	steam_off_zero INTEGER NOT NULL DEFAULT 0,
	clicks_after INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (day, query_norm)
);

CREATE INDEX IF NOT EXISTS ix_search_daily_stats_day ON search_daily_stats (day);

CREATE TABLE IF NOT EXISTS pack_coactions (
	pack_a INTEGER NOT NULL,
	pack_b INTEGER NOT NULL,
	co_downloads INTEGER NOT NULL DEFAULT 0,
	co_plays INTEGER NOT NULL DEFAULT 0,
	last_day TEXT NOT NULL,
	PRIMARY KEY (pack_a, pack_b)
);

CREATE INDEX IF NOT EXISTS ix_pack_coactions_b ON pack_coactions (pack_b);
CREATE INDEX IF NOT EXISTS ix_pack_coactions_day ON pack_coactions (last_day);

CREATE TABLE IF NOT EXISTS filter_daily_stats (
	day TEXT NOT NULL,
	dim TEXT NOT NULL,
	val TEXT NOT NULL,
	hits INTEGER NOT NULL DEFAULT 0,
	zero_hits INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (day, dim, val)
);

CREATE INDEX IF NOT EXISTS ix_filter_daily_stats_day ON filter_daily_stats (day, dim);

CREATE TABLE IF NOT EXISTS pack_vk_restricted (
	pack_key TEXT PRIMARY KEY,
	checked_at INTEGER NOT NULL,
	reason TEXT
);

-- ————— победители и призёры конкурсов паков —————
CREATE TABLE IF NOT EXISTS contest_winners (
	contest_id TEXT NOT NULL,
	pack_key TEXT NOT NULL,
	package_id INTEGER NOT NULL,
	place INTEGER NOT NULL DEFAULT 1,
	label TEXT NOT NULL DEFAULT '',
	contest_title TEXT NOT NULL DEFAULT '',
	skin_group TEXT NOT NULL DEFAULT 'newyear',
	winner_user_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
	is_public INTEGER NOT NULL DEFAULT 0,
	featured INTEGER NOT NULL DEFAULT 0,
	jury_comment TEXT NOT NULL DEFAULT '',
	awarded_at INTEGER NOT NULL,
	awarded_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
	PRIMARY KEY (contest_id, pack_key)
);

CREATE INDEX IF NOT EXISTS ix_contest_winners_pack ON contest_winners (pack_key);
CREATE INDEX IF NOT EXISTS ix_contest_winners_featured ON contest_winners (featured, is_public, awarded_at DESC);

-- ————— настроенное оформление (скин + анимация) конкретного пака —————
CREATE TABLE IF NOT EXISTS pack_skins (
	pack_key TEXT PRIMARY KEY,
	skin_id TEXT NOT NULL,
	anim_id TEXT NOT NULL DEFAULT 'auto',
	vignette TEXT NOT NULL DEFAULT 'std',
	enabled INTEGER NOT NULL DEFAULT 1,
	source TEXT NOT NULL DEFAULT 'contest',
	contest_id TEXT,
	updated_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
	updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_pack_skins_enabled ON pack_skins (enabled);

-- ————— индивидуальные выдачи скинов / коллекций (на вырост) —————
CREATE TABLE IF NOT EXISTS pack_skin_grants (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	scope TEXT NOT NULL,
	target_id TEXT NOT NULL,
	grant_kind TEXT NOT NULL,
	grant_value TEXT NOT NULL,
	note TEXT NOT NULL DEFAULT '',
	granted_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
	granted_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_pack_skin_grants
	ON pack_skin_grants (scope, target_id, grant_kind, grant_value);
CREATE INDEX IF NOT EXISTS ix_pack_skin_grants_target
	ON pack_skin_grants (scope, target_id);

-- ————— памятные плашки профилей за завершённые конкурсы —————
-- Хранит снимок участников и жюри завершённых конкурсов (cf/src/library/contest-badges.js),
-- чтобы плашки сохранялись после роспуска жюри и запуска следующих конкурсов.
CREATE TABLE IF NOT EXISTS contest_badges (
	contest_id TEXT NOT NULL,
	kind TEXT NOT NULL,
	target_type TEXT NOT NULL,
	target_id TEXT NOT NULL,
	label TEXT NOT NULL DEFAULT '',
	title TEXT NOT NULL DEFAULT '',
	theme TEXT NOT NULL DEFAULT 'newyear',
	place INTEGER NOT NULL DEFAULT 0,
	awarded_at INTEGER NOT NULL,
	PRIMARY KEY (contest_id, kind, target_type, target_id)
);

CREATE INDEX IF NOT EXISTS ix_contest_badges_target
	ON contest_badges (target_type, target_id);

-- ————— жалобы авторов на плагиат их паков —————
--
-- Авторизованный автор видит на своей странице вкладку «Плагиаты моих паков»
-- (где минимум 2 вопроса взяты из одного его пака) и может нажать «Сообщить админу».
-- Админ получает уведомление, открывает карточку пака и либо банит его (в Steam
-- или на сайте — жалоба закрывается автоматически со статусом 'banned'), либо
-- отклоняет с комментарием ('rejected'). Автор получает уведомление об исходе.
CREATE TABLE IF NOT EXISTS plagiarism_reports (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	pack_id INTEGER NOT NULL,
	pack_key TEXT NOT NULL,
	reporter_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	donor_ids TEXT NOT NULL DEFAULT '[]',
	stolen_count INTEGER NOT NULL DEFAULT 0,
	status TEXT NOT NULL DEFAULT 'open',
	admin_comment TEXT NOT NULL DEFAULT '',
	resolved_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
	created_at INTEGER NOT NULL,
	resolved_at INTEGER
);

CREATE INDEX IF NOT EXISTS ix_plag_reports_pack
	ON plagiarism_reports (pack_key, status, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_plag_reports_reporter
	ON plagiarism_reports (reporter_id, pack_key);
CREATE INDEX IF NOT EXISTS ix_plag_reports_status
	ON plagiarism_reports (status, created_at DESC);

-- ————— кэш распознанных строк OCR/Gemini неопознанных SIGame-видео —————
-- Хранит компактный base64(gzip(JSON)) список распознанных строк табло/заголовков
-- для подтверждённых SIGame-записей без найденного пака (см. src/video/hints.js).
-- Еженедельный скрипт scripts/rejudge-hints.js за 5–10 с CPU перепроверяет их
-- против свежего словаря паков без сети, ffmpeg, OCR и Gemini.
CREATE TABLE IF NOT EXISTS video_ocr_hints (
	vod_id TEXT PRIMARY KEY,
	platform TEXT NOT NULL,
	lines_gz TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_video_ocr_hints_plat
	ON video_ocr_hints (platform, updated_at);
