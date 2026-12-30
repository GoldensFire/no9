// Ночной обход базы: собрать всё новое и выложить наверх. Одна команда,
// которую запускает расписание, — `npm run nightly`.
//
// Почему это отдельный файл, а не строчка в планировщике. Шагов два, и второй
// имеет смысл только после первого: сначала индексатор дополняет домашнюю базу
// (ВК, разбор паков, статистика, Gemini), потом выкладка увозит её в Cloudflare.
// Записанные в планировщик две команды подряд выполнились бы обе, даже если
// первая упала, — и наверх уехала бы недособранная база. Здесь же падение
// индексатора отменяет выкладку.
//
// Второе, ради чего это здесь: след. Ночной запуск некому смотреть, и без записи
// «прошло за 40 минут, добавлено 12 паков» о том, что расписание вообще работает,
// узнать неоткуда. Каждый запуск пишет свой файл в data/nightly, а сама папка
// подчищается: тридцати последних ночей хватает, чтобы понять, когда сломалось.
//
// Размечает ночь всегда одной и той же моделью — Gemini 3.5 Flash-Lite (см.
// NIGHT_MODEL ниже). Кончились у неё суточные запросы — ночь на этом и кончается:
// очередь никуда не денется, а разметка вперемешку разными моделями хуже,
// чем разметка не сегодня. У ежечасного обхода (--only-fresh) правило обратное
// и по обратной причине: у него в очереди один пак, и бросить его до утра
// неразмеченным хуже, чем разметить чем придётся (см. HOUR_FALLBACK).
//
// И у ночи есть срок. Обход сам собой не кончается — очередь в базе на тысячи
// паков, — и раньше он кончался тем, что его убивали: в облаке на шести часах,
// посреди запроса, вместе со всем, что стояло дальше. Теперь ночь считает время
// сама и уходит с запасом на выкладку (см. BUDGET_DEFAULT).
//
// Ключи: --no-deploy  — только собрать базу дома, наверх не выкладывать.
//        --no-fresh   — одним проходом по всей базе, без забега за свежим (см. ниже).
//        --fresh=N    — сколько суток считать свежими (по умолчанию 3).
//        --minutes=N  — сколько всего минут отпущено ночи (по умолчанию 240).
//
// Всё остальное уходит индексатору как есть, поэтому ночь можно сделать легче,
// чем полный проход: `npm run nightly -- --steps=stats,recalc` обновит только
// статистику и уровни, не трогая ни ВК, ни Gemini.
//
// ————— почему проходов два —————
//
// Ночь конечна, а очередь — нет. Суточного лимита Gemini хватает на несколько
// сотен паков, нерасмеченных в базе тысячи, и всякий ночной обход обрывается
// на середине по лимиту: вопрос не в том, что успеется, а в том, что останется
// несделанным. Порядок очереди («сначала свежие», см. NEWEST_FIRST в индексаторе)
// это учитывал, но лишь внутри одного прохода — а проход этот начинался
// с обхода обсуждений и разбора всего накопившегося, и пак, выложенный вечером,
// вставал в общую очередь наравне с трёхлетними.
//
// Теперь ночь начинается с короткого забега: обойти обсуждения и сделать
// со свежевыложенными паками всё, что умеем, — разобрать, снять статистику,
// разметить, описать, докачать логотипы. Работы там на несколько десятков паков,
// то есть на считаные минуты, и упереться в лимиты она не успевает. И только
// после этого начинается длинный проход по всей остальной базе — тот самый,
// который непременно оборвётся, но оборвётся уже после того, как сегодняшнее
// сделано.
//
// Кто это запускает — дело десятое, и оба способа зовут одну и ту же команду:
//   дома   — задание Windows, его заводит scripts/schedule-nightly.ps1
//            (он же считает, во сколько по местным часам наступает полночь
//            по Москве);
//   в облаке — GitHub Actions, .github/workflows/nightly.yml. Там перед этим
//            приезжает база, а после — уезжает обратно (см. scripts/state.js).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../src/config.js';
import { STRONGEST_MODEL } from '../src/gemini-models.js';
import { pullPendingRescans, markRescans } from './deploy/rescan.js';
import { translatePendingTextEdits } from './deploy/translate-text-edits.js';
import { purgeVpsCache } from './deploy/d1.js';
import { captureMonthlySnapshotSync } from './backfill-author-ranks.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vpsLocal = process.argv.includes('--vps-local')
	|| process.env.VPS_LOCAL === '1'
	|| (Boolean(process.env.VPS_DB_PATH) && !process.env.GITHUB_ACTIONS);
const logsPath = process.env.VPS_LOGS_DIR || path.join(root, 'data', 'nightly');

/** Сколько последних отчётов держим. */
const KEEP_LOGS = 30;

const deploy = !process.argv.includes('--no-deploy');

/**
 * Чем ночь размечает паки — всегда одним и тем же.
 *
 * Раньше здесь стоял ключ --fallback: кончились у модели суточные запросы —
 * перейди на соседнюю Flash-Lite и работай дальше. Считалось это выгодой:
 * лишняя тысяча размеченных паков за ночь вместо остановки на середине.
 *
 * Выгода вышла мнимой. Разметка — не работа «лишь бы сделать»: пак, размеченный
 * слабой моделью, придётся переспрашивать, и переспрашивать вручную, потому что
 * по базе не видно, где в ней ошибка. Ночь же выбирала модель не по тому, какая
 * лучше, а по тому, у какой к трём часам остались запросы, — и половина базы
 * размечалась моделью, которую никто для неё не выбирал. Хуже того, галочка
 * «переспросить размеченное моделью послабее» после этого показывала не то,
 * что ночью не хватило времени, а то, что ночью не хватило квоты.
 *
 * Поэтому модель у ночи одна и названа прямо здесь. Кончились у неё запросы —
 * ночь кончилась, а очередь никуда не денется: непеределанное сделает следующая.
 * Ключ --model перебивает выбранное на странице обновления, так что ночь
 * не зависит и от того, что там выбрали днём для разовой работы.
 */
const NIGHT_MODEL = '--model=gemini-3.5-flash-lite';

/**
 * А все НОВЫЕ паки (и ежечасный обход --only-fresh, и забег за свежим в начале
 * ночи) размечаются сильнейшими доступными моделями по убыванию: начинаем
 * с флагмана (STRONGEST_MODEL = gemini-4-helium), а если он сейчас недоступен,
 * перегружен или выбрал суточный лимит — спускаемся по рангу вниз
 * (Hydrogen → 3.8 Flash → 3.7 Flash → ... → 3.5 Flash-Lite → 3.1 Flash-Lite).
 */
const FRESH_MODEL = `--model=${STRONGEST_MODEL}`;
const FRESH_FALLBACK = '--fallback=any';

/**
 * Сколько всего минут отпущено ночи — вместе с выкладкой.
 *
 * Число это не про экономию, а про то, чтобы работа доехала до сайта. Очередь
 * разметки бесконечна: паков в базе тысячи, за ночь размечаются сотни, и обход
 * сам собой не кончается никогда — он кончается тем, что его убивают. В облаке
 * убивает GitHub на шести часах, и убивает грубо: работа обрывается посреди
 * запроса, а всё, что стоит после неё, — выкладка, отчёт — не выполняется вовсе.
 * Так прошли две ночи подряд, 16 и 17 августа 2026: по пять с лишним часов
 * разметки, около двух тысяч размеченных паков, и ни одного на сайте.
 *
 * Поэтому ночь знает свой срок сама и уходит с запасом: индексатору отдаётся
 * время до срока минус запас на выкладку, и он сворачивает очередь по часам
 * (см. --minutes в src/indexer/options.js). Заканчивается всё как обычно — сборкой,
 * выкладкой и отчётом, только сделано за ночь меньше. Меньше, зато на сайте.
 *
 * Четыре часа — не круглое число, а мерка по живой ночи: пять часов разметки
 * шли в один и тот же предел суточных запросов Gemini, то есть последний час
 * упирался уже не в работу, а в ожидание квоты.
 */
const BUDGET_DEFAULT = 240;
const budget = Number(process.argv.find(arg => arg.startsWith('--minutes='))?.split('=')[1]) || BUDGET_DEFAULT;

/**
 * Сколько минут оставить выкладке и возврату базы на полку.
 *
 * Выкладка — это заливка изменившихся строк в D1 и обложек в R2; на живой базе
 * она укладывается в считаные минуты, но зависит от чужой стороны, и запас
 * нужен именно на её медленный день.
 */
const DEPLOY_RESERVE = vpsLocal ? 2 : 20;
const INDEXER_NODE_FLAGS = vpsLocal
	? ['--no-warnings', `--max-old-space-size=${Math.max(384, Number(process.env.VPS_INDEXER_HEAP_MB) || 512)}`]
	: ['--no-warnings'];

/**
 * «Только свежее»: сделать первый проход и на нём закончить, не трогая
 * остальную базу.
 *
 * Ради ежечасного обхода (.github/workflows/hourly.yml). Пак, выложенный
 * в обсуждение в полдень, до этого ждал сайта до полуночи — не потому, что
 * работы с ним много (её минуты), а потому, что делалась она заодно с полным
 * проходом по одиннадцати тысячам паков. Теперь новое подбирается каждый час
 * тем же самым забегом за свежим, а ночь по-прежнему занимается всей базой.
 */
const onlyFresh = process.argv.includes('--only-fresh');

/** Свои ключи; остальные — не наше дело, они для индексатора. */
const OWN_FLAGS = ['--no-deploy', '--no-fresh', '--only-fresh', '--vps-local'];
const indexerArgs = process.argv.slice(2)
	.filter(arg => !OWN_FLAGS.includes(arg) && !arg.startsWith('--fresh=') && !arg.startsWith('--minutes='));

/** Сколько минут осталось работе на этот миг: срок минус потраченное минус запас. */
const timeLeft = () => Math.max(1, Math.round(budget - DEPLOY_RESERVE - (Date.now() - startedAt.getTime()) / 60000));

/** Сколько суток считать свежими. */
const FRESH_DAYS_DEFAULT = 3;
const freshDays = Number(process.argv.find(arg => arg.startsWith('--fresh='))?.split('=')[1]) || FRESH_DAYS_DEFAULT;

/**
 * Делать ли забег за свежим.
 *
 * Не делается он в двух случаях. Первый назван вслух ключом --no-fresh. Второй —
 * когда ночи заданы свои шаги (`--steps=stats,recalc`): забег имеет смысл только
 * у обычного полного прохода, а «обнови одну статистику» просили ровно про то,
 * что просили, и делить это надвое незачем.
 */
const doFresh = onlyFresh || (!process.argv.includes('--no-fresh')
	&& !indexerArgs.some(arg => arg.startsWith('--steps=') || arg.startsWith('--packs=') || arg.startsWith('--authors=')));

/**
 * Что делается со свежими паками в первом проходе: всё, что умеем, — и это
 * теперь надо понимать буквально.
 *
 * Обход обсуждений здесь и есть источник свежего — без него первый проход
 * не нашёл бы ни одного нового пака. Полная статистика заменена на «только
 * у новых»: у пака, выложенного вчера, её нет вовсе, а гонять пять тысяч
 * запросов к чужому сервису ради двух десятков паков незачем — полный обход
 * статистики делает второй проход.
 *
 * Всё остальное — по списку и без пропусков: разбор, разметка, описание,
 * обложка, спецвопросы, отпечатки вопросов с чужими ссылками, длительность
 * медиа, слияние авторов, копии, плагиат, пересчёт. Раньше половины этого
 * здесь не было, и стоило это ровно того, ради чего первый проход и заведён:
 * пак, найденный ежечасным обходом в полдень, приезжал на сайт без приговора
 * о плагиате, без длительности медиа и без счёта чужих ссылок — то есть
 * наполовину, — и доделывала его только ночь. Сутки ожидания ради работы,
 * которой на один пак меньше минуты.
 *
 * Шаги, считающие по всей базе разом (authors, copies, plagiarism), стоят
 * здесь наравне с остальными и стоят дёшево: сети они не касаются вовсе,
 * а полный пересмотр библиотеки укладывается в секунды. Дважды за ночь они
 * при этом не делаются — во втором проходе они те же самые и просто
 * пересматривают всё заново вместе с добавившимся.
 */
const hasSteam = Boolean(config.steamRefreshToken);

const FRESH_STEPS = [
	'vk',
	...(hasSteam ? ['steam'] : []),
	'parse', 'statsnew', 'topics', 'summary', 'logos', 'specials', 'prints',
	'durations', 'formats', 'hyx', 'authors', 'copies', 'plagiarism', 'plagdetails', 'recalc',
].join(',');

/**
 * Чем ежечасный обход отличается от забега за свежим внутри ночи.
 *
 * Работа у них одна и та же, а вот тема читается по-разному. Ночь читает
 * обсуждение целиком: только тот, кто дошёл до конца, вправе судить, что
 * в старом сообщении подменили или убрали файл (см. applyPending в индексаторе).
 * Стоит это десяти минут запросов к ВК на тему в двадцать шесть тысяч сообщений —
 * для ночи с её четырьмя часами это ничто.
 *
 * Ежечасному обходу те же десять минут — это весь его смысл: он ходит ради нуля
 * или одного нового пака, а тратил на дорогу столько же, сколько ночь. Поэтому
 * он читает только хвост темы (`--tail`) — сообщения не старше своей отсечки, —
 * и укладывается в секунды. Пропавших файлов он при этом не замечает, и это
 * не потеря: их заметит ночь.
 *
 * Отсечка эта считается не от часов, а от сделанного: обход начинает оттуда,
 * где кончил предыдущий такой же, сколько бы между ними ни прошло
 * (см. src/indexer/tail.js). Раньше она была «сутки назад плюс сутки запаса»,
 * и это работало ровно до тех пор, пока обход приходил каждый час, — а
 * расписание GitHub часть запусков пропускает вовсе. Пропуск длиннее двух суток
 * означал дыру, в которой выложенный пак ежечасному обходу уже не попадался
 * никогда: его подбирала только ночь.
 */
const TAIL = '--tail';

/**
 * Что делает второй проход: то же, что и обычная ночь, но без обхода обсуждений —
 * его уже сделал первый, и читать те же тысячи сообщений второй раз незачем.
 *
 * Плагиат стоит здесь, а не в забеге за свежим, нарочно. Он не разбирает очередь,
 * а раскладывает в память всю библиотеку и выносит приговоры сразу всем
 * (см. checkPlagiarism в src/indexer/plagiarism.js), так что делать его дважды за ночь
 * незачем: второй проход и так пересмотрит вместе со всеми и то, что нашёл
 * первый. Место ему рядом с пересчётом уровней и ярлыков — оба считают по тому,
 * что уже лежит в базе, и оба не касаются сети.
 *
 * Отпечатки вопросов (`prints`) стоят прямо перед плагиатом, и порядок этот
 * обязателен: приговор выносится по ним, и пак без отпечатков для правила
 * попросту пуст (см. fetchPrints в src/indexer/backfill.js). Сети шаг касается — читает
 * по семь килобайт из каждого архива, — и потому ему нужны свежие ссылки ВК:
 * их обновляет обход обсуждений, а он прошёл в первом проходе этой же ночи.
 *
 * Слияние авторов (`authors`) и копии паков (`copies`) стоят там же и по той же
 * причине, что и плагиат: оба раскладывают базу целиком, оба не касаются сети
 * и оба судят о паке по всем остальным. Копии, кроме того, обязаны идти после
 * отпечатков — по ним они и находятся (см. markCopies).
 *
 * ————— и почему здесь теперь есть обложки —————
 *
 * Их тут не было, и это оказалось дырой в целую библиотеку. Шаг обложек стоял
 * только в забеге за свежим, то есть работал по пакам не старше трёх суток;
 * всё, что не получило обложку в свои первые три дня, не получало её больше
 * никогда — очередь до него просто не доходила ни в одном проходе.
 *
 * Пропустить свои три дня легко. Обложка качается из архива при разборе,
 * а уменьшенная копия делается тут же — но только если есть чем уменьшать
 * (в облаке ImageMagick ставится отдельным шагом и падать не имеет права,
 * см. nightly.yml) и если запуск дожил до конца. Не вышло — в базе стоит
 * logo_state='ok', а показать нечего: оригинал уехал вместе с одноразовым
 * раннером, копии не сделал никто (см. fetchLogo в src/indexer/parse.js).
 * Починка для этого написана давно и работает по складу, а не по базе, — вот
 * только звать её было некому. Так стояли сорок три пака, среди них 21573.
 *
 * Стоит шаг дёшево: в очередь идут не все, у кого обложка есть, а те, у кого
 * её нечем показать, — это два range-запроса на пак и десяток паков за ночь.
 *
 * Спецвопросы (`specials`) добавлены за компанию и по той же причине: очередь
 * у них конечная, а стояли они в одном лишь забеге за свежим.
 */
const REST_STEPS = 'parse,stats,topics,summary,logos,specials,prints,durations,formats,hyx,'
	+ 'authors,copies,plagiarism,commonq,plagdetails,recalc,subicons';

fs.mkdirSync(logsPath, { recursive: true });

const startedAt = new Date();
const stamp = startedAt.toISOString().slice(0, 19).replace(/[:T]/g, '-');
const logFile = path.join(logsPath, `${stamp}.log`);
const log = fs.createWriteStream(logFile, { flags: 'a' });

/** В файл — всегда, в окно — тоже: запуск руками должен что-то показывать. */
function say(line) {
	const text = `[${new Date().toLocaleTimeString('ru-RU')}] ${line}`;
	console.log(text);
	log.write(`${text}\n`);
}

/**
 * Запуск команды с записью всего, что она напечатала. Вывод индексатора идёт
 * в файл как есть, без отметок времени: там своя разметка ходов, и подпись
 * перед каждой строкой сделала бы её нечитаемой.
 */
const HIGHLIGHT_RE = /^\[(разбор|разметка|пересчёт)\].*(разобрано:|ярлык получили|выпуск после Gemini:|fetch failed|прокси\/релей|сеть\/прокси|недоступн)/i;

function run(command, args, { collectHighlights = false } = {}) {
	return new Promise(resolve => {
		say(`$ ${command} ${args.join(' ')}`);

		// Без оболочки нарочно. Node у большинства стоит в «C:\Program Files\nodejs»,
		// а оболочка Windows разбирает строку по пробелам сама и находит там
		// несуществующую программу «C:\Program». Запускать здесь нечего, кроме
		// самого Node, — оболочка не нужна вовсе, и без неё пробелы не мешают.
		//
		// Индексатор печатает отчёт о ходе работы отдельной разметкой — она нужна
		// странице обновления, а в файле только мусорит. Если ночь запущена
		// из /admin (где стоит FIREPACKS_GUI=1), снимаем переменную у дочернего
		// процесса, чтобы в .log не попадали строки ` progress {...}`.
		const childEnv = { ...process.env };
		delete childEnv.FIREPACKS_GUI;

		const child = spawn(command, args, {
			cwd: root,
			env: childEnv,
		});

		const errTail = [];
		const highlights = [];
		let errBuf = '';
		let outBuf = '';

		child.stdout.on('data', chunk => {
			log.write(chunk);
			if (!collectHighlights) return;
			outBuf += chunk.toString('utf8');
			const lines = outBuf.split(/\r?\n/);
			outBuf = lines.pop() ?? '';
			for (const line of lines) {
				const trimmed = line.trim();
				if (trimmed && HIGHLIGHT_RE.test(trimmed) && highlights.length < 10) {
					highlights.push(trimmed);
				}
			}
		});
		child.stderr.on('data', chunk => {
			log.write(chunk);
			errBuf += chunk.toString('utf8');
			const lines = errBuf.split(/\r?\n/);
			errBuf = lines.pop() ?? '';
			for (const line of lines) {
				const trimmed = line.trim();
				if (trimmed) {
					errTail.push(trimmed);
					if (errTail.length > 15) errTail.shift();
				}
			}
		});

		child.on('error', error => {
			say(`не вышло запустить: ${error.message}`);
			resolve(collectHighlights ? { code: 1, highlights } : 1);
		});

		child.on('close', code => {
			const exitCode = code ?? 1;
			if (collectHighlights && outBuf.trim() && HIGHLIGHT_RE.test(outBuf.trim()) && highlights.length < 10) {
				highlights.push(outBuf.trim());
			}
			if (errBuf.trim()) {
				errTail.push(errBuf.trim());
				if (errTail.length > 15) errTail.shift();
			}
			if (exitCode !== 0 && errTail.length > 0) {
				say(`Последние строки stderr:\n  ${errTail.join('\n  ')}`);
			}
			resolve(collectHighlights ? { code: exitCode, highlights } : exitCode);
		});
	});
}

/** Старые отчёты. Держать их все незачем: за год набежит триста файлов. */
function trimLogs() {
	const files = fs.readdirSync(logsPath).filter(name => name.endsWith('.log')).sort();

	for (const name of files.slice(0, Math.max(0, files.length - KEEP_LOGS))) {
		fs.rmSync(path.join(logsPath, name), { force: true });
	}
}

const minutes = () => ((Date.now() - startedAt.getTime()) / 60000).toFixed(1);

say(`${onlyFresh ? 'Ежечасный обход свежих паков' : 'Ночной обход базы'} начат. Отчёт: ${logFile}`);

// Сверка с полкой — то же самое, что делает запуск сайта (см. scripts/state.js).
// Дополнять вчерашнюю копию нельзя: работа ляжет поверх устаревшего, а потом
// уедет на полку и затрёт там свежее. В Actions базу привозит отдельный шаг
// самого workflow, и второй раз её тянуть незачем.
if (!process.env.GITHUB_ACTIONS && !vpsLocal) {
	await run(process.execPath, ['--no-warnings', 'scripts/state.js', 'sync']);
}

// Снимок состояния базы до старта — чтобы честно показывать в логе,
// сколько новых паков реально вышло на сайт и сколько застряло в ожидании Gemini.
function readDbSnapshot() {
	try {
		if (!fs.existsSync(config.dbPath)) {
			return { maxId: 0, okCount: 0, stagedCount: 0, markedCount: 0 };
		}
		const d = new DatabaseSync(config.dbPath, { readOnly: true });
		try {
			const row = d.prepare(`
				SELECT
					COALESCE(MAX(id), 0) AS maxId,
					SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS okCount,
					SUM(CASE WHEN status = 'staged' THEN 1 ELSE 0 END) AS stagedCount,
					SUM(CASE WHEN topics_at IS NOT NULL THEN 1 ELSE 0 END) AS markedCount
				FROM packages
			`).get();
			return {
				maxId: Number(row?.maxId ?? 0),
				okCount: Number(row?.okCount ?? 0),
				stagedCount: Number(row?.stagedCount ?? 0),
				markedCount: Number(row?.markedCount ?? 0),
			};
		} finally {
			d.close();
		}
	} catch {
		return { maxId: 0, okCount: 0, stagedCount: 0, markedCount: 0 };
	}
}
const beforeSnap = readDbSnapshot();
const prevMaxPackId = vpsLocal ? beforeSnap.maxId : 0;

/**
 * Сверить итог точечного перескана по реальной базе, а не по коду выхода.
 *
 * Индексатор при исчерпанной квоте Gemini или временном отказе модели выходит
 * с кодом 0 (это не авария), и слепая отметка `status = 'done'` по `code === 0`
 * молча теряла заявки (так пропали 3069 и 27231 28.11.2026). Здесь проверяем
 * каждый пак в data/sibase.db: обновилась ли модель и время разметки.
 * При кончившейся суточной квоте или ещё не доехавшем в базу паке заявка
 * остаётся в `pending`, чтобы её подобрал следующий обход.
 */
function inspectRescanResults(packIds, model, sinceMs) {
	const dbPath = config.dbPath;
	const out = { done: [], retryLater: [], unavailable: [], failed: [] };

	if (!fs.existsSync(dbPath)) {
		out.failed.push(...packIds);
		return out;
	}

	const db = new DatabaseSync(dbPath, { readOnly: true });

	try {
		const day = new Intl.DateTimeFormat('en-CA', {
			timeZone: 'America/Los_Angeles',
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
		}).format(new Date());

		let usageRow = null;
		let limitRow = null;

		try {
			usageRow = db.prepare('SELECT requests, quota_hits FROM gemini_usage WHERE day = ? AND model = ?')
				.get(day, model);
			limitRow = db.prepare('SELECT day_limit, unavailable, note FROM gemini_limits WHERE model = ?')
				.get(model);
		} catch {
			// Таблицы квот ещё не создавались
		}

		const unavailable = Number(limitRow?.unavailable ?? 0) === 1;
		const dayLimit = limitRow?.day_limit ?? null;
		const spentOut = (usageRow?.quota_hits ?? 0) > 0
			|| (dayLimit !== null && (usageRow?.requests ?? 0) >= dayLimit);

		const selectPack = db.prepare(
			'SELECT id, topics_model, summary_model, topics_at, summary_at FROM packages WHERE id = ?',
		);

		for (const id of packIds) {
			const row = selectPack.get(id);

			if (!row) {
				out.retryLater.push(id);
				continue;
			}

			const updated = row.topics_model === model
				&& row.summary_model === model
				&& Number(row.topics_at ?? 0) >= sinceMs
				&& Number(row.summary_at ?? 0) >= sinceMs;

			if (updated) {
				out.done.push(id);
			} else if (unavailable) {
				out.unavailable.push(id);
			} else if (spentOut) {
				out.retryLater.push(id);
			} else {
				out.failed.push(id);
			}
		}

		return { ...out, refusal: limitRow?.note ?? null };
	} finally {
		db.close();
	}
}

// Точечные заявки админа на перескан паков выбранной моделью Gemini
// (см. cf/src/library/rescan.js и scripts/deploy/rescan.js). Выполняются
// до обычных проходов, чтобы уложиться в квоту и уехать на сайт этим же запуском.
const pendingRescans = await pullPendingRescans();

if (pendingRescans.length > 0) {
	const byModel = new Map();

	for (const item of pendingRescans) {
		const list = byModel.get(item.model) ?? [];
		list.push(item.packId);
		byModel.set(item.model, list);
	}

	for (const [model, packIds] of byModel) {
		say(`Перескан по заявке админа: паки ${packIds.join(', ')} моделью ${model}.`);
		const batchStartedAt = Date.now();
		const code = await run(process.execPath, [
			...INDEXER_NODE_FLAGS, 'src/indexer.js',
			'--steps=topics,summary,recalc',
			`--packs=${packIds.join(',')}`,
			`--model=${model}`,
			'--force',
			`--minutes=${timeLeft()}`,
		]);

		if (code !== 0) {
			say(`Перескан паков ${packIds.join(', ')} моделью ${model} завершился с кодом ${code}.`);
			await markRescans(packIds, { status: 'error', error: `код ${code}` });
			continue;
		}

		const checked = inspectRescanResults(packIds, model, batchStartedAt);

		if (checked.done.length > 0) {
			say(`Перескан выполнен (${model}): паки ${checked.done.join(', ')}.`);
			await markRescans(checked.done, { status: 'done' });
		}

		if (checked.retryLater.length > 0) {
			say(`Перескан отложен (${model} — кончилась квота или пак ещё не в базе): паки ${checked.retryLater.join(', ')} оставлены в pending.`);
		}

		if (checked.unavailable.length > 0) {
			const msg = checked.refusal || 'модель недоступна для ключа';
			say(`Перескан не выполнен (${model}): ${msg} — паки ${checked.unavailable.join(', ')}.`);
			await markRescans(checked.unavailable, { status: 'error', error: msg });
		}

		if (checked.failed.length > 0) {
			say(`Перескан не обновил разметку (${model}): паки ${checked.failed.join(', ')} — оставлены с ошибкой.`);
			await markRescans(checked.failed, { status: 'error', error: 'разметка не обновилась' });
		}
	}
}

// Первый проход: свежевыложенное, всеми средствами. Короткий — паков там
// на несколько десятков, — и потому в лимиты Gemini не упирается (см. выше).
if (doFresh) {
	if (!hasSteam) {
		say('Ключа STEAM_REFRESH_TOKEN нет — обход Мастерской Steam пропущен.');
	}

	say(`Сначала свежее: паки, выложенные за последние ${freshDays} суток.`
		+ `${onlyFresh ? ' Обсуждения читаются с конца, до первого сообщения старше отсечки.' : ''}`);

	const steamCheckArg = hasSteam && !onlyFresh && !indexerArgs.includes('--steam-check')
		? ['--steam-check']
		: [];
	const hasExplicitModel = indexerArgs.some(arg => arg.startsWith('--model='));
	const hasExplicitFallback = indexerArgs.some(arg => arg === '--fallback' || arg.startsWith('--fallback='));

	const freshRun = await run(process.execPath, [...INDEXER_NODE_FLAGS, 'src/indexer.js',
		`--steps=${FRESH_STEPS}`, `--fresh=${freshDays}`, `--minutes=${timeLeft()}`,
		...(hasExplicitModel ? [] : [FRESH_MODEL]),
		...(hasExplicitFallback ? [] : [FRESH_FALLBACK]),
		...(onlyFresh ? [TAIL] : []), ...steamCheckArg, ...indexerArgs], { collectHighlights: true });
	const fresh = freshRun.code;

	// Сорвавшийся забег ночь не отменяет: он про несколько десятков паков,
	// а впереди вся остальная база. Молчать о нём нельзя — но и бросать
	// из-за него всё остальное было бы хуже
	if (fresh !== 0) {
		say(`Забег за свежим завершился с кодом ${fresh}. Продолжаю обычным проходом: `
			+ 'свежие паки в него всё равно попадут, просто не первыми.');
	} else {
		for (const line of freshRun.highlights) {
			say(`  ${line}`);
		}
		if (!onlyFresh) {
			say(`Свежее проверено за ${minutes()} мин. Дальше — вся остальная база.`);
		}
	}
}

/**
 * С какого конца второй проход разбирает очередь модели.
 *
 * Не с того же, с какого её разбирают все остальные запуски, и это правка
 * по живому случаю. Обычный порядок — «сначала свежие» (NEWEST_FIRST
 * в src/indexer/queue.js), и для одиночного запуска он верный: очередь до конца
 * не проходится никогда, и недоделанным должно остаться позавчерашнее.
 * Но у ночи впереди уже прошёл забег за свежим, а до неё — двадцать четыре
 * ежечасных обхода, и всё сегодняшнее ими уже сделано. Второму проходу тот же
 * порядок означает ровно одно: он каждую ночь начинает с головы очереди, а
 * упирается в суточный предел Gemini на её середине — и хвост не разбирает
 * никогда.
 *
 * Хвост этот не отвлечённый. 17 августа 2026 сменились правила разметки
 * (TOPICS_VERSION), и вся библиотека встала в очередь заново. К 22 августа
 * непеределанными остались 219 паков — самые давние, от июня 2021 года,
 * с разметкой по старым правилам, — и остались бы там и дальше: каждая ночь
 * бралась за голову очереди, а до них не доходила пять ночей подряд.
 *
 * «Сначала совсем неразобранные, потом ни разу не считанные, потом самые
 * давние» — тот же порядок с другого конца, и он чинит ровно это: сперва паки,
 * у которых карточка пуста совершенно, потом хвост от давнего к свежему.
 * Свежее при этом ничего не теряет — оно сделано до начала этого прохода.
 *
 * Сказанное при запуске сильнее: индексатор берёт первый попавшийся `--first=`,
 * и свой ключ ночь дописывает только тогда, когда его не назвали снаружи.
 */
const REST_ORDER = indexerArgs.some(arg => arg.startsWith('--first=')) ? [] : ['--first=virgin'];

// Второй проход: вся база. Без ключей индексатор делает обычный полный проход —
// ВК, разбор новых паков, статистика, тематики и краткие описания (см. STEPS
// в src/indexer/steps.js); после забега обход обсуждений из него убран.
// Времени ему отдаётся не весь срок, а остаток: забег за свежим уже что-то съел
if (!onlyFresh) {
	const restArgs = doFresh
		? [`--steps=${REST_STEPS}`, `--minutes=${timeLeft()}`, ...REST_ORDER, NIGHT_MODEL, ...indexerArgs]
		: [`--minutes=${timeLeft()}`, ...REST_ORDER, NIGHT_MODEL, ...indexerArgs];
	const indexed = await run(process.execPath, [...INDEXER_NODE_FLAGS, 'src/indexer.js', ...restArgs]);

	if (indexed !== 0) {
		say(`Индексатор завершился с кодом ${indexed}. Наверх ничего не выкладываем: `
			+ 'недособранная база хуже вчерашней, которая там уже лежит.');
		trimLogs();
		log.end();
		process.exit(indexed);
	}
}

const afterSnap = readDbSnapshot();
const publishedDelta = Math.max(0, afterSnap.okCount - beforeSnap.okCount);
const markedDelta = Math.max(0, afterSnap.markedCount - beforeSnap.markedCount);
const newRowsDelta = Math.max(0, afterSnap.maxId - beforeSnap.maxId);
const stagedNow = afterSnap.stagedCount;

if (onlyFresh) {
	if (publishedDelta > 0 || markedDelta > 0) {
		say(`Обход свежего завершён за ${minutes()} мин.: вышло на сайт +${publishedDelta}, размечено Gemini +${markedDelta}${stagedNow > 0 ? `, ещё ждут разметку: ${stagedNow}` : ''}.`);
	} else if (stagedNow > 0) {
		say(`Обход свежего завершён за ${minutes()} мин.: новых паков на сайте нет (в ожидании разметки Gemini: ${stagedNow} — см. строки выше).`);
	} else {
		say(`Обход свежего завершён за ${minutes()} мин.: новых паков нет.`);
	}
} else {
	say(`База собрана за ${minutes()} мин. (на сайт +${publishedDelta}, размечено Gemini +${markedDelta}${stagedNow > 0 ? `, ждут разметку: ${stagedNow}` : ''}).`);
}

if (!onlyFresh) {
	try {
		const snap = captureMonthlySnapshotSync(config.dbPath, { monthly: true });
		if (!snap.skipped) {
			say(`Снят ежемесячный снимок рейтинга авторов за ${snap.day} (${snap.total} авт.).`);
		}
	} catch (err) {
		say(`Не удалось снять снимок рейтинга авторов: ${err?.message || err}`);
	}
}

if (vpsLocal) {
	// Прямой режим на VPS: единая SQLite уже обновлена на месте — досчитываем
	// текстовую мемность, семантические эмбеддинги, обновляем pack_neighbors,
	// оптимизируем планировщик и сбрасываем кэш сайта.
	const memesTextScript = path.join(root, 'scripts', 'memes-text.js');
	const embeddingsScript = path.join(root, 'scripts', 'build-embeddings.js');
	const neighborsScript = path.join(root, 'scripts', 'build-neighbors.js');
	if (fs.existsSync(neighborsScript)) {
		if (onlyFresh) {
			const freshIds = [];
			try {
				const d = new DatabaseSync(config.dbPath, { readOnly: true });
				try {
					const rows = d.prepare("SELECT id FROM packages WHERE id > ? AND status = 'ok' AND primary_topic IS NOT NULL")
						.all(prevMaxPackId);
					for (const r of rows) freshIds.push(r.id);
				} finally {
					d.close();
				}
			} catch {
				// ignore
			}
			if (freshIds.length > 0) {
				if (fs.existsSync(memesTextScript)) {
					say(`Считаю текстовую мемность для ${freshIds.length} свежих паков…`);
					await run(process.execPath, [
						'--no-warnings', 'scripts/memes-text.js',
						`--packs=${freshIds.join(',')}`,
						'--key=main',
						'--minutes=2',
					]);
				}
				if (fs.existsSync(embeddingsScript)) {
					say(`Считаю эмбеддинги для ${freshIds.length} свежих паков…`);
					await run(process.execPath, [
						'--no-warnings', 'scripts/build-embeddings.js',
						`--db=${config.dbPath}`,
						`--packs=${freshIds.join(',')}`,
						'--minutes=3',
					]);
				}
				say(`Обновляю pack_neighbors для ${freshIds.length} свежих паков…`);
				await run(process.execPath, [
					'--no-warnings', 'scripts/build-neighbors.js',
					`--db=${config.dbPath}`,
					`--packs=${freshIds.join(',')}`,
					'--threads=1',
				]);
			}
		} else {
			try {
				const tr = await translatePendingTextEdits(config.dbPath);
				if (tr.pending > 0) {
					say(`Перевод ручных правок надписей: переведено ${tr.translated} из ${tr.pending}${tr.skipped ? ' (нет ключа Gemini)' : ''}.`);
				}
			} catch (err) {
				say(`Не удалось перевести ручные правки надписей: ${err?.message || err}`);
			}

			if (fs.existsSync(memesTextScript)) {
				say('Досчитываю текстовую мемность (до 15 мин, популярные первыми)…');
				await run(process.execPath, [
					'--no-warnings', 'scripts/memes-text.js',
					'--key=main',
					'--minutes=15',
				]);
			}
			if (fs.existsSync(embeddingsScript)) {
				say('Досчитываю семантические эмбеддинги (до 3000 паков за ночь)…');
				await run(process.execPath, [
					'--no-warnings', 'scripts/build-embeddings.js',
					`--db=${config.dbPath}`,
					'--limit=3000',
					'--minutes=15',
				]);
			}
			say('Пересчитываю таблицу pack_neighbors целиком…');
			await run(process.execPath, [
				'--no-warnings', 'scripts/build-neighbors.js',
				`--db=${config.dbPath}`,
				'--threads=1',
			]);
		}
	}

	const hasSiteChanges = !onlyFresh || publishedDelta > 0 || markedDelta > 0 || newRowsDelta > 0;

	if (hasSiteChanges) {
		try {
			const d = new DatabaseSync(config.dbPath);
			d.exec('PRAGMA optimize');
			d.close();
		} catch {
			// не критично
		}

		await purgeVpsCache().catch(() => {});
		say(`Кэш VPS и живые индексы обновлены. Всё вместе заняло ${minutes()} мин.`);
	} else {
		say(`Изменений для сайта нет — кэш VPS не сбрасывался. Всё вместе заняло ${minutes()} мин.`);
	}
	trimLogs();
	log.end();
	process.exit(0);
}

if (!deploy) {
	say('Выкладка отключена ключом --no-deploy. Готово.');
	trimLogs();
	log.end();
	process.exit(0);
}

const deployed = await run(process.execPath, ['--no-warnings', 'scripts/deploy-vps.js', '--code-only']);

if (deployed !== 0) {
	say(`Выкладка сорвалась с кодом ${deployed}. Дома база при этом собрана и цела: `
		+ 'её можно увезти наверх вручную командой npm run deploy.');
	trimLogs();
	log.end();
	process.exit(deployed);
}

say(`Готово. Всё вместе заняло ${minutes()} мин.`);
trimLogs();
log.end();
