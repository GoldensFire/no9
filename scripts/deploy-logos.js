// Обложки — наверх, без остального сайта.
//
// ————— зачем отдельная команда —————
//
// Обложки ездили наверх статикой главного Worker'а, а её собирает
// scripts/build-web.js, которому нужен сам сайт: web/, cf/src/, src/meta/.
// В публичном репозитории их нет намеренно, поэтому ночной и ежечасный обход
// в Actions статику не собирают и `wrangler deploy` не запускают вовсе
// (см. dbOnly в scripts/deploy/options.js). Выходило так: строку пака обход
// клал в D1 каждый час, а картинку не мог положить никогда — она ждала
// выкладки из дома. Пак 21554 нашёлся 30 августа 2026 в 14:54 совсем готовым,
// вместе с уменьшенной копией в data/thumbs, и всё равно висел на сайте
// квадратом с буквой, пока сайт не выложили руками.
//
// Здесь нужны ровно две вещи: папки data/thumbs и data/previews, которые
// приезжают с полки вместе с базой (см. scripts/state/shelf.js), и wrangler.
// Ни страниц, ни стилей, ни кода Worker'а — потому эта команда и работает
// в Actions.
//
// Папок стало две, и это та же история во второй раз. Крупную копию — ту,
// что уезжает в чужое окно карточкой ссылки, — возила статика главного
// Worker'а, то есть только домашняя выкладка. Пак 21599 нашёлся обходом,
// получил обложку на карточке в тот же час, а в Discord разворачивался
// заголовком и пустым серым прямоугольником: картинки по /logos/preview/
// наверху не было и взяться ей было неоткуда. Теперь обе копии считаются
// при разборе пака (см. fetchLogo в src/indexer/parse.js), обе ездят
// на полке и обе уезжают отсюда одной выкладкой.
//
// ————— почему это не стоит ни запроса —————
//
// Выкладывается Worker, который за самими обложками не просыпается: файл,
// который в "assets" нашёлся, Cloudflare отдаёт сам, не доходя до "main",
// и в счёт обращений такое не идёт вовсе. Код у него есть, но всего на один
// случай — «такой обложки нет» (см. cf/logos/src/index.js). Отдавать обложки кодом — из R2, из KV, откуда
// угодно — значило бы платить за каждую: два десятка на странице выдачи,
// тридцать тысяч просмотров в день — шестьсот тысяч обращений при суточном
// пределе в сто тысяч. Кэш тут не помощник: ответ из кэша Worker'а считается
// наравне с тем, ради которого Worker просыпался.
//
// Адреса картинок при этом не меняются: Worker стоит не на своём имени, а на
// маршрутах firepacks.net/logos/thumb/* и /logos/preview/* — те точнее, чем хост
// целиком, и потому срабатывают раньше главного сайта (см. "routes"
// в cf/logos/wrangler.jsonc). Значит, ни logoUrl с previewUrl в src/logo.js,
// ни ссылка из cf/src/library/packs.js, ни og:image страницы пака трогать
// не пришлось.

import fs from 'node:fs';
import path from 'node:path';

import { local, previewsPath, root, subjectIconsPath, thumbsPath } from './deploy/options.js';
import { hasVpsConfig, run, sleep, VPS_ENV } from './deploy/wrangler.js';
import { siteOrigin } from './deploy/site.js';
import { logoUrl, previewUrl } from '../src/logo.js';

/**
 * Собрать папку и показать, что уехало бы, — не трогая ни Cloudflare, ни сайт.
 * Ключ для проверки руками: тестов в проекте нет, а посмотреть, что именно
 * складывается наверх, надо уметь без выкладки.
 */
const dryRun = process.argv.includes('--dry-run');

/**
 * Положить обложки не своему Worker'у, а в статику главного — в cf/public.
 *
 * Нужно это дважды. Первое — местная проверка: `wrangler dev` поднимает один
 * Worker и маршрутов между двумя не разыгрывает, так что по /logos/thumb/
 * не нашлось бы ничего, и проверка врала бы про сайт квадратами с буквами
 * на каждой карточке. Второе — запасной ход выкладки: не вышло отправить
 * обложки своим Worker'ом, а главный сейчас поедет наверх без них — пусть
 * увезёт их с собой, как возил раньше (см. logos в scripts/deploy-cf.js).
 *
 * Одного этого мало, и в этом вся затея: cf/public собирает
 * scripts/build-web.js, которого в Actions нет.
 */
const intoSite = local || process.argv.includes('--into-site');

/** Конфиг маленького Worker'а и папка, которую он отдаёт. */
const CONFIG = path.join('cf', 'logos', 'wrangler.jsonc');
const publicPath = path.join(root, 'cf', 'logos', 'public');

/**
 * Куда внутри папки ложатся файлы. Не «как удобнее», а как просят: статику
 * Cloudflare ищет по пути запроса от корня папки, и обложка, которую просят
 * по /logos/thumb/21554.avif, обязана лежать в logos/thumb/21554.avif.
 * Отсюда и лишние две ступени вложенности — благодаря им адрес остался прежним.
 */
const inside = (folder, kind) => path.join(folder, 'logos', kind);

/**
 * Что этот Worker возит. Две картинки на пак, и обе обязаны ехать вместе.
 *
 * `thumb` — обложка карточки 144×144, её показывает сам сайт.
 * `preview` — крупная копия 512×512, её показывает чужое окно, когда паком
 * поделились ссылкой (см. previewName в src/logo.js).
 *
 * Прежде здесь была одна первая, а вторую возила статика главного Worker'а —
 * то есть только домашняя выкладка. Пак, найденный ежечасным обходом, получал
 * обложку на карточке через час, а картинку в Discord — никогда, пока сайт
 * не выложат руками: ссылкой делились, и в чужом окне был пустой серый
 * прямоугольник (пак 21599, сентябрь 2026). Теперь обе копии считаются при
 * разборе пака (см. fetchLogo в src/indexer/parse.js) и обе ездят на полке,
 * так что обходу есть что положить.
 */
const KINDS = [
	{ kind: 'thumb', from: thumbsPath, name: 'обложки карточек' },
	{ kind: 'preview', from: previewsPath, name: 'крупные копии для чужих окон' },
];

/** Статика главного Worker'а — куда обложки ложатся при --into-site. */
const sitePath = path.join(root, 'cf', 'public');

/**
 * Сколько обложке жить в браузере. Сутки — и это правка по живому случаю:
 * здесь стоял вечный кэш с immutable, и правило это Cloudflare прикладывает
 * не к файлу, а к адресу, включая ответ «такой обложки нет». А «нет» тут дело
 * обычное: строка пака уезжает в D1 одной выкладкой, картинка — следующей,
 * и всякий, кто открыл пак между ними, запоминал пустоту на год вперёд
 * и переспрашивать больше не приходил (паки 15915–15917 и 16554).
 *
 * Лишним расходом сутки не оборачиваются: ETag у файлов есть, и назавтра
 * браузеру приходит «не менялось» в несколько десятков байт. А тем, кто уже
 * успел запомнить год, помогает отпечаток в самой ссылке — LOGO_VERSION
 * в src/logo.js.
 *
 * Правило это жило в HEADERS в scripts/build-web.js, пока обложки уезжали
 * статикой главного Worker'а. Теперь их отдаёт этот, и правило переехало
 * вместе с ними: в чужой папке оно бы уже ничего не значило.
 *
 * Приписка stale-while-revalidate — про то, чего сутки всё-таки стоят.
 * «Несколько десятков байт» — это про размер ответа, а не про его цену:
 * на странице выдачи обложек два десятка, и назавтра браузер ходит за каждой,
 * прежде чем её показать. Ходка до сервера на телефоне — это не байты,
 * это сотня-другая миллисекунд, и умножается она на число обложек.
 *
 * С этой припиской назавтра обложка показывается сразу, из памяти браузера,
 * а спрашивает он про неё в ту же секунду, но уже за спиной у страницы:
 * ответ пригодится следующему открытию.
 *
 * На тот самый случай, ради которого здесь стоят сутки, это почти не влияет.
 * Запомненная пустота («такой обложки нет») тоже станет показываться
 * из памяти — но ровно одно открытие, потому что тем же открытием уйдёт
 * и вопрос, а ответ на него уже будет настоящим. Против года, который
 * запоминался при immutable, это по-прежнему ничто.
 *
 * У крупных копий строка та же, слово в слово, и это не копипаста: правило
 * у них одно и то же по существу — файл под этим адресом не меняется никогда
 * (имя копии — это номер пака), а меняется только то, есть он или ещё нет.
 * Прежде у них стоял голый max-age без приписки: правило жило в другом файле
 * (scripts/build-web.js), и держать две половины одного правила в согласии
 * было некому. Теперь обе едут отсюда.
 */
/**
 * Обложки версионированы (?v=4 в src/logo.js), а на отсутствующую обложку
 * cf/logos/src/index.js отвечает честным 404 с Cache-Control: no-store —
 * поэтому найденные файлы можно безопасно кэшировать на год с immutable.
 */
const HEADERS = `# Собрано scripts/deploy-logos.js

/logos/thumb/*
  Cache-Control: public, max-age=31536000, immutable

/logos/preview/*
  Cache-Control: public, max-age=31536000, immutable

/subject-icons/*
  Cache-Control: public, max-age=86400, stale-while-revalidate=604800
`;

/** Сколько раз спросить сайт про обложку и сколько ждать между попытками, с. */
const TRIES = [2, 3, 5, 10, 15];

/**
 * Собрать папку заново. Именно заново, а не «дописать недостающее»: картинки
 * паков, которых в базе больше нет, сборка выметает со склада
 * (см. `swept` в scripts/build-web.js), и папка, которую только дополняют,
 * держала бы их наверху вечно.
 *
 * Копируем, а не переносим: data/thumbs и data/previews — единственные склады,
 * из них же берут домашний сайт и полка.
 *
 * Обе картинки складываются одним заходом и уезжают одной выкладкой — иначе
 * между ними снова завёлся бы разрыв, из-за которого всё это и переписывалось
 * (см. KINDS выше).
 *
 * @returns {{total: number, counts: Record<string, number>}} сколько чего сложено
 */
function collect(folder) {
	// Сносим только свою папку: cf/public собирает и вычищает
	// scripts/build-web.js, и снести её отсюда значило бы стереть весь сайт.
	if (folder === publicPath) {
		fs.rmSync(folder, { recursive: true, force: true });
	}

	// Правило кэша — тоже только своей: в cf/public лежит свой _headers,
	// собранный scripts/build-web.js, и затирать его отсюда было бы разбоем.
	// Картинкам там оно и не нужно — их отдаёт не эта папка, а Worker выше.
	if (folder === publicPath) {
		fs.mkdirSync(folder, { recursive: true });
		fs.writeFileSync(path.join(folder, '_headers'), HEADERS, 'utf8');
	}

	const counts = {};
	let total = 0;

	for (const { kind, from } of KINDS) {
		fs.mkdirSync(inside(folder, kind), { recursive: true });

		// Склада может не быть вовсе — так выглядит машина, на которой ещё
		// ни разу не разбирали паки. Пустая папка при этом заводится: без неё
		// адреса этого вида отдавали бы 404 от статики вместо честного "no-store"
		// из "main" (см. cf/logos/src/index.js).
		if (!fs.existsSync(from)) {
			counts[kind] = 0;
			continue;
		}

		// Только .avif, и не из брезгливости: имя копии оканчивается на .avif
		// (см. thumbName и previewName в src/logo.js), а всё прочее в этой
		// папке — обрезки от оборвавшегося уменьшения (.tmp-…, см. resizeInto
		// в src/thumbs.js).
		const names = fs.readdirSync(from).filter(name => name.endsWith('.avif'));

		for (const name of names) {
			fs.copyFileSync(path.join(from, name), path.join(inside(folder, kind), name));
		}

		counts[kind] = names.length;
		total += names.length;
	}

	// Иконки тем «Пак целиком про одно»: дома берём web/subject-icons и кладём поверх
	// свежие находки ночного прохода из data/subject-icons; в Actions — только data/subject-icons
	// с полки. Пустая папка всё равно создаётся, чтобы на промах срабатывал 404 no-store.
	const iconsOut = path.join(folder, 'subject-icons');
	fs.mkdirSync(iconsOut, { recursive: true });
	const iconSources = [path.join(root, 'web', 'subject-icons'), subjectIconsPath];
	const iconNames = new Set();

	for (const srcDir of iconSources) {
		if (!fs.existsSync(srcDir)) {
			continue;
		}

		for (const name of fs.readdirSync(srcDir).filter(file => file.endsWith('.avif'))) {
			fs.copyFileSync(path.join(srcDir, name), path.join(iconsOut, name));
			iconNames.add(name);
		}
	}

	counts.subjectIcons = iconNames.size;
	total += iconNames.size;

	return { total, counts };
}

/**
 * Обложка самого позднего пака на складе. Ею и проверяем: если чего наверху
 * и нет, так это обложки пака, разобранного этим самым обходом полминуты
 * назад, — то есть ровно того случая, ради которого всё это заведено.
 *
 * По номеру пака, а не по времени файла, и это правка по живому случаю.
 * Имя копии — это номер пака (см. thumbName в src/logo.js), номера раздаются
 * по возрастанию, и самый большой — это и есть последний найденный пак.
 * Времени же файла верить нельзя: склад приезжает с полки свёртком, tar
 * проставляет времена по-своему, и проверка раз за разом спрашивала про один
 * и тот же давно лежащий там файл. Спрашивать про заведомо доехавшее —
 * значит не спрашивать вовсе.
 */
function newest(names) {
	let best = null;
	let top = -1;

	for (const name of names) {
		const id = Number.parseInt(name, 10);

		if (Number.isFinite(id) && id > top) {
			top = id;
			best = name;
		}
	}

	return best ?? names[0] ?? null;
}

/**
 * Спросить сайт, отдаётся ли картинка. Не «команда прошла», а «картинка видна»:
 * между выложенным Worker'ом и работающим маршрутом есть разница, и заметить
 * её должны мы, а не посетитель.
 *
 * Отвечает на вопрос «маршрут вообще стоит?» — а он один на все три тысячи
 * картинок этого вида, поэтому и хватает одной.
 *
 * Спрашивается теперь про оба вида, и это не перестраховка: маршрутов
 * у Worker'а тоже два, и встать они могут порознь. Промолчи мы про второй —
 * вышло бы ровно то, с чего всё начиналось: обложки на карточках есть,
 * а в Discord пустой прямоугольник, и узнаётся об этом от посетителя.
 *
 * @param {string} kind «thumb» или «preview» — для строки про маршрут
 * @param {(name: string) => string} link чем строится адрес: logoUrl или previewUrl
 */
async function visible(kind, link, name) {
	const origin = await siteOrigin();

	if (!origin) {
		console.log('Адрес сайта не спросился — проверить картинку нечем.');
		return true;
	}

	const address = `${origin}${link(name)}`;

	for (let attempt = 0; ; attempt += 1) {
		let complaint;

		try {
			const response = await fetch(address, { method: 'HEAD', headers: { 'Cache-Control': 'no-cache' } });

			if (response.ok) {
				console.log(`На месте: ${address}`);
				return true;
			}

			complaint = `${response.status}`;
		} catch (error) {
			complaint = error.message;
		}

		if (attempt === TRIES.length) {
			console.error('');
			console.error(`Картинка не отдаётся (${complaint}): ${address}`);
			console.error('');
			console.error(`Worker выложен, значит дело в маршруте: /logos/${kind}/* на firepacks.net`);
			console.error('должен вести на firepacks-logos. Посмотреть, что там стоит:');
			console.error('  npx wrangler deployments list -c cf/logos/wrangler.jsonc');
			console.error('Если маршрута нет, а сам Worker есть — у ключа Cloudflare не хватает');
			console.error('права Zone → Workers Routes → Edit (шаблон «Edit Cloudflare Workers»');
			console.error('его даёт; урезанный вручную ключ — нет).');
			return false;
		}

		const wait = TRIES[attempt];
		console.log(`Ещё не отдаётся (${complaint}) — ждём ${wait} с и пробуем снова.`);
		sleep(wait);
	}
}

async function syncLogosToVps(folder) {
	const groups = [
		{ kind: 'thumb', dir: inside(folder, 'thumb'), label: 'обложки карточек' },
		{ kind: 'preview', dir: inside(folder, 'preview'), label: 'крупные копии' },
		{ kind: 'subject-icons', dir: path.join(folder, 'subject-icons'), label: 'иконки тем' },
	];

	const auth = { Authorization: `Bearer ${VPS_ENV.VPS_INTERNAL_TOKEN}` };
	let totalUploaded = 0;

	for (const group of groups) {
		if (!fs.existsSync(group.dir)) continue;
		const names = fs.readdirSync(group.dir).filter(n => n.endsWith('.avif'));
		if (names.length === 0) continue;

		const checkRes = await fetch(`${VPS_ENV.VPS_URL}/_internal/logos/check`, {
			method: 'POST',
			headers: { ...auth, 'Content-Type': 'application/json' },
			body: JSON.stringify({ kind: group.kind, names }),
			signal: AbortSignal.timeout(30_000),
		});
		const checkBody = await checkRes.json().catch(() => null);
		if (!checkRes.ok || !checkBody?.success) {
			throw new Error(`VPS logos check (${group.kind}): HTTP ${checkRes.status}`);
		}

		const missing = checkBody.missing ?? [];
		console.log(`  VPS ${group.label}: всего ${names.length}, новых к отправке ${missing.length}`);

		if (dryRun || missing.length === 0) continue;

		let cursor = 0;
		const workers = Array.from({ length: Math.min(8, missing.length) }, async () => {
			while (cursor < missing.length) {
				const name = missing[cursor++];
				const buf = fs.readFileSync(path.join(group.dir, name));
				let ok = false;
				for (let attempt = 1; attempt <= 3; attempt++) {
					try {
						const res = await fetch(
							`${VPS_ENV.VPS_URL}/_internal/logos/${group.kind}/${encodeURIComponent(name)}`,
							{ method: 'PUT', headers: { ...auth, 'Content-Type': 'image/avif' }, body: buf, signal: AbortSignal.timeout(20_000) },
						);
						if (res.ok) {
							ok = true;
							break;
						}
					} catch {
						// retry
					}
					await new Promise(r => setTimeout(r, 500 * attempt));
				}
				if (!ok) {
					throw new Error(`Не удалось загрузить обложку ${group.kind}/${name} на VPS`);
				}
				totalUploaded += 1;
			}
		});
		await Promise.all(workers);
	}

	if (!dryRun) {
		console.log(`Обложки на VPS синхронизированы (отправлено новых: ${totalUploaded}).`);
	}
}

async function main() {
	// Спрашиваем про склад обложек, а не про оба: без него выкладывать нечего
	// в самом деле — это картинки, которые видны на самом сайте. Склад крупных
	// копий может отставать (он завёлся позже) или быть пустым, и это не повод
	// не везти обложки.
	if (!fs.existsSync(thumbsPath)) {
		console.log('Склада обложек нет (data/thumbs) — выкладывать нечего.');
		return;
	}

	const folder = intoSite ? sitePath : publicPath;
	const { total, counts } = collect(folder);

	if (total === 0) {
		console.log('На складе нет ни одной картинки — выкладывать нечего.');
		return;
	}

	for (const { kind, name } of KINDS) {
		const at = inside(folder, kind);
		const weight = fs.readdirSync(at)
			.reduce((sum, file) => sum + fs.statSync(path.join(at, file)).size, 0);

		console.log(`  ${name}: ${counts[kind]} (${(weight / 1024 / 1024).toFixed(1)} МБ)`);
	}

	if (counts.subjectIcons > 0) {
		const at = path.join(folder, 'subject-icons');
		const weight = fs.readdirSync(at)
			.reduce((sum, file) => sum + fs.statSync(path.join(at, file)).size, 0);

		console.log(`  иконки тем: ${counts.subjectIcons} (${(weight / 1024 / 1024).toFixed(1)} МБ)`);
	}

	// Крупных копий меньше, чем обложек, — значит, часть паков делится ссылкой
	// без картинки. Это не поломка выкладки, а незаконченная починка склада:
	// такие паки разобраны до того, как крупная копия стала считаться при
	// разборе, и оригинала у них давно нет (см. picturesFit в src/indexer/parse.js).
	if (counts.preview < counts.thumb) {
		const behind = counts.thumb - counts.preview;
		console.log(`\nУ ${behind} пак(ов) нет крупной копии — ссылка на них развернётся`);
		console.log('в чужом окне заголовком без картинки. Догнать (один раз, с походом в ВК):');
		console.log('  node src/indexer.js --logos --refit');
	}

	if (intoSite) {
		console.log('\nКартинки положены в статику главного Worker\'а (cf/public) — своим Worker\'ом не отправляем.');
		return;
	}

	if (hasVpsConfig()) {
		await syncLogosToVps(folder);

		if (dryRun) {
			console.log('\nПроверка: на VPS ничего не отправлено.');
			return;
		}
	} else {
		// Наверх уедут не все три тысячи, а только те, которых там ещё нет: файлы
		// на стороне Cloudflare узнаются по содержимому, и обычная ночь отправляет
		// одну-две картинки. Отсюда и весь расчёт: обложка нового пака оказывается
		// на сайте за те же секунды, что и его строка в D1.
		run('npx', ['wrangler', 'deploy', '-c', CONFIG, ...(dryRun ? ['--dry-run'] : [])]);

		if (dryRun) {
			console.log('\nПроверка: папка собрана, наверх ничего не отправлено.');
			return;
		}
	}

	// Проверяем оба маршрута, и каждый — своим самым поздним файлом. Склады
	// могут расходиться (крупная копия есть не у всякого пака), поэтому «самый
	// поздний» считается по каждому отдельно, а не берётся один на двоих:
	// спросив про пак, крупной копии у которого нет и не было, мы получили бы
	// честный 404 и решили, что сломан маршрут.
	let allThere = true;

	for (const { kind, from } of KINDS) {
		if (!fs.existsSync(from)) {
			continue;
		}

		const check = newest(fs.readdirSync(from).filter(name => name.endsWith('.avif')));

		if (!check) {
			continue;
		}

		if (!await visible(kind, kind === 'thumb' ? logoUrl : previewUrl, check)) {
			allThere = false;
		}
	}

	if (!allThere) {
		process.exit(1);
	}
}

await main();
