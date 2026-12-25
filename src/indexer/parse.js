// Разбор пака: что достаётся из архива и как оттуда же приезжает логотип.
//
// Читается не весь файл, а его оглавление и content.xml — полторы сотни
// килобайт на пак вместо сотен мегабайт. Одним заходом отсюда выходит всё,
// что известно о паке по его содержимому: название, авторы, темы, спецвопросы,
// состав вопросов и отпечатки. Порознь их считать нельзя — второй заход стоил бы
// второго похода в хранилище ВК, а сам разбор занимает миллисекунды.
//
// Рядом стоит шаг логотипов: он про тот же архив, только для паков, разобранных
// до того, как обложки научились доставать.

import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { db, authorsOrVk, buildMatchKey, jsonOrDefault, packKey, saveAuthors } from '../db.js';
import { DeadLinkError } from '../zip.js';
import { SteamGoneError } from '../steam/session.js';
import { isObsceneName } from '../obscene.js';
import { hyxDetail, hyxFiles } from '../hyx.js';
import { parseContentXml } from '../siq.js';
import { analyzeParsedQuestions, unplayableContentKey } from '../unplayable.js';
import { mediaKind, plainName } from '../duration.js';
import { measurePackDurationDetail } from '../pack-duration.js';
import { ensurePreview, ensureThumb, hasPreview, isAvif } from '../thumbs.js';
import { thumbName } from '../logo.js';
import { force, jobs, refit, reparse, retryFailed } from './options.js';
import { buryDeadLink, drain, isSteamPack, isVkBuryStopped, retryNetwork, withPackArchive } from './pipeline.js';
import { say } from './progress.js';
import { NEWEST_FIRST, queueNote, targetSql } from './queue.js';
import {
	clearRecheck, markPackSteamState, resetSteamTopics, storeDurations, storePackDuration,
	storePrints, storeUnplayable, updateFailed, updateFileName, updateJunk, updateLogo,
	updatePackSteamManifest, updateParsed,
} from './store.js';

function themeNamesOf(rounds) {
	const names = new Set();

	for (const round of rounds ?? []) {
		for (const theme of round?.themes ?? []) {
			const raw = typeof theme === 'string' ? theme : theme?.name;
			const key = String(raw ?? '').trim().toLowerCase().replace(/ё/g, 'е');

			if (key) {
				names.add(key);
			}
		}
	}

	return names;
}

/** Доля изменившихся тем при переразборе обновлённого Steam-пака (раздел 5.4). */
function themesChangedShare(oldRoundsJson, newRounds) {
	const oldSet = themeNamesOf(jsonOrDefault(oldRoundsJson, []));
	const newSet = themeNamesOf(newRounds);
	const total = Math.max(oldSet.size, newSet.size);

	if (total === 0) {
		return 0;
	}

	let common = 0;

	for (const name of oldSet) {
		if (newSet.has(name)) {
			common++;
		}
	}

	return (total - common) / total;
}

const LOGO_EXTENSIONS = new Set(['.jpg', '.jpeg', '.jpe', '.jfif', '.png', '.gif', '.webp', '.bmp', '.avif']);

/**
 * Есть ли у обложки уменьшенная копия — та самая, что показывается на карточке.
 * Наверх едет только она, поэтому по ней же считается и «с логотипом» в итогах
 * обхода (см. printSummary в src/indexer.js).
 */
export const hasThumb = logoFile => Boolean(logoFile)
	&& fs.existsSync(path.join(config.thumbsPath, thumbName(logoFile)));

/** Лежит ли у нас оригинал обложки: из него копию можно сделать когда угодно. */
const hasOriginal = logoFile => Boolean(logoFile) && fs.existsSync(path.join(config.logosPath, logoFile));

/**
 * Годится ли то, что лежит на складах картинок.
 *
 * Складов два, и спрашивается про оба: обложка карточки 144×144 (data/thumbs)
 * и крупная копия 512×512 для чужого окна (data/previews). Обе делаются
 * из одного оригинала и в одну минуту (см. fetchLogo ниже), поэтому и ответ
 * про них один.
 *
 * Про обложку вопрос не «есть файл», а «есть картинка того формата, под именем
 * которого она лежит». Разница появилась вместе с машиной Actions: тамошний
 * ImageMagick AVIF читает, но не пишет, и на просьбу сделать .avif молча кладёт
 * исходный png или jpg под этим именем (см. isAvif в src/thumbs.js). Такая
 * копия на сайте показывается — но весит вдвое с лишним больше обещанного,
 * а Content-Type под ней врёт.
 *
 * Обычно негодной она признаётся только при живом оригинале: переделать его —
 * секунда и ни одного похода в ВК. Нет оригинала — считаем годной и не трогаем:
 * тащить из ВК полторы тысячи паков ради веса страницы ночь не должна.
 *
 * `--refit` эту оговорку снимает и добавляет второй вопрос — про крупную копию.
 * Оба они про уже накопленное: копии не того формата и паки, разобранные до
 * того, как крупная копия стала считаться при разборе. Почему это ключ, а не
 * всегдашнее правило, написано в шапке ключа (см. refit в src/indexer/options.js).
 */
const picturesFit = (logoFile) => {
	if (!hasThumb(logoFile)) {
		return false;
	}

	// Крупной копии нет, а оригинал давно унёс с собой одноразовый раннер —
	// значит, картинки в чужом окне у пака не будет, пока за оригиналом
	// не сходят заново. Спрашиваем только при --refit: у ночи своя работа
	if (refit && !hasPreview(logoFile)) {
		return false;
	}

	if (isAvif(path.join(config.thumbsPath, thumbName(logoFile)))) {
		return true;
	}

	return refit ? false : !hasOriginal(logoFile);
};

/**
 * Скачивает логотип пака из того же архива. Оглавление уже прочитано,
 * так что это ещё два range-запроса.
 *
 * Тут же делается и уменьшенная копия — та, что показывается на карточке.
 * Раньше её делала выкладка (см. scripts/build-web.js), и на домашней машине
 * это было безразлично: оригинал лежит в data/logos и никуда не девается,
 * копию можно посчитать хоть завтра.
 *
 * В облаке — не безразлично, и стоило это четырёх паков без обложек.
 * Оригиналы на полку не ездят (семьдесят мегабайт, см. scripts/state.js) —
 * ездят только готовые копии. Значит, оригинал живёт ровно столько, сколько
 * живёт одноразовый раннер: скачали при разборе, а посчитать копию должны были
 * в самом конце запуска. Не дошло до конца — обход убили по времени, выкладку
 * отключили ключом, шаг упал — и раннер уносит оригинал с собой. В базу же при
 * этом уже записано logo_state='ok', и шаг логотипов такой пак больше не берёт:
 * логотип у него есть, просто показать его нечем. Навсегда.
 *
 * Копия поэтому считается здесь, сразу и в том же запуске. Не вышло уменьшить
 * (уменьшать нечем или картинка не по зубам) — это не ошибка: logo_state
 * остаётся 'ok', оригинал на месте, и копию посчитает выкладка. А вот
 * в облаке, где оригиналу не жить, такой пак попадёт в починку (см. fetchLogos).
 *
 * `shown` — сделалась ли копия. Про неё спрашивают дважды: полоса разбора
 * говорит об этом вслух, а шаг логотипов по ней и чинит. Прежде этого ответа
 * не было вовсе: «с логотипом» писалось по факту скачанного оригинала, и пак
 * 21584 уехал на сайт с этой надписью и без обложки.
 *
 * @returns {Promise<{file: string|null, state: string, shown: boolean}>}
 */
async function fetchLogo(archive, logoName, packageId) {
	if (!logoName) {
		return { file: null, state: 'none', shown: false };
	}

	const entry = archive.find(`Images/${logoName}`) ?? archive.find(logoName);

	if (!entry) {
		return { file: null, state: 'none', shown: false };
	}

	if (entry.compressedSize > config.maxLogoSize) {
		return { file: null, state: 'error', shown: false };
	}

	const extension = path.extname(logoName).toLowerCase();

	if (!LOGO_EXTENSIONS.has(extension)) {
		return { file: null, state: 'error', shown: false };
	}

	const content = await archive.read(entry);
	const fileName = `${packageId}${extension}`;

	fs.mkdirSync(config.logosPath, { recursive: true });
	fs.writeFileSync(path.join(config.logosPath, fileName), content);

	const thumb = await ensureThumb(fileName).catch(() => null);

	// И крупная копия — та, что уезжает в чужое окно карточкой ссылки. Здесь же
	// и сразу, по той же причине, по которой здесь считается обложка карточки:
	// оригинал под рукой только в эту минуту (см. ensurePreview в src/thumbs.js).
	// Прежде её делала одна лишь сборка сайта, и у пака, найденного обходом,
	// картинки в Discord не появлялось до ближайшей выкладки руками — то есть
	// у свежих паков её не было вовсе.
	//
	// Не получилось — это не ошибка и не повод ронять логотип: на карточке пак
	// покажется, а в чужом окне будет заголовок без картинки. Обложка карточки
	// важнее, и отвечает эта функция по-прежнему про неё.
	//
	// remake: пересчитать, даже если копия уже лежит. Оригинал мы только что
	// скачали, а лежащая копия вполне может быть растянутой из обложки карточки
	// 144×144 — так сборка делает, когда оригинала под рукой нет, и так вышло
	// у 1752 копий из 3111. Отличить её от честной по файлу нельзя, а пересчёт
	// из живого оригинала стоит одного запуска ImageMagick. Ровно на этом
	// и чинится мыло в чужом окне у старых паков.
	await ensurePreview(fileName, true).catch(() => null);

	return { file: fileName, state: 'ok', shown: Boolean(thumb) };
}

export async function parsePackages() {
	const statuses = ['new'];

	if (retryFailed) {
		statuses.push('error');
	}

	if (reparse) {
		statuses.push('ok');
	}

	const placeholders = statuses.map(() => '?').join(',');
	// Единственный шаг, который ходит с keepUnparsed: неразобранный пак не должен
	// стареть мимо очереди (см. targetSql в src/indexer/queue.js)
	const target = targetSql('p', { keepUnparsed: true });

	// Пометка recheck — это перезалитые файлы: пак давно разобран и стоит «ok»,
	// но в сообщении обсуждения лежит уже другой архив (см. syncComment в src/indexer/vk-scan.js).
	// Разбор идёт с самых свежих (см. NEWEST_FIRST в src/indexer/queue.js): очередь длинная, ночь конечная,
	// и недоделанным должно остаться позавчерашнее, а не сегодняшнее
	const pending = db.prepare(`
		SELECT p.id, p.copy_of, p.url, p.file_name, p.source_key, p.status, p.vk_author,
			p.file_ts, p.recheck, p.rounds, p.topics_at
		FROM packages p
		WHERE (p.status IN (${placeholders}) OR p.recheck = 1)${target.where}
		ORDER BY ${NEWEST_FIRST}
	`);

	const params = [...statuses, ...target.params];

	say('parse', `в очереди ${pending.all(...params).length}${queueNote(false, true)}${jobs > 1 ? `, по ${jobs} разом` : ''}`);

	let ok = 0;
	let failed = 0;
	let dead = 0;
	let junk = 0;
	let logos = 0;
	let unshown = 0;

	await drain({
		step: 'parse',
		jobs,
		take: () => pending.all(...params),
		work: async (row, bar) => {
			const label = bar.label();
			const display = row.file_name || row.url || row.source_key;

			try {
				const result = await retryNetwork(() => withPackArchive(row, async archive => {
					const entry = archive.find('content.xml');

					if (!entry) {
						throw new Error('в архиве нет content.xml');
					}

					// Вес вложенных файлов идёт в разбор из оглавления архива:
					// по нему отпечаток вопроса отличает «тот же файл» от «то же
					// имя» (см. sameWeight в src/plagiarism.js). Оглавление уже
					// прочитано, так что стоит это ничего
					const xmlBuf = await archive.read(entry);
					const parsed = parseContentXml(xmlBuf, archive.mediaSizes());

					if (!parsed.name) {
						throw new Error('в паке не указано имя');
					}

					// Для Мастерской Steam отсеиваем пустышки и тесты (< 15 вопросов,
					// решение 10.3 steam-workshop.md) ещё до скачивания обложки
					const tooSmall = isSteamPack(row) && parsed.questionCount < config.steamMinQuestions;

					const logo = tooSmall
						? { file: null, state: 'none', shown: false }
						: await fetchLogo(archive, parsed.logo, row.id)
							.catch(() => ({ file: null, state: 'error', shown: false }));

					// Следы SI-HYX — по именам файлов в оглавлении, оно уже на руках
					// (см. src/hyx.js)
					const hyx = tooSmall
						? null
						: hyxFiles(archive.entries.map(item => item.name), parsed.authors);

					// Если в паке нет аудио/видео, длительность считается прямо здесь по уже
					// прочитанному content.xml — открывать архив повторно на шаге --durations
					// больше не придётся (см. pack-duration-analysis.md, шаг 1.3)
					const hasMedia = archive.entries.some(item => mediaKind(plainName(item.name)));
					const zeroMediaDuration = !tooSmall && !hasMedia
						? measurePackDurationDetail(xmlBuf, null)
						: null;

					// Проверка на неиграбельность (одни и те же вопросы / пустые шаблоны)
					// с точным CRC32-учётом приложенных медиафайлов из оглавления ZIP
					const unplayable = tooSmall
						? null
						: analyzeParsedQuestions(parsed, archive.entries);

					return {
						parsed, logo, hyx, zeroMediaDuration, unplayable,
						totalSize: archive.totalSize, steamMeta: archive.steamMeta ?? null, tooSmall,
					};
				}));

				const { parsed, logo, hyx, zeroMediaDuration, unplayable, totalSize, steamMeta, tooSmall } = result;

				if (steamMeta) {
					updatePackSteamManifest.run(steamMeta.sha1 ?? null, steamMeta.fileSize ?? totalSize, row.id);

					if (steamMeta.fileName) {
						const base = steamMeta.fileName.split(/[\\/]/).pop();

						if (base && base !== row.file_name) {
							updateFileName.run(base, row.id);
						}
					}
				}

				if (tooSmall) {
					const reason = `меньше ${config.steamMinQuestions} вопросов (${parsed.questionCount})`;
					updateJunk.run(parsed.name, totalSize, parsed.questionCount, reason, Date.now(), row.id);
					junk++;
					say('parse', `${label} ${display} -> отсеян (junk): «${parsed.name}», ${reason}`);
					return;
				}

				// Не подписался в файле — подписывается страницей ВК, с которой
				// пак выложен (см. authorsOrVk выше)
				const authors = authorsOrVk(parsed.authors, row.vk_author);

				updateParsed.run(
					parsed.name,
					JSON.stringify(authors),
					authors.join(', '),
					buildMatchKey(parsed.name, authors),
					parsed.authorDifficulty,
					parsed.language,
					parsed.date,
					parsed.id,
					totalSize,
					parsed.questionCount,
					parsed.roundCount,
					parsed.themeCount,
					parsed.specialCount,
					JSON.stringify(parsed.specialStat),
					JSON.stringify(parsed.contentStat),
					JSON.stringify(parsed.rounds),
					// Где лежит показываемое: в паке или по чужим ссылкам
					// (см. countMediaRefs в src/siq.js)
					parsed.mediaRefs?.own ?? null,
					parsed.mediaRefs?.offsite ?? null,
					logo.file,
					logo.state,
					// Мат и непристойность в названии: страница такого пака
					// просит поисковик её не индексировать, но с сайта пак
					// никуда не девается (см. src/obscene.js)
					isObsceneName(parsed.name) ? 1 : 0,
					hyx.files,
					hyxDetail(hyx),
					Date.now(),
					row.id,
				);

				// При обновлении Steam-пака «на месте» сбрасываем разметку Gemini,
				// только если состав тем изменился ощутимо (> 15%), чтобы правка
				// опечатки или медиафайла не сжигала квоту модели (раздел 5.4)
				if (row.recheck === 1 && isSteamPack(row) && row.topics_at !== null
					&& themesChangedShare(row.rounds, parsed.rounds) > 0.15) {
					resetSteamTopics.run(row.id);
				}

				saveAuthors(row.id, authors);

				// Отпечатки вопросов — здесь же, из того же разбора. Отдельный шаг
				// prints нужен только тем пакам, что разобраны до его появления:
				// второй раз качать content.xml ради того, что уже прочитано,
				// незачем (см. fetchPrints в src/indexer/backfill.js)
				storePrints(row.id, parsed.questions);

				// Записываем или снимаем пометку неиграбельности сразу по свежему разбору
				storeUnplayable(
					packKey(row),
					unplayable,
					unplayableContentKey({
						source_key: row.source_key,
						size: totalSize,
						question_count: parsed.questionCount,
						file_ts: row.file_ts,
					}),
				);

				// У пака без аудио/видео длительность уже посчитана выше — записываем
				// сразу, чтобы --durations не открывал этот архив повторно
				if (zeroMediaDuration) {
					storeDurations(row.id, { total: 0, files: 0, average: null, longest: null });
					storePackDuration(row.id, zeroMediaDuration.duration, zeroMediaDuration.breakdown);
				}

				ok++;

				if (logo.state === 'ok') {
					logos++;

					if (!logo.shown) {
						unshown++;
					}
				}

				// «С логотипом» — это про то, что увидит посетитель, а не про то,
				// что скачано: оригинал на сайт не едет, едет уменьшенная копия.
				// Не сделалась — говорим прямо, и шаг логотипов её тут же и доделает
				const about = logo.state !== 'ok'
					? ''
					: `, с логотипом${logo.shown ? '' : ' (копию сделать не вышло — доделает шаг «логотипы»)'}`;

				say('parse', `${label} ${display} -> «${parsed.name}», вопросов ${parsed.questionCount}, `
					+ `${Math.round(totalSize / 1024 / 1024)} МБ${about}`);
			} catch (error) {
				const isSteamGone = error instanceof SteamGoneError;
				const isVkDead = error instanceof DeadLinkError;

				// Пак уже был разобран: хороним только через общий предохранитель
				// с откатом пачки, а временные сбои и отказ ВК оставляют прежний разбор
				if (row.status === 'ok') {
					if (buryDeadLink(row, error)) {
						dead++;
						say('parse', `${label} ${display} -> не вышло: ${error.message}`);
					} else {
						failed++;
						clearRecheck.run(row.id);
						say('parse', `${label} ${display} -> не вышло: ${error.message}; оставляю прежний разбор`);
					}
				} else if (isVkDead && isVkBuryStopped()) {
					failed++;
					updateFailed.run('error', error.message, Date.now(), row.id);
					say('parse', `${label} ${display} -> не вышло (ВК в отказе): ${error.message}`);
				} else {
					const status = (isVkDead || isSteamGone) ? 'dead' : 'error';

					if (status === 'dead') {
						dead++;
					} else {
						failed++;
					}

					updateFailed.run(status, error.message, Date.now(), row.id);

					if (isSteamGone && isSteamPack(row)) {
						markPackSteamState.run('dead', Date.now(), row.id);
					}

					say('parse', `${label} ${display} -> не вышло: ${error.message}`);
				}
			}
		},
	});

	say('parse', `разобрано: ${ok} (логотипов ${logos}`
		+ `${unshown ? `, из них без уменьшенной копии ${unshown}` : ''}`
		+ `)${junk ? `, отсеяно <${config.steamMinQuestions} вопр.: ${junk}` : ''}`
		+ `, мёртвых ссылок: ${dead}, прочих ошибок: ${failed}.`);
}

/**
 * Догружает логотипы для паков, разобранных до появления этой возможности,
 * и чинит те, у которых логотип по базе есть, а показать его нечем.
 *
 * Второе — про паки вроде 15915–15917 и 16554. В базе у них logo_state='ok',
 * а на деле нет ни уменьшенной копии, ни оригинала: копию должна была посчитать
 * выкладка, но до неё тот запуск не дожил, а оригинал уехал вместе с раннером
 * (см. fetchLogo). Пометки в базе такому случаю нет и быть не может — она
 * не врала в тот миг, когда её ставили, — поэтому чинится он по тому, чего нет
 * на складе, а не по тому, что стоит в базе.
 *
 * ————— починка без сети —————
 *
 * Случай третий и самый частый в облаке: оригинал скачан этим же обходом
 * полминуты назад, лежит рядом, а копии из него не вышло. Прежде такой пак сюда
 * не попадал вовсе — очередь отсеивала всех, у кого есть хоть что-нибудь, хоть
 * копия, хоть оригинал, — и на этом починка кончалась, не начавшись. Между тем
 * чинить его дешевле всех: оригинал под рукой, в ВК идти незачем, вся работа —
 * позвать уменьшение ещё раз (а звать теперь есть кого: см. resizeInto
 * в src/thumbs.js). Так чинится пак 21584, у которого обложка внутри пака
 * сама по себе avif.
 *
 * Отсюда и порядок в работе: сперва склад, и только потом сеть.
 */
export async function fetchLogos() {
	const target = targetSql();

	// Точечное обновление логотип перекачивает всегда: «докачать недостающие» —
	// это про ночной обход, а названный поимённо пак просят обновить целиком.
	//
	// Паки с logo_state='ok' идут в очередь наравне с прочими: есть у них
	// показывать нечего или нет, по одной базе не видно — это решает уже склад
	// (см. broken ниже)
	const missing = force ? '' : ` AND (p.logo_state IS NULL OR p.logo_state = 'error' OR p.logo_state = 'ok')`;

	const pending = db.prepare(`
		SELECT p.id, p.url, p.file_name, p.source_key, p.name, p.logo_state, p.logo_file FROM packages p
		WHERE p.status IN ('ok', 'staged')${missing}${target.where}
		ORDER BY p.id
	`);

	const params = target.params;

	/**
	 * Что из отобранного и вправду надо чинить. Пак, у которого обложка уже есть
	 * и показывается, отсеивается здесь: по одной базе этого не видно — ответ
	 * лежит на складе обложек, а не в ней.
	 *
	 * Спрашивается про копию, а не про «копию или оригинал», и в этом вся правка.
	 * Оригинал показывает только домашний сайт, и только пока лежит рядом; наверх
	 * едет копия, и её отсутствие — это квадрат с буквой на карточке, чем бы
	 * ни был занят склад оригиналов.
	 *
	 * `--force` отсев отменяет целиком, как и всё прочее: «обнови этот пак»
	 * означает перекачать, а не рассудить, надо ли.
	 */
	const wanted = () => (force
		? pending.all(...params)
		: pending.all(...params).filter(row => row.logo_state !== 'ok' || !picturesFit(row.logo_file)));

	const queue = wanted();
	const broken = queue.filter(row => row.logo_state === 'ok').length;
	const athand = queue.filter(row => row.logo_state === 'ok' && hasOriginal(row.logo_file)).length;
	// Копия есть, но не того формата: такие набираются только с ключом --refit,
	// и говорить про них надо отдельно — «потерянная обложка» про них неправда,
	// на карточке они как раз показываются (см. picturesFit выше)
	const unfit = refit
		? queue.filter(row => row.logo_state === 'ok' && hasThumb(row.logo_file)).length
		: 0;

	say('logos', `без логотипа ${queue.length - broken}`
		+ `${broken - unfit > 0 ? `, с потерянной обложкой ${broken - unfit}` : ''}`
		+ `${unfit ? `, с копией не того формата ${unfit}` : ''}`
		+ `${athand ? ` (из них ${athand} чинятся без сети: оригинал на месте)` : ''}`
		+ `${queueNote(false)}${jobs > 1 ? `, по ${jobs} разом` : ''}`);

	let ok = 0;
	let none = 0;
	let mended = 0;
	let failed = 0;
	let dead = 0;

	await drain({
		step: 'logos',
		jobs,
		take: wanted,
		work: async (row, bar) => {
			// Оригинал на месте — значит, потерялась какая-то из копий, и делаются
			// они здесь же, без единого обращения к ВК. Не вышло и так — идём
			// в сеть: может, дело в самом файле, и перекачанный окажется целее
			if (!force && row.logo_state === 'ok' && hasOriginal(row.logo_file)) {
				const thumb = await ensureThumb(row.logo_file).catch(() => null);

				// Крупная копия — тем же заходом: обе они из одного оригинала,
				// и разводить их по разным местам значило бы дважды спрашивать
				// про один и тот же файл (см. ensurePreview в src/thumbs.js)
				await ensurePreview(row.logo_file).catch(() => null);

				if (thumb && picturesFit(row.logo_file)) {
					mended++;
					return;
				}
			}

			try {
				const logo = await retryNetwork(() => withPackArchive(row, async archive => {
					const entry = archive.find('content.xml');

					if (!entry) {
						throw new Error('в архиве нет content.xml');
					}

					const parsed = parseContentXml(await archive.read(entry));
					return fetchLogo(archive, parsed.logo, row.id);
				}));

				updateLogo.run(logo.file, logo.state, row.id);

				if (logo.state !== 'ok') {
					none++;
				} else if (logo.shown) {
					ok++;
				} else {
					// Скачали заново, а показать по-прежнему нечем. Молчать об этом
					// нельзя: пак уедет на сайт со строкой «обложка есть» и без файла
					// за ней — ровно то, ради чего вся эта починка и написана
					failed++;
					say('logos', `${row.name ?? row.file_name}: логотип есть, а уменьшить его нечем.`);
				}
			} catch (error) {
				if (buryDeadLink(row, error)) {
					dead++;
				} else {
					failed++;
					updateLogo.run(null, 'error', row.id);
				}

				say('logos', `${row.name ?? row.file_name}: ${error.message}`);
			}

			if (bar.milestone(25)) {
				say('logos', bar.line);
			}
		},
	});

	say('logos', `скачано ${ok}${mended ? `, починено на месте ${mended}` : ''}, в паке нет ${none}`
		+ `${dead ? `, похоронено по мёртвой ссылке ${dead}` : ''}, ошибок ${failed}.`);
}
