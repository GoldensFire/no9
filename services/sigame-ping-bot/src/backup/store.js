// Файловое хранилище бэкапов Discord-сервера:
//   - manifests/<id>.json.gz (сжатый манифест)
//   - blobs/<sha256> (Content-Addressed Storage с дедупликацией и GC)
//   - GFS-ротация (7 дневных + 4 недельных + 3 месячных) + защита pinned + квота maxStorageMB
//   - самодостаточный экспорт и импорт .tar.gz на чистом JS + node:zlib (без внешних утилит)

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
	BACKUP_ID_RE,
	BACKUP_SCHEMA_VERSION,
	SHA256_RE,
	collectManifestBlobHashes,
	computeStructureHash,
	generateBackupId,
	summarizeManifest,
	validateManifest,
} from './schema.js';

const MAX_IMPORT_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
const TAR_BLOCK = 512;

function safeBackupId(id) {
	const s = String(id ?? '').trim();
	if (!BACKUP_ID_RE.test(s)) {
		throw new Error('Некорректный ID бэкапа');
	}
	return s;
}

function safeSha256(hash) {
	const s = String(hash ?? '').trim().toLowerCase();
	if (!SHA256_RE.test(s)) {
		throw new Error('Некорректный SHA-256 хэш');
	}
	return s;
}

function atomicWriteFile(filePath, data) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
	fs.writeFileSync(tmp, data);
	fs.renameSync(tmp, filePath);
}

// --- Минимальный чистый POSIX USTAR tar упаковщик / распаковщик ---

function writeOctal(buf, offset, length, value) {
	const str = Math.max(0, Math.trunc(value)).toString(8).padStart(length - 1, '0');
	buf.write(str.slice(-(length - 1)), offset, length - 1, 'ascii');
	buf[offset + length - 1] = 0;
}

function buildTarHeader(name, size, mtimeSec) {
	const header = Buffer.alloc(TAR_BLOCK, 0);
	const nameBytes = Buffer.from(name, 'utf8');
	if (nameBytes.length > 100) {
		throw new Error(`Имя файла в tar слишком длинное: ${name}`);
	}
	nameBytes.copy(header, 0);
	writeOctal(header, 100, 8, 0o644);
	writeOctal(header, 108, 8, 0);
	writeOctal(header, 116, 8, 0);
	writeOctal(header, 124, 12, size);
	writeOctal(header, 136, 12, mtimeSec);
	header.fill(0x20, 148, 156); // checksum placeholder (spaces)
	header[156] = 0x30; // '0' regular file
	header.write('ustar\0', 257, 6, 'ascii');
	header.write('00', 263, 2, 'ascii');

	let chksum = 0;
	for (let i = 0; i < TAR_BLOCK; i++) chksum += header[i];
	const chkStr = chksum.toString(8).padStart(6, '0');
	header.write(chkStr, 148, 6, 'ascii');
	header[154] = 0;
	header[155] = 0x20;
	return header;
}

export function packTarBuffer(entries) {
	const parts = [];
	const nowSec = Math.floor(Date.now() / 1000);
	for (const entry of entries) {
		const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
		parts.push(buildTarHeader(entry.name, data.length, entry.mtimeSec ?? nowSec));
		parts.push(data);
		const rem = data.length % TAR_BLOCK;
		if (rem !== 0) {
			parts.push(Buffer.alloc(TAR_BLOCK - rem, 0));
		}
	}
	// Две нулевые 512-байтные записи конца архива
	parts.push(Buffer.alloc(TAR_BLOCK * 2, 0));
	return Buffer.concat(parts);
}

export function unpackTarBuffer(tarBuf) {
	const entries = [];
	let offset = 0;
	while (offset + TAR_BLOCK <= tarBuf.length) {
		const header = tarBuf.subarray(offset, offset + TAR_BLOCK);
		let allZero = true;
		for (let i = 0; i < TAR_BLOCK; i++) {
			if (header[i] !== 0) {
				allZero = false;
				break;
			}
		}
		if (allZero) break;

		const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
		const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
		const name = prefix ? `${prefix}/${rawName}` : rawName;
		const sizeStr = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
		const size = Number.parseInt(sizeStr || '0', 8);
		const typeFlag = header[156];

		if (!Number.isFinite(size) || size < 0) {
			throw new Error(`Повреждённый заголовок tar (размер) для ${name}`);
		}

		const dataStart = offset + TAR_BLOCK;
		const dataEnd = dataStart + size;
		if (dataEnd > tarBuf.length) {
			throw new Error(`Обрезанный tar-архив на записи ${name}`);
		}

		if (typeFlag === 0 || typeFlag === 0x30) {
			entries.push({
				name: name.replace(/^\.\//, ''),
				data: Buffer.from(tarBuf.subarray(dataStart, dataEnd)),
			});
		}

		const padded = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
		offset = dataStart + padded;
	}
	return entries;
}

// --- UTC-ключи для GFS-ротации ---

function utcDayKey(ts) {
	const d = new Date(ts);
	return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function utcIsoWeekKey(ts) {
	const d = new Date(ts);
	const tmp = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
	const dayNum = tmp.getUTCDay() || 7;
	tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum);
	const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
	const weekNo = Math.ceil((((tmp - yearStart) / 86_400_000) + 1) / 7);
	return `${tmp.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function utcMonthKey(ts) {
	const d = new Date(ts);
	return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function createBackupStore({ dataDir, db }) {
	const baseDir = path.join(dataDir, 'server-backups');
	const manifestsDir = path.join(baseDir, 'manifests');
	const blobsDir = path.join(baseDir, 'blobs');

	function ensureDirs() {
		fs.mkdirSync(manifestsDir, { recursive: true });
		fs.mkdirSync(blobsDir, { recursive: true });
	}

	function getBlobPath(sha256) {
		return path.join(blobsDir, safeSha256(sha256));
	}

	function hasBlob(sha256) {
		try {
			return fs.existsSync(getBlobPath(sha256));
		} catch {
			return false;
		}
	}

	function writeBlob(buffer) {
		ensureDirs();
		const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
		const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
		const target = path.join(blobsDir, sha256);
		if (!fs.existsSync(target)) {
			atomicWriteFile(target, buf);
		}
		return { sha256, bytes: buf.length };
	}

	function readBlob(sha256) {
		const p = getBlobPath(sha256);
		if (!fs.existsSync(p)) return null;
		return fs.readFileSync(p);
	}

	function getBlobSize(sha256) {
		try {
			return fs.statSync(getBlobPath(sha256)).size;
		} catch {
			return 0;
		}
	}

	function saveBackup(manifest, {
		kind = 'manual',
		label = '',
		pinned = false,
		createdBy = '',
	} = {}) {
		ensureDirs();
		validateManifest(manifest);

		const id = safeBackupId(manifest.id || generateBackupId(manifest.createdAt || Date.now()));
		const createdAt = Math.trunc(Number(manifest.createdAt || Date.now()));
		const structureHash = manifest.structureHash || computeStructureHash(manifest);
		const fullManifest = {
			...manifest,
			schemaVersion: manifest.schemaVersion || BACKUP_SCHEMA_VERSION,
			id,
			createdAt,
			kind,
			label: String(label ?? manifest.label ?? '').trim().slice(0, 120),
			structureHash,
		};

		const relFile = `manifests/${id}.json.gz`;
		const absFile = path.join(baseDir, relFile);
		const gz = zlib.gzipSync(Buffer.from(JSON.stringify(fullManifest), 'utf8'), { level: 6 });
		atomicWriteFile(absFile, gz);

		const blobHashes = collectManifestBlobHashes(fullManifest);
		let blobsBytes = 0;
		for (const h of blobHashes) {
			blobsBytes += getBlobSize(h);
		}
		const summary = summarizeManifest(fullManifest);

		return db.upsertServerBackup({
			id,
			guildId: String(fullManifest.guild.id),
			guildName: String(fullManifest.guild.name ?? ''),
			kind,
			label: fullManifest.label,
			pinned: Boolean(pinned),
			createdAt,
			verifiedAt: createdAt,
			createdBy: String(createdBy ?? ''),
			schemaVersion: fullManifest.schemaVersion,
			structureHash,
			manifestFile: relFile,
			manifestBytes: gz.length,
			blobsBytes,
			summary,
			blobHashes,
		});
	}

	function loadManifest(id) {
		const cleanId = safeBackupId(id);
		const row = db.getServerBackup(cleanId);
		const absFile = row?.manifestFile
			? path.join(baseDir, row.manifestFile)
			: path.join(manifestsDir, `${cleanId}.json.gz`);
		if (!fs.existsSync(absFile)) {
			throw new Error(`Файл манифеста бэкапа ${cleanId} не найден`);
		}
		const gz = fs.readFileSync(absFile);
		const json = zlib.gunzipSync(gz).toString('utf8');
		return JSON.parse(json);
	}

	function gcBlobs() {
		ensureDirs();
		const referenced = db.listAllBackupBlobHashes();
		let removedCount = 0;
		let removedBytes = 0;
		const now = Date.now();

		for (const entry of fs.readdirSync(blobsDir, { withFileTypes: true })) {
			if (!entry.isFile()) continue;
			const name = entry.name;
			if (name.includes('.tmp.')) {
				try {
					const st = fs.statSync(path.join(blobsDir, name));
					if (now - st.mtimeMs > 5 * 60_000) {
						fs.rmSync(path.join(blobsDir, name), { force: true });
					}
				} catch { /* ignore */ }
				continue;
			}
			if (!SHA256_RE.test(name)) continue;
			if (referenced.has(name)) continue;
			const full = path.join(blobsDir, name);
			try {
				const st = fs.statSync(full);
				fs.rmSync(full, { force: true });
				removedCount += 1;
				removedBytes += st.size;
			} catch { /* ignore */ }
		}
		return { removedCount, removedBytes };
	}

	function deleteBackup(id, { runGc = true } = {}) {
		const cleanId = safeBackupId(id);
		const row = db.getServerBackup(cleanId);
		if (!row) return { deleted: false, gc: { removedCount: 0, removedBytes: 0 } };

		db.deleteServerBackup(cleanId);
		const absFile = path.join(baseDir, row.manifestFile || `manifests/${cleanId}.json.gz`);
		try {
			fs.rmSync(absFile, { force: true });
		} catch { /* ignore */ }

		const gc = runGc ? gcBlobs() : { removedCount: 0, removedBytes: 0 };
		return { deleted: true, id: cleanId, gc };
	}

	function getStorageStats(maxStorageMB = 500) {
		ensureDirs();
		const all = db.listServerBackups({ limit: 500 });
		let manifestBytes = 0;
		let pinnedCount = 0;
		for (const b of all) {
			manifestBytes += Number(b.manifestBytes || 0);
			if (b.pinned) pinnedCount += 1;
		}
		let blobCount = 0;
		let blobBytes = 0;
		for (const entry of fs.readdirSync(blobsDir, { withFileTypes: true })) {
			if (!entry.isFile() || !SHA256_RE.test(entry.name)) continue;
			try {
				blobBytes += fs.statSync(path.join(blobsDir, entry.name)).size;
				blobCount += 1;
			} catch { /* ignore */ }
		}
		const totalBytes = manifestBytes + blobBytes;
		return {
			backupCount: all.length,
			pinnedCount,
			blobCount,
			manifestBytes,
			blobBytes,
			totalBytes,
			totalMB: Number((totalBytes / 1024 / 1024).toFixed(2)),
			maxStorageMB: Number(maxStorageMB || 500),
		};
	}

	/**
	 * GFS-ротация для авто-снапшотов (pinned всегда неприкосновенны) +
	 * соблюдение квоты maxStorageMB + GC неиспользуемых blobs.
	 */
	function pruneBackups({
		guildId = '',
		retentionDaily = 7,
		retentionWeekly = 4,
		retentionMonthly = 3,
		maxStorageMB = 500,
	} = {}) {
		const all = db.listServerBackups({ guildId, limit: 500 });
		const deletedIds = [];

		// 1. GFS только для незакреплённых авто-снапшотов (отсортированы от новых к старым)
		const autoUnpinned = all.filter(b => b.kind === 'auto' && !b.pinned);
		const keepIds = new Set();

		const dailySeen = new Set();
		const weeklySeen = new Set();
		const monthlySeen = new Set();

		for (const b of autoUnpinned) {
			let keep = false;
			const dKey = utcDayKey(b.createdAt);
			const wKey = utcIsoWeekKey(b.createdAt);
			const mKey = utcMonthKey(b.createdAt);

			if (dailySeen.size < retentionDaily && !dailySeen.has(dKey)) {
				dailySeen.add(dKey);
				keep = true;
			}
			if (retentionWeekly > 0 && weeklySeen.size < retentionWeekly && !weeklySeen.has(wKey)) {
				weeklySeen.add(wKey);
				keep = true;
			}
			if (retentionMonthly > 0 && monthlySeen.size < retentionMonthly && !monthlySeen.has(mKey)) {
				monthlySeen.add(mKey);
				keep = true;
			}
			if (keep) {
				keepIds.add(b.id);
			}
		}

		for (const b of autoUnpinned) {
			if (!keepIds.has(b.id)) {
				deleteBackup(b.id, { runGc: false });
				deletedIds.push(b.id);
			}
		}

		let gc = gcBlobs();

		// 2. Проверка квоты maxStorageMB
		const limitBytes = Math.max(1, Number(maxStorageMB || 500)) * 1024 * 1024;
		let stats = getStorageStats(maxStorageMB);
		if (stats.totalBytes > limitBytes) {
			const remaining = db.listServerBackups({ guildId, limit: 500 })
				.filter(b => !b.pinned)
				// Сначала удаляем самые старые pre_restore и auto, затем старые незакреплённые manual/imported
				.sort((a, b) => {
					const prio = k => (k === 'pre_restore' ? 0 : (k === 'auto' ? 1 : 2));
					return prio(a.kind) - prio(b.kind) || a.createdAt - b.createdAt;
				});

			for (const b of remaining) {
				if (stats.totalBytes <= limitBytes) break;
				deleteBackup(b.id, { runGc: true });
				deletedIds.push(b.id);
				stats = getStorageStats(maxStorageMB);
			}
			gc = gcBlobs();
		}

		return { deletedIds, gc, storage: getStorageStats(maxStorageMB) };
	}

	/**
	 * Самодостаточный портативный .tar.gz архив (manifest.json + все blobs/<sha256>).
	 */
	function exportBackupArchiveBuffer(id) {
		const cleanId = safeBackupId(id);
		const manifest = loadManifest(cleanId);
		const blobHashes = collectManifestBlobHashes(manifest);
		const entries = [
			{
				name: 'manifest.json',
				data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'),
			},
		];
		for (const h of blobHashes) {
			const data = readBlob(h);
			if (data) {
				entries.push({
					name: `blobs/${h}`,
					data,
				});
			}
		}
		const tar = packTarBuffer(entries);
		return zlib.gzipSync(tar, { level: 6 });
	}

	/**
	 * Импорт портативного .tar.gz архива со строгой проверкой SHA-256 каждого blob.
	 */
	function importBackupArchive(gzippedBuffer, { createdBy = 'import', label = '' } = {}) {
		ensureDirs();
		if (!Buffer.isBuffer(gzippedBuffer) || gzippedBuffer.length === 0) {
			throw new Error('Пустой файл архива');
		}
		let tarBuf;
		try {
			tarBuf = zlib.gunzipSync(gzippedBuffer, { maxOutputLength: MAX_IMPORT_UNCOMPRESSED_BYTES });
		} catch (err) {
			throw new Error(`Не удалось распаковать .tar.gz: ${err.message}`);
		}

		const entries = unpackTarBuffer(tarBuf);
		let manifestEntry = null;
		const blobMap = new Map();

		for (const entry of entries) {
			if (entry.name === 'manifest.json') {
				manifestEntry = entry;
				continue;
			}
			if (entry.name.startsWith('blobs/')) {
				const h = entry.name.slice('blobs/'.length);
				if (!SHA256_RE.test(h)) {
					throw new Error(`Некорректное имя файла blob в архиве: ${entry.name}`);
				}
				const actual = crypto.createHash('sha256').update(entry.data).digest('hex');
				if (actual !== h) {
					throw new Error(`Повреждённый blob ${h}: несовпадение контрольной суммы SHA-256`);
				}
				blobMap.set(h, entry.data);
			}
		}

		if (!manifestEntry) {
			throw new Error('В архиве отсутствует manifest.json');
		}

		let manifest;
		try {
			manifest = JSON.parse(manifestEntry.data.toString('utf8'));
		} catch {
			throw new Error('manifest.json в архиве не является валидным JSON');
		}
		validateManifest(manifest);

		const neededHashes = collectManifestBlobHashes(manifest);
		for (const h of neededHashes) {
			if (!blobMap.has(h) && !hasBlob(h)) {
				throw new Error(`В архиве отсутствует обязательный файл blobs/${h}`);
			}
		}

		for (const [, data] of blobMap) {
			writeBlob(data);
		}

		// Если ID уже занят в базе — генерируем новый, чтобы не перезаписать существующий снапшот
		let targetId = BACKUP_ID_RE.test(String(manifest.id ?? '')) ? String(manifest.id) : generateBackupId();
		if (db.getServerBackup(targetId)) {
			targetId = generateBackupId();
		}

		const nextManifest = {
			...manifest,
			id: targetId,
			structureHash: computeStructureHash(manifest),
		};

		return saveBackup(nextManifest, {
			kind: 'imported',
			label: label || manifest.label || `Импорт (${manifest.guild?.name || manifest.guild?.id})`,
			pinned: false,
			createdBy,
		});
	}

	return {
		baseDir,
		manifestsDir,
		blobsDir,
		ensureDirs,
		getBlobPath,
		hasBlob,
		writeBlob,
		readBlob,
		saveBackup,
		loadManifest,
		deleteBackup,
		gcBlobs,
		getStorageStats,
		pruneBackups,
		exportBackupArchiveBuffer,
		importBackupArchive,
	};
}
