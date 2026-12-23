// Доставка файлов пака для модерации (VK и Steam-only через withPackArchive).
//
// Алгоритм (nsfw-moderation.md, разделы 6 шаги 2–3, 12.3, 17.1):
//   1. Открыть оглавление архива через withPackArchive (поддерживает и VK, и Steam).
//   2. Прочитать content.xml, построить карту медиа и сопоставить записи оглавления
//      с crc_key = "<crc32>:<size>" и общим отпечатком пака content_key.
//   3. Если неизвестных (незакэшированных) файлов < 10 или это Steam-пак (там уже
//      чанковый SteamPipeReader) — читаем файлы через archive.read(entry).
//      Если ВК-пак и неизвестных файлов >= 10 — качаем .siq целиком во временный
//      файл (8+ МБ/с вместо 100 range-запросов) и открываем локальный ZIP через
//      тот же openZip поверх файлового дескриптора.
//
// Только Node (в cf/src/** не импортируется).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from '../config.js';
import { openZip } from '../zip.js';
import { isSteamPack, retryNetwork, withPackArchive } from '../indexer/pipeline.js';
import { FOLDERS, mediaMap, packQuestions } from './media-map.js';
import { MOD_CONFIG } from './config.js';

/** Ключ файла из оглавления ZIP до скачивания: '<uint32 crc>:<size>'. */
export function crcKeyOf(entry) {
	return `${(entry.crc ?? 0) >>> 0}:${entry.size ?? 0}`;
}

/** Открыть уже скачанный локальный .siq через openZip без лишних копий в память. */
export async function openLocalZip(filePath) {
	const stat = fs.statSync(filePath);
	const totalSize = stat.size;
	const fd = fs.openSync(filePath, 'r');

	const readSlice = (from, to) => {
		const length = Math.max(0, to - from + 1);
		const buf = Buffer.allocUnsafe(length);
		let offset = 0;

		while (offset < length) {
			const n = fs.readSync(fd, buf, offset, length - offset, from + offset);

			if (n <= 0) {
				break;
			}

			offset += n;
		}

		return offset === length ? buf : buf.subarray(0, offset);
	};

	const archive = await openZip({
		readTail: async length => {
			const take = Math.min(length, totalSize);
			const tailStart = totalSize - take;
			return {
				buffer: readSlice(tailStart, totalSize - 1),
				totalSize,
				tailStart,
			};
		},
		readRange: async (from, to) => readSlice(from, to),
	});

	return {
		...archive,
		close() {
			try {
				fs.closeSync(fd);
			} catch {
				// игнорируем повторное закрытие
			}
		},
	};
}

/** Скачать ВК-архив целиком во временный файл (потоково, без держания 500 МБ в RAM). */
async function downloadArchiveToFile(url, destPath, expectedSize = 0, timeoutMs = 180_000) {
	// vk.com/doc… без заголовка Range часто отдаёт 418; с Range: bytes=0-…
	// честно перенаправляет на psv4.userapi.com и отдаёт весь файл потоком (206/200).
	const range = expectedSize > 0 ? `bytes=0-${expectedSize - 1}` : 'bytes=0-';
	const response = await fetch(url, {
		headers: {
			'User-Agent': config.userAgent,
			Range: range,
		},
		signal: AbortSignal.timeout(timeoutMs),
	});

	if (response.status !== 200 && response.status !== 206) {
		throw new Error(`HTTP ${response.status} при скачивании архива`);
	}

	const ct = (response.headers.get('content-type') ?? '').toLowerCase();

	if (ct.startsWith('text/html')) {
		throw new Error('ВК вернул HTML вместо архива');
	}

	if (!response.body) {
		const buf = Buffer.from(await response.arrayBuffer());
		fs.writeFileSync(destPath, buf);
		return buf.length;
	}

	await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(destPath));
	return fs.statSync(destPath).size;
}

/** Найти запись файла в оглавлении архива (сначала в его папке, затем по имени). */
function resolveArchiveEntry(archive, kind, fileName) {
	const folder = FOLDERS[kind];
	const direct = folder ? archive.find(`${folder}/${fileName}`) : null;

	if (direct) {
		return direct;
	}

	return archive.find(fileName);
}

/** Посчитать стабильный content_key пака по набору crc_key всех ссылочных файлов. */
function computeContentKey(resolvedFiles, logoEntry, contentEntry) {
	const parts = [];

	if (contentEntry) {
		parts.push(`xml:${crcKeyOf(contentEntry)}`);
	}

	if (logoEntry) {
		parts.push(`logo:${crcKeyOf(logoEntry)}`);
	}

	const unique = new Set();

	for (const item of resolvedFiles) {
		unique.add(`${item.kind}:${item.file.toLowerCase()}:${item.crcKey}`);
	}

	for (const line of [...unique].sort()) {
		parts.push(line);
	}

	return crypto.createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 32);
}

/**
 * Открыть пак для модерации: прочитать оглавление и content.xml, построить план
 * файлов с crc_key и предоставить `ensureBulkReader(uncachedCount)` для скачивания
 * архива целиком при необходимости.
 *
 * @param {object} row строка из packages (id, source_key, name, url, size, ...)
 * @param {string} tempDir временная папка этого пака
 * @param {(ctx: object) => Promise<T>} action
 * @returns {Promise<T>}
 */
export async function withModerationPack(row, tempDir, action) {
	return retryNetwork(() => withPackArchive(row, async remoteArchive => {
		const contentEntry = remoteArchive.find('content.xml');

		if (!contentEntry) {
			throw new Error('в архиве нет content.xml');
		}

		const contentXml = await remoteArchive.read(contentEntry);
		const rawMap = mediaMap(contentXml);
		const { logo, questions } = packQuestions(contentXml);

		let offsiteCount = 0;
		const resolved = [];
		const missingFiles = [];

		for (const item of rawMap) {
			if (item.offsite) {
				offsiteCount++;
				continue;
			}

			const entry = resolveArchiveEntry(remoteArchive, item.kind, item.file);

			if (!entry || entry.size === 0) {
				missingFiles.push(item.file);
				continue;
			}

			resolved.push({
				...item,
				entry,
				crcKey: crcKeyOf(entry),
			});
		}

		let logoItem = null;

		if (logo && !/^https?:\/\//i.test(logo)) {
			const logoEntry = resolveArchiveEntry(remoteArchive, 'image', logo);

			if (logoEntry && logoEntry.size > 0) {
				logoItem = {
					round: -1,
					roundName: 'Обложка',
					theme: -1,
					themeName: 'Обложка пака',
					question: -1,
					price: '',
					text: row.name ?? '',
					answer: '',
					side: 'question',
					file: logo,
					kind: 'image',
					offsite: false,
					isLogo: true,
					entry: logoEntry,
					crcKey: crcKeyOf(logoEntry),
				};
			}
		}

		const contentKey = computeContentKey(resolved, logoItem?.entry ?? null, contentEntry);

		let localArchive = null;
		let localPath = null;
		let mode = isSteamPack(row) ? 'steam' : 'range';

		/**
		 * Если неизвестных файлов много и пак лежит в ВК — качаем архив целиком
		 * одним запросом, чтобы не делать сотни range-походов (раздел 12.3).
		 */
		const prepareDelivery = async uncachedFileCount => {
			if (isSteamPack(row) || !row.url?.startsWith('http')) {
				return mode;
			}

			if (uncachedFileCount < MOD_CONFIG.rangeThresholdFiles) {
				return mode;
			}

			const expectedSize = remoteArchive.totalSize || Number(row.size) || 0;

			if (expectedSize > config.maxPackageSize) {
				return mode;
			}

			try {
				localPath = path.join(tempDir, 'pack.siq');
				await downloadArchiveToFile(row.url, localPath, expectedSize);
				localArchive = await openLocalZip(localPath);
				mode = 'full';
			} catch {
				// Если целая закачка сорвалась, спокойно откатываемся на range
				if (localArchive) {
					localArchive.close();
					localArchive = null;
				}
				if (localPath) {
					fs.rmSync(localPath, { force: true });
					localPath = null;
				}
				mode = 'range';
			}

			return mode;
		};

		const readEntry = async entry => {
			if (localArchive) {
				const localEntry = localArchive.find(entry.name);

				if (localEntry) {
					return localArchive.read(localEntry);
				}
			}

			return remoteArchive.read(entry);
		};

		try {
			return await action({
				contentXml,
				questions,
				resolved,
				logoItem,
				offsiteCount,
				missingCount: missingFiles.length,
				contentKey,
				totalSize: remoteArchive.totalSize,
				getMode: () => mode,
				prepareDelivery,
				readEntry,
			});
		} finally {
			if (localArchive) {
				localArchive.close();
			}

			if (localPath) {
				fs.rmSync(localPath, { force: true });
			}
		}
	}));
}
