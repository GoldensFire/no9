// Один автор — один человек: сводит подписи, за которыми стоит один и тот же
// человек, к одному автору.
//
// Ни сети, ни модели — одна выборка по базе. Без неё топ авторов разваливает
// человека на столько строк, сколько ников он себе придумал.
// Старые короткие адреса ВК перед этим подтверждает accounts.js по from_id
// исходных сообщений; подтверждённые приходят сюда с числовыми адресами.

import { db } from '../db.js';
import { APPLY_CHOSEN_NAMES_SQL } from '../author-names.js';
import { perPackGames } from '../keys.js';
import { isCommonFirstName, isPlaceholderAuthor, isSplitCanonKey } from '../author-disambig.js';
import { splitAccountSteamId, splitAccountVkUrl } from '../author-rules.js';
import { pullAuthorRules, readAuthorRules } from '../../scripts/deploy/author-rules.js';
import { pullHiddenPacks, readHiddenPacks, readReuploadPacks } from '../../scripts/deploy/hidden.js';
import { detectMultiUploaders, resolveAuthorSplits } from './author-splits.js';
import { say } from './progress.js';

// ————— один автор — один человек —————

/**
 * Сводит подписи, за которыми стоит один и тот же человек, к одному автору.
 *
 * ————— чем плоха подпись в файле —————
 *
 * Автор пака — это то, что написано в поле <author> внутри .siq, и написано там
 * что угодно. Один и тот же человек подписывается то ником, то ником с цифрой,
 * то названием своей команды, то именем и фамилией; в топе авторов он стоял
 * столькими строками, сколько написаний придумал, и в каждой — своя горстка
 * паков вместо общего счёта.
 *
 * Между тем видно, что это один человек: паки выложены с одной и той же
 * страницы ВК. Имя в ВК меняют, числовой номер страницы — нет, и другого столь же
 * твёрдого признака у нас нет (по нему же считается «свой пак» в плагиате,
 * см. samePerson в src/plagiarism.js).
 *
 * ————— почему не «все подписи одного аккаунта — один человек» —————
 *
 * Потому что с одного аккаунта выкладывают и чужое. Человек, перевыложивший
 * пак приятеля, забрал бы себе и приятеля со всеми его паками — а тот выкладывал
 * их сам и со своей страницы.
 *
 * Поэтому сливаются только подписи, за которыми никого другого не стоит:
 * подпись переходит к аккаунту, если ВСЕ её паки выложены с него одного.
 * Подпись, встретившаяся у двух аккаунтов, остаётся сама по себе — это ровно
 * тот случай, когда неизвестно, кто из них автор, и выдумывать нечего.
 *
 * Главным именем становится то написание, которым подписано больше паков:
 * это то имя, под которым человека знают. При равенстве — то, что короче
 * и раньше по алфавиту, чтобы выбор не плясал от запуска к запуску.
 *
 * ————— и отдельно: подпись с опечаткой —————
 *
 * Правило выше молчит про случай, который на сайте виден лучше всех прочих:
 * человек однажды промахнулся мимо клавиши. «Magneticalsmit» и
 * «MagneticalSmith» — это не два человека, а один и опечатка, но правилу
 * «все паки с одного аккаунта» тут зацепиться не за что: большая подпись
 * встречается у трёх аккаунтов (страница ВК записана и коротким именем,
 * и номером, да ещё один пак выложил за компанию соавтор), а значит,
 * сливаться не имеет права вовсе — и остаётся сама по себе. Маленькая же
 * подпись живёт на одном аккаунте, сливается с чем придётся и становится
 * отдельным человеком: в топе авторов один и тот же человек стоял двумя
 * строками, и вторая вела не на его страницу, а в библиотеку отбором
 * (/?author=Magneticalsmit при живой /author/magneticalsmith).
 *
 * Поэтому есть вторая, узкая мерка — та, что ниже названа nearDuplicate:
 * подпись отдаётся другой подписи, если совпало всё сразу — обе встречаются
 * на одном и том же аккаунте, различаются одной-единственной буквой, длиннее
 * NEAR_MIN_LENGTH, и та, другая, крупнее. Мерка нарочно сделана такой узкой:
 * похожие имена сами по себе не значат ничего («Anna» и «Anny» — двое разных),
 * и решает здесь не похожесть, а похожесть ВМЕСТЕ с общей страницей ВК.
 *
 * ————— и отдельно: совместные паки —————
 *
 * Совместный пак выкладывает один из соавторов, а подписаны им все. По правилу
 * выше это делало соавторов «людьми со страницы выложившего»: пятеро друзей
 * автора, ни разу не выкладывавших паков сами, сошлись в одного человека
 * с его страницей ВК — а сам автор остался без страницы вовсе, потому что
 * один совместный пак с его подписью выложил с другой страницы соавтор.
 * Вошедший через ВК получал чужие ники и не получал своих паков.
 *
 * Поэтому страница ВК подписи считается только по её одиночным пакам: кто
 * из соавторов выложил совместный — признак не про авторство. Подпись,
 * встречающаяся лишь в совместных паках, страницы не получает вовсе и ни с кем
 * не сливается. Опечатки (seenByAccount) по-прежнему видят все паки: там
 * страница — лишь подтверждение похожего написания, а не довод сама по себе.
 *
 * ————— и отдельно: перезаливы —————
 *
 * Та же беда, что у совместных паков, только со стороны: чужой человек
 * перевыложил пак — и подпись автора встретилась на второй странице ВК.
 * У Abr1koZ 107 паков с его собственной страницы и три перезалива с чужих:
 * два хозяин сайта снял как «Самозванец», третий шаг copies признал копией его
 * же пака. Подпись осталась без страницы, и вошедший через ВК автор получил
 * один пак из ста с лишним.
 *
 * Поэтому страницу ВК подписи не дают и такие паки: копия (status = 'copy' —
 * на сайте остаётся самая ранняя выкладка, см. src/indexer/copies.js) и пак,
 * снятый наверху за то, что выложил его не автор («Самозванец», «Дубликат»).
 * Снятые за плагиат довод сохраняют: плагиат выкладывает сам подписавшийся.
 * Снятые живут только в D1 (см. setPackHidden в cf/src/library/moderation.js),
 * и список привозится перед шагом тем же ходом, каким его забирает выкладка
 * (см. REUPLOAD_PACKS_FILE в scripts/deploy/hidden.js). Не привёзся — берётся
 * прошлая копия.
 */
export async function mergeAuthors({ database = db, pull = true, dryRun = false } = {}) {
	if (pull) {
		await pullHiddenPacks();
		await pullAuthorRules({ database });
	}

	const reuploads = readReuploadPacks();
	const hidden = readHiddenPacks();
	const authorRules = readAuthorRules(database);

	// Построчная выборка по pack_authors + packages + pack_steam + stats:
	// одна выборка питает и сводку по подписям (signatures), и Контуры 0–2
	// разделения тёзок/заглушек (см. src/indexer/author-splits.js).
	const rawPackRows = database.prepare(`
		SELECT a.package_id AS package_id, a.author_key AS key, a.author AS name,
			TRIM(COALESCE(p.vk_author_url, '')) AS account,
			TRIM(COALESCE(ps_own.creator_id, ps_mirror.creator_id, '')) AS steam_creator,
			(p.source_key LIKE 'steam:%') AS is_steam,
			(SELECT COUNT(*) FROM pack_authors b WHERE b.package_id = a.package_id) > 1 AS shared,
			(p.status = 'copy' OR CAST(COALESCE(p.copy_of, p.id) AS TEXT) IN (SELECT value FROM json_each(?))) AS reupload,
			(p.status = 'ok' AND CAST(COALESCE(p.copy_of, p.id) AS TEXT) NOT IN (SELECT value FROM json_each(?))) AS is_live,
			(p.status = 'ok') AS raw_live,
			p.name AS pack_name, p.file_name AS file_name, p.pack_id AS pack_id,
			p.vk_ts AS vk_ts, p.comment_text AS comment_text,
			s.started_games AS started_games, p.stats_twins AS stats_twins
		FROM pack_authors a
		JOIN packages p ON p.id = a.package_id
		LEFT JOIN pack_steam ps_own ON ps_own.package_id = p.id
		LEFT JOIN pack_steam ps_mirror ON ps_mirror.target_package_id = p.id AND ps_mirror.is_primary = 1 AND ps_mirror.state = 'ok'
		LEFT JOIN stats s ON s.package_id = p.id
	`).all(JSON.stringify(reuploads), JSON.stringify(hidden));

	const packRows = rawPackRows.map(row => ({
		package_id: row.package_id,
		key: row.key,
		name: row.name,
		account: row.account,
		steam_creator: row.steam_creator,
		is_steam: Boolean(row.is_steam),
		shared: Boolean(row.shared),
		reupload: Boolean(row.reupload),
		is_live: Boolean(row.is_live),
		raw_live: Boolean(row.raw_live),
		pack_name: row.pack_name,
		file_name: row.file_name,
		pack_id: row.pack_id,
		vk_ts: row.vk_ts,
		comment_text: row.comment_text,
		games: perPackGames(row.started_games, row.stats_twins),
	}));

	// Контур 0: ВК-аккаунты-агрегаторы / «друзья-выкладчики» не сливают чужие подписи в одного человека.
	// Ручные правила split_account из Контура 3 подмешиваются сюда же, до слияний по аккаунту.
	const multiUploaders = detectMultiUploaders(packRows);
	const forcedSplitSteam = new Set();

	for (const rule of authorRules) {
		if (rule.kind !== 'split_account') {
			continue;
		}

		const vkUrl = splitAccountVkUrl(rule.sourceKey);

		if (vkUrl) {
			multiUploaders.add(vkUrl);
			continue;
		}

		const steamId = splitAccountSteamId(rule.sourceKey);

		if (steamId) {
			forcedSplitSteam.add(steamId);
		}
	}

	/**
	 * Подпись -> {написания, из них живые, аккаунты одиночных паков ВК (живые и все),
	 * аккаунты всех паков ВК, SteamID64 одиночных/всех Steam-паков, сколько паков}.
	 */
	const signatures = new Map();

	for (const row of packRows) {
		let item = signatures.get(row.key);

		if (!item) {
			item = {
				key: row.key,
				spellings: new Map(),
				live: new Map(),
				accounts: new Set(),
				liveAccounts: new Set(),
				seen: new Set(),
				steamCreators: new Set(),
				liveSteamCreators: new Set(),
				steamSeen: new Set(),
				packs: 0,
				livePacks: 0,
			};
			signatures.set(row.key, item);
		}

		item.spellings.set(row.name, (item.spellings.get(row.name) ?? 0) + 1);
		item.live.set(row.name, (item.live.get(row.name) ?? 0) + (row.raw_live ? 1 : 0));
		item.packs += 1;

		if (row.is_live) {
			item.livePacks += 1;
		}

		const account = row.account;
		const steamCreator = row.steam_creator;
		const isLive = row.is_live;

		// Перезалив не говорит о подписи ничего: страница чужая, и даже как
		// подтверждение опечатки она не годится
		if (row.reupload) {
			continue;
		}

		if (account) {
			item.seen.add(account);
		}

		if (steamCreator) {
			item.steamSeen.add(steamCreator);
		}

		// Совместный пак выложил кто-то из соавторов — неизвестно кто
		if (row.shared) {
			continue;
		}

		// Steam-only пак (vk_author_url IS NULL) в ВК-ветку не попадает вовсе,
		// чтобы не отбирать canon_account у ВК-авторов, выкладывающих паки
		// на обе площадки (раздел 6.1 steam-workshop.md).
		if (row.is_steam && !account) {
			const creatorKey = steamCreator || `?${row.key}`;
			item.steamCreators.add(creatorKey);

			if (isLive) {
				item.liveSteamCreators.add(creatorKey);
			}

			continue;
		}

		if (steamCreator) {
			item.steamCreators.add(steamCreator);

			if (isLive) {
				item.liveSteamCreators.add(steamCreator);
			}
		}

		// Пак, выложенный в ВК без адреса автора, аккаунтом не считается:
		// неизвестность не должна связывать подписи между собой
		const accountKey = account || `?${row.key}`;
		item.accounts.add(accountKey);

		if (isLive) {
			item.liveAccounts.add(accountKey);
		}
	}

	/** Аккаунт -> подписи, которые нигде больше не встречаются. */
	const byAccount = new Map();

	/** Подписи, спасённые от чужого мёртвого/снятого пака: author_key -> живой URL ВК. */
	const deadPoisonedVk = new Map();

	/**
	 * Аккаунт -> все подписи, встреченные на нём, включая те, что встречаются
	 * и на других аккаунтах.
	 *
	 * Нужен он одной лишь мерке про опечатку: та ищет крупную подпись, с которой
	 * маленькую роднит и написание, и страница ВК, — а крупная как раз обычно
	 * и есть многоаккаунтная, то есть в byAccount её нет.
	 */
	const seenByAccount = new Map();

	const effectiveAccounts = item => (item.liveAccounts.size > 0 ? item.liveAccounts : item.accounts);
	const effectiveSteam = item => (item.liveSteamCreators.size > 0 ? item.liveSteamCreators : item.steamCreators);

	for (const item of signatures.values()) {
		// Системные заглушки (User, Я, Admin, Asus, PC…) не участвуют в обычном
		// слиянии и опечатках — ими целиком занимается Контур 2 (author-splits.js)
		if (isPlaceholderAuthor(item.key)) {
			continue;
		}

		for (const account of item.seen) {
			const all = seenByAccount.get(account) ?? [];
			all.push(item);
			seenByAccount.set(account, all);
		}

		const accounts = effectiveAccounts(item);

		if (accounts.size !== 1) {
			continue;
		}

		const account = [...accounts][0];

		// Мнимый аккаунт «?подпись» — это «выложено без адреса»: собственный
		// у каждой подписи, и слить он ничего не может
		if (account.startsWith('?')) {
			continue;
		}

		// Аккаунт-агрегатор / «друг-выкладчик» (Контур 0) не сливает свои разные
		// подписи в одного человека и не получает canon_account на чужие ники
		if (multiUploaders.has(account)) {
			continue;
		}

		if (item.liveAccounts.size === 1 && item.accounts.size > 1) {
			deadPoisonedVk.set(item.key, account);
		}

		const known = byAccount.get(account) ?? [];
		known.push(item);
		byAccount.set(account, known);
	}

	const write = database.prepare('UPDATE pack_authors SET canon_key = ?, canon_name = ? WHERE author_key = ?');
	const mark = database.prepare('UPDATE pack_authors SET canon_account = ? WHERE author_key = ?');
	const markSteam = database.prepare('UPDATE pack_authors SET canon_steam = ? WHERE author_key = ?');
	const reset = database.prepare('UPDATE pack_authors SET canon_key = author_key, canon_name = author WHERE canon_key <> author_key');
	const unmark = database.prepare('UPDATE pack_authors SET canon_account = NULL WHERE canon_account IS NOT NULL');
	const unmarkSteam = database.prepare('UPDATE pack_authors SET canon_steam = NULL WHERE canon_steam IS NOT NULL');

	database.exec('BEGIN');

	try {

	// Сначала всё возвращается к подписям, потом сливается заново. Иначе слияние,
	// отменённое новыми паками (подпись встретилась у второго аккаунта), осталось
	// бы в базе навсегда. То же и со страницей ВК (и SteamID64): подпись, у которой
	// появился второй аккаунт, своего человека больше не называет, и метка обязана
	// сойти — иначе на сайте остался бы подтверждённый автор, которого уже нечем
	// подтвердить (см. cf/src/library/authorship.js)
	reset.run();
	unmark.run();
	unmarkSteam.run();

	// Главное написание — каждой подписи своё, ещё до всякого слияния.
	//
	// Раньше этого прохода не было вовсе: canon_name у неслитой подписи
	// оставался тем, что написано в поле <author> вот этого одного пака, —
	// то есть у одного и того же человека он был разным от пака к паку.
	// Теперь он один на подпись и выбран по счёту паков (см. mainSpelling),
	// и на карточке, на странице автора и в топе стоит одно и то же имя.
	for (const item of signatures.values()) {
		write.run(item.key, mainSpelling(item), item.key);
	}

	let merged = 0;
	let people = 0;
	let marked = 0;

	// ————— опечатки —————
	//
	// Первым проходом, до слияния по аккаунтам, и это важно: подпись, отданную
	// сюда, второй проход трогать уже не должен, иначе он тут же перепишет
	// её канон на свой (см. own ниже).
	//
	// Подписи, которые обе принадлежат этому же аккаунту (ownSet), здесь
	// пропускаются: они и так сольются в один канон в проходе по byAccount ниже.
	// Иначе опечатка приклеивалась к соседней подписи того же аккаунта, а та
	// потом уезжала в главный canon_key — оставляя опечатку в отдельном каноне
	// (13 самоконфликтов вроде Vipich / DimaVipich, _GuDviN_, Вонь 0к).
	const aliased = new Set();
	const vkAliasTwin = new Map();
	let typos = 0;

	for (const [account, group] of byAccount) {
		const ownSet = new Set(group);

		for (const item of group) {
			const twin = (seenByAccount.get(account) ?? []).find(other => other !== item
				&& !ownSet.has(other) && other.packs > item.packs && nearDuplicate(item.key, other.key));

			if (twin) {
				write.run(twin.key, mainSpelling(twin), item.key);
				aliased.add(item.key);
				vkAliasTwin.set(item.key, twin);
				typos++;

				say('authors', `${mainSpelling(twin)}: ${item.key} — опечатка`);
			}
		}
	}

	for (const [account, group] of byAccount) {
		// Подписи, уже отданные своей опечаткой другому (многоаккаунтному) автору,
		// не получают ни слияния, ни canon_account: иначе опечатка чужого ника
		// отдала бы его canon_key через canon_account выложившему
		const own = group.filter(item => !aliased.has(item.key));

		// Номер страницы ВК, если он вообще есть. Ставится и одиночной подписи —
		// сливать у неё нечего, а человек за ней стоит такой же настоящий,
		// и подтверждать своё авторство он должен наравне со всеми
		const number = accountNumber(account);

		if (number) {
			for (const item of own) {
				mark.run(number, item.key);
				marked++;
			}
		}

		if (own.length < 2) {
			continue;
		}

		// Главное написание — то, которым подписано больше паков
		const best = bestSpelling(own.flatMap(item => spellingCounts(item)));

		const canonKey = own
			.slice()
			.sort((a, b) => b.packs - a.packs || a.key.length - b.key.length || a.key.localeCompare(b.key))[0].key;

		for (const item of own) {
			write.run(canonKey, best, item.key);
		}

		people++;
		merged += own.length - 1;

		say('authors', `${best}: ${own.map(item => item.key).join(', ')}`);
	}

	// ————— Steam-авторы: склейка подписей одного creator_id (ровно как для ВК) —————
	//
	// Все подписи, чьи одиночные паки выложены с одного аккаунта Мастерской Steam
	// (effectiveSteam.size === 1) и не принадлежат ни одной странице ВК в одиночных
	// паках (effectiveAccounts.size === 0), сводятся к одному автору.
	//
	// К ВК-аккаунту Steam-подписи при этом НЕ примыкают: один перезалитый чужой
	// ВК-пак в Мастерскую (зеркало в pack_steam) или случайное совпадение частого
	// имени («Валерия», «1», «GG») связывало чужой Steam-аккаунт с ВК-автором
	// и приписывало ВК-автору посторонние Steam-паки (например, пак 24963 «500 рублей»
	// автора danil попадал к MagneticalSmith из-за перезалитой им «#128 Солянки»).
	// Авторы, публикующиеся под одним ником на обеих площадках, и так сводятся
	// по общему author_key, а опечатки на одну букву по-прежнему ловит проход ниже.
	const bySteamCreator = new Map();
	const seenBySteamCreator = new Map();

	for (const item of signatures.values()) {
		if (isPlaceholderAuthor(item.key)) {
			continue;
		}

		for (const creator of item.steamSeen) {
			const all = seenBySteamCreator.get(creator) ?? [];
			all.push(item);
			seenBySteamCreator.set(creator, all);
		}

		if (effectiveAccounts(item).size > 0 || aliased.has(item.key)) {
			continue;
		}

		const steams = effectiveSteam(item);

		if (steams.size !== 1) {
			continue;
		}

		const creator = [...steams][0];

		if (creator.startsWith('?') || forcedSplitSteam.has(creator)) {
			continue;
		}

		const known = bySteamCreator.get(creator) ?? [];
		known.push(item);
		bySteamCreator.set(creator, known);
	}

	const steamAliased = new Set();
	const steamAliasTwin = new Map();
	let steamMerged = 0;
	let steamPeople = 0;
	let steamMarked = 0;

	for (const [creator, group] of bySteamCreator) {
		const ownSet = new Set(group);

		for (const item of group) {
			const twin = (seenBySteamCreator.get(creator) ?? []).find(other => other !== item
				&& !ownSet.has(other) && other.packs > item.packs && nearDuplicate(item.key, other.key));

			if (twin) {
				// Если двойник уже сведён в ВК-проходе, берём его текущий канон
				const twinRow = database.prepare('SELECT canon_key, canon_name FROM pack_authors WHERE author_key = ? LIMIT 1').get(twin.key);
				write.run(twinRow?.canon_key ?? twin.key, twinRow?.canon_name ?? mainSpelling(twin), item.key);
				steamAliased.add(item.key);
				steamAliasTwin.set(item.key, twin);
				typos++;
				say('authors', `${twinRow?.canon_name ?? mainSpelling(twin)}: ${item.key} — опечатка (Steam)`);
			}
		}
	}

	for (const [creator, group] of bySteamCreator) {
		const own = group.filter(item => !steamAliased.has(item.key));

		// Строгое правило для canon_steam: метку получают только чистые Steam-подписи
		// (effectiveAccounts.size === 0 && effectiveSteam.size === 1) и не опечатки чужих ников
		if (/^7656\d{13}$/.test(creator)) {
			for (const item of own) {
				markSteam.run(creator, item.key);
				steamMarked++;
			}
		}

		if (own.length < 2) {
			continue;
		}

		const best = bestSpelling(own.flatMap(item => spellingCounts(item)));
		const canonKey = own
			.slice()
			.sort((a, b) => b.packs - a.packs || a.key.length - b.key.length || a.key.localeCompare(b.key))[0].key;

		for (const item of own) {
			write.run(canonKey, best, item.key);
		}

		steamPeople++;
		steamMerged += own.length - 1;
		say('authors', `${best} (Steam): ${own.map(item => item.key).join(', ')}`);
	}

	// Транзитивное выравнивание опечаток: если двойник был сведён в другом
	// проходе, опечатка обязана указывать на его итоговый canon_key и canon_name
	const readCanon = database.prepare('SELECT canon_key, canon_name FROM pack_authors WHERE author_key = ? LIMIT 1');

	for (const [key, twin] of [...vkAliasTwin, ...steamAliasTwin]) {
		const target = readCanon.get(twin.key);

		if (target?.canon_key) {
			write.run(target.canon_key, target.canon_name ?? mainSpelling(twin), key);
		}
	}

	// Справочники единственных уникальных профилей каждого не-агрегаторского аккаунта
	// (ВК и Steam) — нужны Контуру 2 для поглощения заглушек (User/Я/Admin → Валерия,
	// vet4inka, Йя…) и одиночных паков под голым личным именем (Александр → Александр Блюм)
	const uniqueProfileByVk = new Map();

	for (const [account, group] of byAccount) {
		const own = group.filter(item => !aliased.has(item.key) && !isCommonFirstName(item.key) && item.livePacks > 0);

		if (own.length === 0) {
			continue;
		}

		const target = readCanon.get(own[0].key);

		if (target?.canon_key) {
			uniqueProfileByVk.set(account, {
				canonKey: target.canon_key,
				canonName: target.canon_name,
				packs: own.reduce((sum, item) => sum + item.livePacks, 0),
				keys: own.map(item => item.key),
			});
		}
	}

	const uniqueProfileBySteam = new Map();

	for (const [creator, group] of bySteamCreator) {
		const own = group.filter(item => !steamAliased.has(item.key) && !isCommonFirstName(item.key) && item.livePacks > 0);

		if (own.length === 0) {
			continue;
		}

		const target = readCanon.get(own[0].key);

		if (target?.canon_key) {
			uniqueProfileBySteam.set(creator, {
				canonKey: target.canon_key,
				canonName: target.canon_name,
				packs: own.reduce((sum, item) => sum + item.livePacks, 0),
			});
		}
	}

	// Контуры 1 и 2: защита единых авторов (S1–S5), поглощение/изоляция заглушек,
	// разделение тёзок по ВК и Steam (см. src/indexer/author-splits.js)
	const splitStats = resolveAuthorSplits({
		database,
		packRows,
		multiUploaders,
		uniqueProfileByVk,
		uniqueProfileBySteam,
		accountNumber,
	});

	// Привязка непривязанных подписей на паках, выложенных с известного ВК-аккаунта:
	// ловит случаи, когда автор выложил пак со своей страницы ВК, но подписал его
	// с пунктуацией/подчёркиванием («Alisa_Romma», «Mr Sash»), гомоглифом («Мурзиk»)
	// или в совместном паке («Frank, Fen, KorteZ», «Ideal(Ideality), neofetich»).
	// Обновляется только конкретная строка (package_id, author_key) на этом паке.
	{
		const HOMOGLYPHS = {
			a: 'а', e: 'е', o: 'о', p: 'р', c: 'с', x: 'х', k: 'к', m: 'м', t: 'т', h: 'н', y: 'у', b: 'в',
		};
		const cleanSig = text => {
			let s = String(text ?? '').toLowerCase().replace(/ё/g, 'е');
			if (/[а-я]/.test(s)) {
				s = s.replace(/[aeopcxkmthyb]/g, ch => HOMOGLYPHS[ch] ?? ch);
			}
			return s.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
		};
		const hasWord = (haystack, needle) => {
			if (!haystack || !needle || needle.length < 4) return false;
			if (haystack === needle) return true;
			return haystack.split(' ').includes(needle);
		};

		const currentByPack = new Map();
		for (const row of database.prepare('SELECT package_id, author_key, canon_key, canon_account FROM pack_authors').all()) {
			let list = currentByPack.get(row.package_id);
			if (!list) {
				list = [];
				currentByPack.set(row.package_id, list);
			}
			list.push(row);
		}

		const bindPackRow = database.prepare(`
			UPDATE pack_authors
			SET canon_key = ?, canon_name = ?, canon_account = ?
			WHERE package_id = ? AND author_key = ?
		`);

		const checkedPacks = new Set();
		let boundByUploader = 0;

		for (const row of packRows) {
			if (!row.is_live || row.reupload || !row.account || multiUploaders.has(row.account)) {
				continue;
			}
			if (checkedPacks.has(row.package_id)) {
				continue;
			}
			checkedPacks.add(row.package_id);

			const profile = uniqueProfileByVk.get(row.account);
			const accNum = accountNumber(row.account);
			if (!profile || !accNum) {
				continue;
			}

			const rowsOfPack = currentByPack.get(row.package_id) ?? [];
			if (rowsOfPack.some(r => r.canon_account === accNum || r.canon_key === profile.canonKey)) {
				continue;
			}

			const aliases = [...new Set([profile.canonKey, profile.canonName, ...(profile.keys ?? [])]
				.map(cleanSig)
				.filter(Boolean))];

			for (const candidate of rowsOfPack) {
				if (candidate.canon_account) {
					continue;
				}
				const candClean = cleanSig(candidate.author_key);
				if (!candClean) {
					continue;
				}
				const matched = aliases.some(alias => candClean === alias
					|| hasWord(candClean, alias)
					|| (alias.length >= 4 && nearDuplicate(candClean, alias)));

				if (matched) {
					bindPackRow.run(profile.canonKey, profile.canonName, accNum, row.package_id, candidate.author_key);
					boundByUploader++;
					break;
				}
			}
		}

		if (boundByUploader > 0) {
			say('authors', `привязано подписей по аккаунту выложившего: ${boundByUploader}`);
		}
	}

	// Чужие мёртвые/снятые паки у подписей из deadPoisonedVk отводим на свой
	// служебный canon_key с canon_account = NULL: они не появляются в живой
	// выдаче, не загрязняют myNameChoices (canon_account у живого канона остаётся
	// единым) и не отдают чужой мёртвый пак живому автору
	if (deadPoisonedVk.size > 0) {
		const findForeignDead = database.prepare(`
			SELECT a.package_id AS package_id, p.vk_author_url AS account
			FROM pack_authors a JOIN packages p ON p.id = a.package_id
			WHERE a.author_key = ?
				AND p.status <> 'copy'
				AND (p.status <> 'ok' OR CAST(COALESCE(p.copy_of, p.id) AS TEXT) IN (SELECT value FROM json_each(?)))
				AND TRIM(COALESCE(p.vk_author_url, '')) <> ?
		`);
		const detachRow = database.prepare(`
			UPDATE pack_authors
			SET canon_key = ?, canon_account = NULL, canon_steam = NULL
			WHERE package_id = ? AND author_key = ?
		`);
		const hiddenJson = JSON.stringify(hidden);

		for (const [key, liveAccount] of deadPoisonedVk) {
			for (const row of findForeignDead.all(key, hiddenJson, liveAccount)) {
				const otherNum = accountNumber(row.account);
				detachRow.run(`${key}#vk:${otherNum || 'dead'}`, row.package_id, key);
			}
		}

		say('authors', `защищено от чужих мёртвых/снятых паков: ${deadPoisonedVk.size}`);
	}

	// Контур 3 (часть 1 — merge): ручное сведение профилей по author_rules
	// (например, «lord_buba» → «lord» для паков одного автора, выложенных
	// через аккаунт-агрегатор друга). Выполняется до APPLY_CHOSEN_NAMES_SQL.
	const mergeRules = authorRules.filter(rule => rule.kind === 'merge' && rule.sourceKey && rule.targetKey);
	let ruleMerges = 0;

	if (mergeRules.length > 0) {
		const rawTargets = new Map(mergeRules.map(rule => [rule.sourceKey, rule.targetKey]));
		const resolveTarget = key => {
			let cur = key;
			const visited = new Set([cur]);

			while (rawTargets.has(cur)) {
				const next = rawTargets.get(cur);

				if (!next || visited.has(next)) {
					break;
				}

				visited.add(next);
				cur = next;
			}

			return cur;
		};

		const readTargetInfo = database.prepare(`
			SELECT canon_name, canon_account, canon_steam
			FROM pack_authors
			WHERE canon_key = ?
		`);
		const findByCanon = database.prepare(`
			SELECT package_id, author_key, canon_name, canon_account, canon_steam
			FROM pack_authors
			WHERE canon_key = ?
		`);
		const findByAuthorKey = database.prepare(`
			SELECT package_id, author_key, canon_name, canon_account, canon_steam
			FROM pack_authors
			WHERE author_key = ?
		`);
		const applyMergeRow = database.prepare(`
			UPDATE pack_authors
			SET canon_key = ?, canon_name = ?, canon_account = ?, canon_steam = ?
			WHERE package_id = ? AND author_key = ?
		`);

		for (const sourceKey of rawTargets.keys()) {
			const targetKey = resolveTarget(sourceKey);

			if (!targetKey || targetKey === sourceKey) {
				continue;
			}

			const targetRows = readTargetInfo.all(targetKey);
			const targetAccounts = new Set(targetRows.map(r => r.canon_account).filter(Boolean));
			const targetSteams = new Set(targetRows.map(r => r.canon_steam).filter(Boolean));
			const targetAccount = targetAccounts.size === 1 ? [...targetAccounts][0] : null;
			const targetSteam = targetSteams.size === 1 ? [...targetSteams][0] : null;
			const targetName = targetRows[0]?.canon_name ?? null;

			let sourceRows = findByCanon.all(sourceKey);

			if (sourceRows.length === 0 && !isSplitCanonKey(sourceKey)) {
				sourceRows = findByAuthorKey.all(sourceKey);
			}

			if (sourceRows.length === 0) {
				continue;
			}

			for (const row of sourceRows) {
				const keepAccount = targetAccount && row.canon_account === targetAccount ? targetAccount : null;
				const keepSteam = targetSteam && row.canon_steam === targetSteam ? targetSteam : null;
				applyMergeRow.run(
					targetKey,
					targetName || row.canon_name,
					keepAccount,
					keepSteam,
					row.package_id,
					row.author_key,
				);
			}

			ruleMerges++;
			say('authors', `Контур 3 (merge): ${sourceKey} → ${targetKey} (${sourceRows.length} строк)`);
		}
	}

	// Последним, когда люди уже сведены и страницы ВК проставлены: выбор ника
	// проверяется ровно по ним (см. CHOSEN_NAMES_SQL в src/author-names.js).
	// Без этого шага каждая ночь возвращала бы автору имя по счёту паков,
	// а выкладка следом — снова выбранное, и строки подписей ездили бы наверх
	// туда и обратно
	const chosen = database.prepare(APPLY_CHOSEN_NAMES_SQL).run().changes;

	// Контур 3 (часть 2 — override): ручное отображаемое имя из author_rules
	// всегда сильнее автоматического выбора написания и author_names
	let ruleOverrides = 0;
	const applyOverrideName = database.prepare('UPDATE pack_authors SET canon_name = ? WHERE canon_key = ?');

	for (const rule of authorRules) {
		if (rule.kind === 'override' && rule.sourceKey && rule.displayName) {
			const changed = applyOverrideName.run(rule.displayName, rule.sourceKey).changes;

			if (changed > 0) {
				ruleOverrides++;
				say('authors', `Контур 3 (override): ${rule.sourceKey} → «${rule.displayName}» (${changed} строк)`);
			}
		}
	}

	if (dryRun) {
		database.exec('ROLLBACK');
	} else {
		database.exec('COMMIT');
	}

	say('authors', `подписей ${signatures.size}; сведено ${merged} лишних к ${people} авторам `
		+ `(паки выложены с одной страницы ВК)`
		+ `${steamMerged ? ` и ${steamMerged} к ${steamPeople} авторам Steam` : ''}`
		+ `; опечаток ${typos}; с номером страницы ${marked}`
		+ `${steamMarked ? `; с SteamID ${steamMarked}` : ''}; `
		+ `строк с ником, выбранным автором, ${chosen}`
		+ `${ruleMerges || ruleOverrides ? `; правил Контура 3: слияний ${ruleMerges}, переименований ${ruleOverrides}` : ''}`);

	return { multiUploaders, splitStats };
	} catch (error) {
		database.exec('ROLLBACK');
		throw error;
	}
}

/** Написания подписи с двумя счётчиками: сколько паков всего и сколько живых. */
const spellingCounts = item => [...item.spellings.entries()]
	.map(([name, all]) => ({ name, all, live: item.live.get(name) ?? 0 }));

/**
 * Написание, под которым человека знают: то, которым подписано больше паков.
 *
 * Считаются сперва живые паки, и только если живых нет ни одного — все подряд.
 * Разница не умозрительная: у «пети» три пака подписаны «петя» и три
 * «baziltred», но все три первых давно мертвы, а в библиотеке стоят вторые —
 * и звать человека именем, которого на сайте нет ни на одной карточке, значит
 * уводить с карточки «baziltred» на страницу «петя».
 *
 * При равенстве — то, что короче и раньше по алфавиту, чтобы выбор не плясал
 * от запуска к запуску.
 */
function bestSpelling(counts) {
	const live = counts.filter(item => item.live > 0);
	const pool = live.length > 0
		? live.map(item => ({ name: item.name, packs: item.live }))
		: counts.map(item => ({ name: item.name, packs: item.all }));

	return pool
		.sort((a, b) => b.packs - a.packs || a.name.length - b.name.length || a.name.localeCompare(b.name))[0]
		.name;
}

const mainSpelling = item => bestSpelling(spellingCounts(item));

/**
 * Короче этого подписи на опечатки не проверяются вовсе.
 *
 * В четырёх буквах одна ошибка — это уже другое слово: «Anna» и «Anny» с одной
 * страницы ВК бывают и двумя разными людьми, а «magneticalsmit»
 * и «magneticalsmith» — нет. Порог тот же по духу, что и у поиска
 * (см. allowedErrors в src/fuzzy.js): там короткие слова тоже не прощают ничего.
 */
const NEAR_MIN_LENGTH = 6;

/**
 * Одна ли это подпись с опечаткой: вставленная, потерянная, перепутанная буква
 * или две соседние, поменянные местами.
 *
 * Считается не расстоянием Левенштейна, а разбором четырёх случаев подряд:
 * их всего четыре, каждый читается строкой, а общая мера прощала бы ещё
 * и вторую ошибку, если её попросить, — а её здесь просить нельзя.
 */
function nearDuplicate(one, two) {
	if (Math.min(one.length, two.length) < NEAR_MIN_LENGTH || Math.abs(one.length - two.length) > 1) {
		return false;
	}

	if (one === two) {
		return false;
	}

	// Первое расхождение слева и первое справа. Если между ними не осталось
	// ничего, кроме одной буквы (или одной пары), — это одна ошибка
	let head = 0;

	while (head < one.length && head < two.length && one[head] === two[head]) {
		head++;
	}

	let tail = 0;

	while (tail < one.length - head && tail < two.length - head
		&& one[one.length - 1 - tail] === two[two.length - 1 - tail]) {
		tail++;
	}

	const left = one.length - head - tail;
	const right = two.length - head - tail;

	// Лишняя или пропавшая буква — и подмена одной буквы на другую
	if ((left <= 1 && right <= 1)) {
		return true;
	}

	// Две соседние буквы наоборот: «поттре» вместо «поттер»
	return left === 2 && right === 2
		&& one[head] === two[head + 1] && one[head + 1] === two[head];
}

/**
 * Номер страницы ВК из её адреса, или null.
 *
 * Адрес автора приходит из ВК в двух видах: vk.com/id123456 — так его строит
 * обход по номеру отправителя сообщения (см. buildAuthor в src/vkapi.js), —
 * и vk.com/короткое_имя, как он записан у старых паков, разобранных ещё
 * по странице обсуждения. Для второго вида accounts.js берёт номер отправителя
 * из исходного сообщения до слияния. Не подтвердился пост — остаётся короткое
 * имя без номера: нынешний владелец этого имени может быть другим человеком.
 *
 * Почему это важно именно здесь. Войдя, ВК называет сайту номер — и только
 * номер. Сравнить его с коротким именем нельзя ничем, поэтому подпись,
 * у которой известно лишь короткое имя, остаётся без метки: пусть автор
 * не подтвердится, чем подтвердится не тот.
 *
 * Страницы сообществ (vk.com/club123, vk.com/public123) не в счёт по той же
 * причине с другой стороны: войти сообществом нельзя, и метка на нём была бы
 * меткой, которую некому предъявить.
 */
function accountNumber(url) {
	return /^https:\/\/vk\.com\/id(\d+)$/.exec(String(url ?? '').trim())?.[1] ?? null;
}
