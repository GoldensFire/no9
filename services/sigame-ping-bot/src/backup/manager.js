// Фасад подсистемы бэкапов Discord-сервера:
//   - суточный планировщик авто-снапшотов (с skipIfUnchanged и GFS-ротацией);
//   - синхронизация нативного Discord Server Template (template.sync());
//   - слэш-команда /backup + кнопки + 2FA-модалка подтверждения (строго ownerId / ownerUserIds);
//   - методы для Control API (/backups/*).

import crypto from 'node:crypto';
import { createBackupStore } from './store.js';
import { captureGuildSnapshot } from './capture.js';
import { diffSnapshots, diffWithLiveGuild } from './diff.js';
import { executeRestore, executeRestoreMemberRoles } from './restore.js';
import { createBackupJobRunner } from './jobs.js';
import { syncChannelArchive, exportChannelArchive } from './archive.js';
import { normalizeRestoreOptions } from './schema.js';

const EPHEMERAL_FLAG = 64;
const SCHEDULER_TICK_MS = 15 * 60_000;
const CONFIRM_TTL_MS = 5 * 60_000;

function utcDateStr(ts = Date.now()) {
	const d = new Date(ts);
	return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function formatBytesRu(bytes) {
	const b = Number(bytes || 0);
	if (b < 1024) return `${b} Б`;
	if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} КБ`;
	return `${(b / 1024 / 1024).toFixed(2)} МБ`;
}

export function isBackupOwner(userId, guild, config) {
	const uid = String(userId ?? '').trim();
	if (!uid) return false;
	if (guild?.ownerId && String(guild.ownerId) === uid) return true;
	const owners = config?.backup?.ownerUserIds ?? [];
	return owners.some(id => String(id) === uid);
}

function formatDiffSummaryText(diff) {
	if (!diff.hasChanges) {
		return '✅ **Отличий не обнаружено** — структура сервера полностью совпадает со снапшотом.';
	}
	const lines = [`🔍 **Обнаружено отличий: ${diff.totalChanges}**`];
	const c = diff.counts;
	if (c.guild) lines.push(`• Настройки гильдии: ~${c.guild}`);
	if (c.roles) {
		lines.push(`• Роли: +${diff.roles.added.length} / -${diff.roles.removed.length} / ~${diff.roles.modified.length}`);
	}
	if (c.channels) {
		lines.push(`• Каналы и права: +${diff.channels.added.length} / -${diff.channels.removed.length} / ~${diff.channels.modified.length}`);
	}
	if (c.autoMod) {
		lines.push(`• AutoMod: +${diff.autoModRules.added.length} / -${diff.autoModRules.removed.length} / ~${diff.autoModRules.modified.length}`);
	}
	if (c.onboarding) lines.push('• Onboarding: изменён');
	if (c.welcomeScreen) lines.push('• Welcome Screen: изменён');
	if (c.emojis) lines.push(`• Эмодзи: +${diff.emojis.added.length} / -${diff.emojis.removed.length} / ~${diff.emojis.modified.length}`);
	if (c.stickers) lines.push(`• Стикеры: +${diff.stickers.added.length} / -${diff.stickers.removed.length} / ~${diff.stickers.modified.length}`);
	if (c.soundboard) lines.push(`• Soundboard: +${diff.soundboardSounds.added.length} / -${diff.soundboardSounds.removed.length} / ~${diff.soundboardSounds.modified.length}`);

	// Несколько первых конкретных строк для наглядности
	const details = [];
	for (const r of diff.roles.removed.slice(0, 4)) details.push(`  - роль @${r.name}${r.botRoleKind ? ` [${r.botRoleKind}]` : ''}`);
	for (const r of diff.roles.added.slice(0, 4)) details.push(`  + роль @${r.name}`);
	for (const r of diff.roles.modified.slice(0, 4)) details.push(`  ~ роль @${r.name} (${r.changes.map(x => x.field).join(', ')})`);
	for (const ch of diff.channels.removed.slice(0, 4)) details.push(`  - канал #${ch.name}`);
	for (const ch of diff.channels.added.slice(0, 4)) details.push(`  + канал #${ch.name}`);
	for (const ch of diff.channels.modified.slice(0, 4)) details.push(`  ~ канал #${ch.name} (${ch.changes.map(x => x.field).join(', ')})`);

	if (details.length > 0) {
		lines.push('', '```diff', ...details.slice(0, 14), '```');
	}
	return lines.join('\n').slice(0, 1950);
}

export function createBackupManager({
	dataDir,
	db,
	configStore,
	getClient,
	getGuild,
	restAgent = undefined,
	nowFn = () => Date.now(),
	pacing = {},
}) {
	const store = createBackupStore({ dataDir, db });
	const jobs = createBackupJobRunner({ db });
	const pendingConfirms = new Map(); // token -> { backupId, guildId, guildName, userId, options, expiresAt }

	let schedulerTimer = null;
	let lastTemplateSyncDay = '';
	let lastTemplateSyncInfo = null;
	let lastArchiveSyncDay = '';
	let guardRef = null;

	function setGuard(g) {
		guardRef = g;
	}

	function resolveGuild(guildId = '') {
		const client = getClient?.();
		const gid = String(guildId ?? '').trim();
		if (gid && client?.guilds?.cache?.get) {
			return client.guilds.cache.get(gid) ?? null;
		}
		return getGuild?.() ?? null;
	}

	function listAvailableGuilds() {
		const client = getClient?.();
		const cfg = configStore.get();
		const out = [];
		const col = client?.guilds?.cache;
		if (col && typeof col.values === 'function') {
			for (const g of col.values()) {
				out.push({
					id: String(g.id),
					name: String(g.name ?? ''),
					memberCount: Number(g.memberCount ?? 0),
					premiumTier: Number(g.premiumTier ?? 0),
					isPrimary: Boolean(cfg.guildId && String(g.id) === String(cfg.guildId)),
				});
			}
		}
		return out.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.name.localeCompare(b.name));
	}

	function listBackups({ guildId = '', limit = 100 } = {}) {
		const cfg = configStore.get();
		const bcfg = cfg.backup ?? {};
		const backups = db.listServerBackups({ guildId, limit });
		const storage = store.getStorageStats(bcfg.maxStorageMB ?? 500);
		return {
			ok: true,
			backups,
			storage,
			activeJob: jobs.getActiveJob(),
			recentJobs: jobs.listJobs(10),
			guilds: listAvailableGuilds(),
			guard: guardRef?.getStatus?.({ guildId, limit: 15 }) ?? null,
			archives: db.listChannelArchiveStates({ guildId }),
			schedule: {
				enabled: Boolean(bcfg.enabled && bcfg.autoEnabled),
				autoHourUtc: Number(bcfg.autoHourUtc ?? 4),
				skipIfUnchanged: Boolean(bcfg.skipIfUnchanged !== false),
				retentionDaily: Number(bcfg.retentionDaily ?? 7),
				retentionWeekly: Number(bcfg.retentionWeekly ?? 4),
				retentionMonthly: Number(bcfg.retentionMonthly ?? 3),
				syncTemplateCode: String(bcfg.syncTemplateCode ?? ''),
				lastTemplateSync: lastTemplateSyncInfo,
			},
		};
	}

	function getBackupDetails(id) {
		const meta = db.getServerBackup(id);
		if (!meta) {
			throw new Error(`Снапшот ${id} не найден`);
		}
		const manifest = store.loadManifest(id);
		return { ok: true, meta, manifest };
	}

	function getBlob(backupId, sha256) {
		const meta = db.getServerBackup(backupId);
		if (!meta) return null;
		const cleanHash = String(sha256 ?? '').trim().toLowerCase();
		if (!meta.blobHashes.includes(cleanHash)) {
			return null;
		}
		const buffer = store.readBlob(cleanHash);
		if (!buffer) return null;
		// Пытаемся определить mime по сигнатуре
		let mime = 'application/octet-stream';
		if (buffer.length >= 4 && buffer[0] === 0x89 && buffer[1] === 0x50) mime = 'image/png';
		else if (buffer.length >= 3 && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) mime = 'image/gif';
		else if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8) mime = 'image/jpeg';
		else if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') mime = 'image/webp';
		else if (buffer.length >= 4 && buffer.subarray(0, 4).toString('ascii') === 'OggS') mime = 'audio/ogg';
		return { buffer, mime };
	}

	async function diffBackup(backupId, against = 'live') {
		const meta = db.getServerBackup(backupId);
		if (!meta) throw new Error(`Снапшот ${backupId} не найден`);
		const baseManifest = store.loadManifest(backupId);

		if (!against || against === 'live') {
			const guild = resolveGuild(meta.guildId) || resolveGuild();
			if (!guild) throw new Error('Бот не подключён к серверу Discord для live diff');
			const diff = await diffWithLiveGuild({
				baseManifest,
				guild,
				config: configStore.get(),
			});
			return { ok: true, diff };
		}

		const targetMeta = db.getServerBackup(against);
		if (!targetMeta) throw new Error(`Снапшот для сравнения (${against}) не найден`);
		const targetManifest = store.loadManifest(against);
		const diff = diffSnapshots(baseManifest, targetManifest);
		return { ok: true, diff };
	}

	function pinBackup(backupId, { pinned, label } = {}) {
		const updated = db.updateServerBackup(backupId, {
			...(pinned !== undefined ? { pinned: Boolean(pinned) } : {}),
			...(label !== undefined ? { label: String(label ?? '') } : {}),
		});
		if (!updated) throw new Error(`Снапшот ${backupId} не найден`);
		return { ok: true, backup: updated };
	}

	function deleteBackup(backupId) {
		const res = store.deleteBackup(backupId, { runGc: true });
		if (!res.deleted) throw new Error(`Снапшот ${backupId} не найден`);
		return { ok: true, ...res, storage: store.getStorageStats(configStore.get().backup?.maxStorageMB ?? 500) };
	}

	function exportBackup(backupId) {
		const meta = db.getServerBackup(backupId);
		if (!meta) throw new Error(`Снапшот ${backupId} не найден`);
		const buffer = store.exportBackupArchiveBuffer(backupId);
		return {
			filename: `${meta.id}.tar.gz`,
			buffer,
		};
	}

	function importBackup(gzippedBuffer, { createdBy = 'admin-panel', label = '' } = {}) {
		const imported = store.importBackupArchive(gzippedBuffer, { createdBy, label });
		return {
			ok: true,
			backup: imported,
			storage: store.getStorageStats(configStore.get().backup?.maxStorageMB ?? 500),
		};
	}

	async function syncTemplate({ guildId = '' } = {}) {
		const guild = resolveGuild(guildId);
		if (!guild) throw new Error('Сервер Discord не найден');
		if (typeof guild.fetchTemplates !== 'function') {
			throw new Error('API шаблонов недоступно');
		}
		const cfg = configStore.get();
		const code = String(cfg.backup?.syncTemplateCode ?? '').trim();
		const templates = await guild.fetchTemplates();
		let tpl = null;
		if (code && typeof templates?.get === 'function') {
			tpl = templates.get(code) ?? null;
		}
		if (!tpl && typeof templates?.first === 'function') {
			tpl = templates.first() ?? null;
		}
		if (!tpl) {
			if (typeof guild.createTemplate === 'function') {
				tpl = await guild.createTemplate(
					`${guild.name}`.slice(0, 100),
					'Автоматический резервный шаблон (sigame-ping-bot)',
				);
			} else {
				throw new Error('Нативный шаблон Discord не найден на сервере');
			}
		} else if (typeof tpl.sync === 'function') {
			tpl = await tpl.sync();
		}
		const info = {
			ok: true,
			code: tpl?.code || code || '',
			url: tpl?.url || (tpl?.code ? `https://discord.new/${tpl.code}` : ''),
			syncedAt: nowFn(),
		};
		lastTemplateSyncInfo = info;
		return info;
	}

	function startCreateJob({
		guildId = '',
		kind = 'manual',
		label = '',
		pinned = false,
		createdBy = 'admin-panel',
		options = {},
		skipIfUnchanged = false,
	} = {}) {
		const guild = resolveGuild(guildId);
		if (!guild) {
			throw new Error('Бот не подключён к серверу Discord');
		}
		const config = configStore.get();

		return jobs.startJob({
			type: 'create',
			guildId: String(guild.id),
			startedBy: createdBy,
			options: { kind, label, pinned, ...options },
			totalSteps: 10,
			exclusive: true,
		}, async ctx => {
			const captured = await captureGuildSnapshot({
				guild,
				config,
				store,
				restAgent,
				options,
				kind,
				label,
				onProgress: p => ctx.progress(p),
				signal: ctx.signal,
			});

			// Проверка skipIfUnchanged для авто-бэкапов
			if (skipIfUnchanged) {
				const latest = db.listServerBackups({ guildId: String(guild.id), limit: 1 })[0];
				if (latest && latest.structureHash === captured.manifest.structureHash) {
					const updated = db.updateServerBackup(latest.id, { verifiedAt: nowFn() });
					ctx.log(`Структура сервера не изменилась (${latest.structureHash.slice(0, 19)}) — обновлён verifiedAt для ${latest.id}`);
					return {
						skippedUnchanged: true,
						backupId: updated.id,
						backup: updated,
						warnings: captured.warnings,
					};
				}
			}

			const saved = store.saveBackup(captured.manifest, {
				kind,
				label,
				pinned,
				createdBy,
			});

			let pruneRes = null;
			if (kind === 'auto') {
				const bcfg = config.backup ?? {};
				pruneRes = store.pruneBackups({
					guildId: String(guild.id),
					retentionDaily: bcfg.retentionDaily ?? 7,
					retentionWeekly: bcfg.retentionWeekly ?? 4,
					retentionMonthly: bcfg.retentionMonthly ?? 3,
					maxStorageMB: bcfg.maxStorageMB ?? 500,
				});
			}

			return {
				skippedUnchanged: false,
				backupId: saved.id,
				backup: saved,
				warnings: captured.warnings,
				excludedChannelsCount: captured.excludedChannelsCount,
				prunedIds: pruneRes?.deletedIds ?? [],
			};
		});
	}

	function startRestoreJob(backupId, rawOptions = {}, { startedBy = 'admin-panel' } = {}) {
		const meta = db.getServerBackup(backupId);
		if (!meta) throw new Error(`Снапшот ${backupId} не найден`);
		const manifest = store.loadManifest(backupId);
		const opts = normalizeRestoreOptions(rawOptions);
		const targetGuild = resolveGuild(opts.targetGuildId || meta.guildId);
		if (!targetGuild) {
			throw new Error('Целевой сервер Discord не найден в списке подключённых гильдий бота');
		}

		// Защита от случайного запуска: для любых живых изменений требуем точный confirmGuildName
		if (opts.mode !== 'dry_run') {
			const expected = String(targetGuild.name ?? '').trim();
			if (!opts.confirmGuildName || opts.confirmGuildName.toLowerCase() !== expected.toLowerCase()) {
				throw new Error(`Для запуска восстановления введите точное название целевого сервера: «${expected}»`);
			}
		}

		return jobs.startJob({
			type: opts.mode === 'dry_run' ? 'dry_run' : 'restore',
			backupId: meta.id,
			guildId: String(targetGuild.id),
			startedBy,
			options: { ...opts, confirmGuildName: undefined },
			totalSteps: 12,
			exclusive: opts.mode !== 'dry_run',
		}, async ctx => {
			return executeRestore({
				manifest,
				targetGuild,
				store,
				configStore,
				currentConfig: configStore.get(),
				restAgent,
				options: opts,
				onProgress: p => ctx.progress(p),
				signal: ctx.signal,
				pacing,
			});
		});
	}

	function startRestoreMemberRolesJob(backupId, {
		roleId = '',
		targetRoleId = '',
		targetGuildId = '',
		dryRun = true,
		confirmGuildName = '',
	} = {}, { startedBy = 'admin-panel' } = {}) {
		const meta = db.getServerBackup(backupId);
		if (!meta) throw new Error(`Снапшот ${backupId} не найден`);
		const manifest = store.loadManifest(backupId);
		const targetGuild = resolveGuild(targetGuildId || meta.guildId);
		if (!targetGuild) {
			throw new Error('Целевой сервер Discord не найден');
		}
		const isDry = Boolean(dryRun);
		if (!isDry) {
			const expected = String(targetGuild.name ?? '').trim();
			if (!confirmGuildName || confirmGuildName.trim().toLowerCase() !== expected.toLowerCase()) {
				throw new Error(`Для возврата ролей введите точное название сервера: «${expected}»`);
			}
		}

		return jobs.startJob({
			type: isDry ? 'dry_run' : 'restore_roles',
			backupId: meta.id,
			guildId: String(targetGuild.id),
			startedBy,
			options: { roleId, targetRoleId, dryRun: isDry },
			totalSteps: 1,
			exclusive: !isDry,
		}, async ctx => {
			return executeRestoreMemberRoles({
				manifest,
				targetGuild,
				roleId,
				targetRoleId,
				dryRun: isDry,
				onProgress: p => ctx.progress(p),
				signal: ctx.signal,
				pacing,
			});
		});
	}

	function listArchives({ guildId = '' } = {}) {
		const cfg = configStore.get();
		const arcCfg = cfg.backup?.archive ?? {};
		return {
			ok: true,
			enabled: Boolean(arcCfg.enabled),
			autoSync: Boolean(arcCfg.autoSync),
			channelIds: arcCfg.channelIds ?? [],
			maxMessagesPerSync: Number(arcCfg.maxMessagesPerSync ?? 500),
			channels: db.listChannelArchiveStates({ guildId }),
		};
	}

	function startArchiveSyncJob({ guildId = '', channelIds = null, maxMessagesPerSync = null, startedBy = 'admin-panel' } = {}) {
		const guild = resolveGuild(guildId);
		if (!guild) throw new Error('Бот не подключён к серверу Discord');
		const cfg = configStore.get();
		return jobs.startJob({
			type: 'archive_sync',
			guildId: String(guild.id),
			startedBy,
			options: { channelIds: channelIds ?? cfg.backup?.archive?.channelIds ?? [] },
			totalSteps: Math.max(1, (channelIds ?? cfg.backup?.archive?.channelIds ?? []).length),
			exclusive: true,
		}, async ctx => {
			return syncChannelArchive({
				guild,
				db,
				config: cfg,
				channelIds,
				maxMessagesPerSync,
				signal: ctx.signal,
				onProgress: p => ctx.progress(p),
			});
		});
	}

	function exportArchive(channelId, format = 'html') {
		return exportChannelArchive({ db, channelId, format });
	}

	function deleteArchive(channelId) {
		const res = db.deleteChannelArchive(channelId);
		return { ok: true, ...res };
	}

	// --- Планировщик суточного авто-снапшота и синхронизации шаблона ---

	async function runScheduledTick() {
		const cfg = configStore.get();
		const bcfg = cfg.backup ?? {};
		if (!bcfg.enabled || !bcfg.autoEnabled) return;
		const guild = resolveGuild();
		if (!guild) return;

		const now = nowFn();
		const nowDate = new Date(now);
		const todayUtc = utcDateStr(now);

		// Синхронизация нативного шаблона раз в сутки
		if (bcfg.syncTemplateCode && lastTemplateSyncDay !== todayUtc && nowDate.getUTCHours() >= Number(bcfg.autoHourUtc ?? 4)) {
			lastTemplateSyncDay = todayUtc;
			syncTemplate({ guildId: guild.id }).catch(err => {
				console.warn('[backup] template.sync error:', err?.message || err);
			});
		}

		if (nowDate.getUTCHours() < Number(bcfg.autoHourUtc ?? 4)) return;
		if (jobs.getActiveJob()) return;

		// Инкрементальный архив избранных каналов раз в сутки (Этап 4)
		if (bcfg.archive?.enabled && bcfg.archive?.autoSync && (bcfg.archive?.channelIds ?? []).length > 0 && lastArchiveSyncDay !== todayUtc) {
			lastArchiveSyncDay = todayUtc;
			try {
				startArchiveSyncJob({ guildId: guild.id, startedBy: 'scheduler' });
				return;
			} catch (err) {
				console.warn('[backup] не удалось запустить авто-архивацию каналов:', err?.message || err);
			}
		}

		const recent = db.listServerBackups({ guildId: String(guild.id), limit: 10 });
		const doneToday = recent.some(b => b.kind === 'auto' && utcDateStr(b.verifiedAt) === todayUtc);
		if (doneToday) return;

		try {
			startCreateJob({
				guildId: guild.id,
				kind: 'auto',
				label: `Авто ${todayUtc}`,
				createdBy: 'scheduler',
				skipIfUnchanged: bcfg.skipIfUnchanged !== false,
			});
		} catch (err) {
			console.warn('[backup] не удалось запустить авто-бэкап:', err?.message || err);
		}
	}

	function start() {
		stop();
		schedulerTimer = setInterval(() => {
			runScheduledTick().catch(err => console.warn('[backup] tick error:', err?.message || err));
		}, SCHEDULER_TICK_MS);
		schedulerTimer.unref?.();
	}

	function stop() {
		if (schedulerTimer) {
			clearInterval(schedulerTimer);
			schedulerTimer = null;
		}
	}

	// --- Обработчик слэш-команды /backup, кнопок и модалки подтверждения ---

	async function handleInteraction(interaction) {
		if (!interaction) return false;

		const isSlash = typeof interaction.isChatInputCommand === 'function'
			? interaction.isChatInputCommand()
			: Boolean(interaction.commandName);
		const isBtn = typeof interaction.isButton === 'function'
			? interaction.isButton()
			: (interaction.componentType === 2 && typeof interaction.customId === 'string');
		const isModal = typeof interaction.isModalSubmit === 'function'
			? interaction.isModalSubmit()
			: (interaction.type === 5 && typeof interaction.customId === 'string');

		if (isSlash && interaction.commandName === 'backup') {
			const config = configStore.get();
			if (!isBackupOwner(interaction.user?.id, interaction.guild, config)) {
				await interaction.reply?.({
					content: '⛔ Команда `/backup` доступна **только владельцу сервера** и пользователям из списка `backup.ownerUserIds`.',
					flags: EPHEMERAL_FLAG,
				}).catch(() => {});
				return true;
			}
			await handleBackupSlash(interaction);
			return true;
		}

		if (isBtn && String(interaction.customId || '').startsWith('bak:')) {
			const config = configStore.get();
			if (!isBackupOwner(interaction.user?.id, interaction.guild, config)) {
				await interaction.reply?.({
					content: '⛔ Действия с бэкапами доступны только владельцу сервера.',
					flags: EPHEMERAL_FLAG,
				}).catch(() => {});
				return true;
			}
			await handleBackupButton(interaction);
			return true;
		}

		if (isModal && String(interaction.customId || '').startsWith('bak:modal:')) {
			const config = configStore.get();
			if (!isBackupOwner(interaction.user?.id, interaction.guild, config)) {
				await interaction.reply?.({
					content: '⛔ Подтверждение восстановления доступно только владельцу сервера.',
					flags: EPHEMERAL_FLAG,
				}).catch(() => {});
				return true;
			}
			await handleBackupModal(interaction);
			return true;
		}

		return false;
	}

	async function deferOrReply(interaction, payload) {
		if (interaction.deferred && typeof interaction.editReply === 'function') {
			return interaction.editReply(payload);
		}
		return interaction.reply?.({ ...payload, flags: EPHEMERAL_FLAG });
	}

	async function handleBackupSlash(interaction) {
		const sub = interaction.options?.getSubcommand?.() || 'list';

		if (sub === 'list') {
			const limit = Math.max(1, Math.min(20, Number(interaction.options?.getInteger?.('limit') || 10)));
			const { backups, storage } = listBackups({ guildId: interaction.guild?.id || '', limit });
			if (backups.length === 0) {
				await deferOrReply(interaction, { content: 'Снапшотов пока нет. Создайте первый командой `/backup create`.' });
				return;
			}
			const lines = backups.map(b => {
				const pin = b.pinned ? '📌 ' : '';
				const ts = `<t:${Math.floor(b.createdAt / 1000)}:R>`;
				const s = b.summary || {};
				const lbl = b.label ? ` — *${b.label}*` : '';
				return `• ${pin}\`${b.id}\` (${b.kind}, ${ts})${lbl}\n  роли: ${s.roles ?? 0}, кан.: ${s.channels ?? 0}, эмодзи: ${s.emojis ?? 0}, сообщ.: ${s.messages ?? 0}, ${formatBytesRu(b.manifestBytes)}`;
			});
			await deferOrReply(interaction, {
				embeds: [{
					title: `📦 Снапшоты сервера (${backups.length})`,
					color: 0x3498db,
					description: lines.join('\n').slice(0, 3900),
					footer: { text: `Хранилище: ${storage.totalMB} / ${storage.maxStorageMB} МБ · blobs: ${storage.blobCount}` },
				}],
			});
			return;
		}

		if (sub === 'pin') {
			const id = interaction.options?.getString?.('id') || '';
			const pinned = interaction.options?.getBoolean?.('pinned') ?? true;
			try {
				const { backup } = pinBackup(id, { pinned });
				await deferOrReply(interaction, {
					content: `${backup.pinned ? '📌 Снапшот закреплён' : '📍 Закрепление снято'}: \`${backup.id}\``,
				});
			} catch (err) {
				await deferOrReply(interaction, { content: `❌ ${err.message}` });
			}
			return;
		}

		if (sub === 'info') {
			const id = interaction.options?.getString?.('id') || '';
			const meta = db.getServerBackup(id);
			if (!meta) {
				await deferOrReply(interaction, { content: `❌ Снапшот \`${id}\` не найден.` });
				return;
			}
			const s = meta.summary || {};
			await deferOrReply(interaction, {
				embeds: [{
					title: `${meta.pinned ? '📌 ' : ''}Снапшот ${meta.id}`,
					color: 0x2ecc71,
					description: [
						`**Сервер:** ${meta.guildName} (\`${meta.guildId}\`)`,
						`**Тип:** ${meta.kind}${meta.label ? ` · ${meta.label}` : ''}`,
						`**Создан:** <t:${Math.floor(meta.createdAt / 1000)}:f>`,
						`**Хэш структуры:** \`${meta.structureHash.slice(0, 24)}…\``,
						`**Состав:** роли ${s.roles ?? 0} · каналы ${s.channels ?? 0} (прав: ${s.overwrites ?? 0}) · AutoMod ${s.automod ?? 0} · эмодзи ${s.emojis ?? 0} · стикеры ${s.stickers ?? 0} · звуки ${s.sounds ?? 0} · баны ${s.bans ?? 0} · сообщ. ${s.messages ?? 0}`,
						`**Размер:** манифест ${formatBytesRu(meta.manifestBytes)} · blobs ${formatBytesRu(meta.blobsBytes)} (${s.blobs ?? 0} шт.)`,
					].join('\n'),
				}],
				components: [{
					type: 1,
					components: [
						{ type: 2, style: 1, custom_id: `bak:diff:${meta.id}`, label: '🔍 Diff с сервером' },
						{ type: 2, style: 2, custom_id: `bak:pin:${meta.id}`, label: meta.pinned ? '📍 Открепить' : '📌 Закрепить' },
						{ type: 2, style: 3, custom_id: `bak:dry:${meta.id}`, label: '🧪 Dry-Run' },
					],
				}],
			});
			return;
		}

		// Долгие операции — deferReply сразу
		if (typeof interaction.deferReply === 'function') {
			await interaction.deferReply({ flags: EPHEMERAL_FLAG }).catch(() => {});
		}

		if (sub === 'create') {
			const label = interaction.options?.getString?.('label') || '';
			const includeMsgs = interaction.options?.getBoolean?.('messages');
			const includeBans = interaction.options?.getBoolean?.('bans');
			try {
				const { promise } = startCreateJob({
					guildId: interaction.guild?.id || '',
					kind: 'manual',
					label,
					createdBy: interaction.user?.id || 'slash',
					options: {
						...(includeMsgs !== null && includeMsgs !== undefined ? { includePins: includeMsgs, includeInfoMessages: includeMsgs } : {}),
						...(includeBans !== null && includeBans !== undefined ? { includeBans } : {}),
					},
				});
				const done = await promise;
				if (done.status !== 'done') {
					await deferOrReply(interaction, { content: `❌ Снапшот не создан: ${done.error || done.status}` });
					return;
				}
				const b = done.result?.backup;
				const s = b?.summary || {};
				const warnLine = done.result?.warnings?.length
					? `\n⚠️ Предупреждений: ${done.result.warnings.length}`
					: '';
				await deferOrReply(interaction, {
					content: `✅ Снапшот создан: \`${b.id}\`\n• Роли: ${s.roles ?? 0} · Каналы: ${s.channels ?? 0} · Эмодзи: ${s.emojis ?? 0} · Сообщ.: ${s.messages ?? 0}\n• Хэш: \`${b.structureHash.slice(0, 24)}…\`${warnLine}`,
				});
			} catch (err) {
				await deferOrReply(interaction, { content: `❌ ${err.message}` });
			}
			return;
		}

		if (sub === 'diff') {
			const id = interaction.options?.getString?.('id') || '';
			const targetId = interaction.options?.getString?.('target_id') || 'live';
			try {
				const { diff } = await diffBackup(id, targetId);
				await deferOrReply(interaction, { content: formatDiffSummaryText(diff) });
			} catch (err) {
				await deferOrReply(interaction, { content: `❌ ${err.message}` });
			}
			return;
		}

		if (sub === 'template-sync') {
			try {
				const res = await syncTemplate({ guildId: interaction.guild?.id || '' });
				await deferOrReply(interaction, {
					content: `✅ Нативный шаблон Discord синхронизирован: ${res.url || res.code}`,
				});
			} catch (err) {
				await deferOrReply(interaction, { content: `❌ ${err.message}` });
			}
			return;
		}

		if (sub === 'guard') {
			const action = interaction.options?.getString?.('action') || 'status';
			if (!guardRef) {
				await deferOrReply(interaction, { content: '❌ Модуль Живого щита не инициализирован.' });
				return;
			}
			if (action === 'drift-check') {
				try {
					const res = await guardRef.runDriftCheck({ force: true, guildId: interaction.guild?.id || '' });
					if (res.skipped === 'no_backup') {
						await deferOrReply(interaction, { content: 'ℹ️ Сначала создайте хотя бы один снапшот (`/backup create`).' });
						return;
					}
					await deferOrReply(interaction, {
						content: res.hasChanges
							? `🔍 Обнаружен дрифт: **${res.diff?.totalChanges ?? 0}** изм. (отчёт отправлен: ${(res.sentTo ?? []).join(', ') || 'в лог'}).`
							: '✅ Отличий от последнего снапшота не найдено.',
					});
				} catch (err) {
					await deferOrReply(interaction, { content: `❌ ${err.message}` });
				}
				return;
			}
			const st = guardRef.getStatus({ guildId: interaction.guild?.id || '', limit: 5 });
			await deferOrReply(interaction, {
				content: [
					`🛡️ **Живой щит (Backup Guard):** ${st.enabled ? 'включён' : 'выключен'}`,
					`• Дрифт-отчёты: ${st.driftReportEnabled ? 'вкл' : 'выкл'}${st.driftReportChannelId ? ` (<#${st.driftReportChannelId}>)` : ' (ЛС владельцу)'}`,
					`• Anti-Nuke: **${st.antiNukeEnabled ? 'ВКЛЮЧЁН' : 'выключен'}** (окно ${st.windowSec}с · кан. ≥${st.maxChannelDeletes}, роли ≥${st.maxRoleDeletes}, баны ≥${st.maxBans})`,
					`• Доверенных ID: ${st.trustedUserIds.length} · Событий в журнале: ${st.eventsTotal}`,
				].join('\n'),
			});
			return;
		}

		if (sub === 'archive') {
			const action = interaction.options?.getString?.('action') || 'status';
			if (action === 'sync') {
				try {
					const { promise } = startArchiveSyncJob({
						guildId: interaction.guild?.id || '',
						startedBy: interaction.user?.id || 'slash',
					});
					const done = await promise;
					if (done.status !== 'done') {
						await deferOrReply(interaction, { content: `❌ Архивация не завершена: ${done.error || done.status}` });
						return;
					}
					const r = done.result || {};
					await deferOrReply(interaction, {
						content: `📚 Архив каналов обновлён: каналов **${r.syncedChannels ?? 0}**, новых сообщений **+${r.totalInserted ?? 0}**.${r.warnings?.length ? `\n⚠️ ${r.warnings.slice(0, 3).join('; ')}` : ''}`,
					});
				} catch (err) {
					await deferOrReply(interaction, { content: `❌ ${err.message}` });
				}
				return;
			}
			const arc = listArchives({ guildId: interaction.guild?.id || '' });
			const lines = arc.channels.length > 0
				? arc.channels.map(c => `• <#${c.channelId}> (#${c.channelName || c.channelId}): **${c.messageCount}** сообщ., синхр. <t:${Math.floor(c.lastSyncedAt / 1000)}:R>`)
				: ['Архивированных каналов пока нет. Настройте `backup.archive.channelIds` в `/admin` и запустите `/backup archive sync`.'];
			await deferOrReply(interaction, {
				content: `📚 **Инкрементальный архив каналов** (${arc.enabled ? 'вкл' : 'выкл'}, авто: ${arc.autoSync ? 'да' : 'нет'})\n${lines.join('\n')}`.slice(0, 1950),
			});
			return;
		}

		if (sub === 'restore-roles') {
			const id = interaction.options?.getString?.('id') || '';
			const roleId = interaction.options?.getString?.('role_id') || '';
			const targetRoleId = interaction.options?.getString?.('target_role_id') || '';
			const dryRun = interaction.options?.getBoolean?.('dry_run') ?? true;
			try {
				const { promise } = startRestoreMemberRolesJob(id, {
					roleId,
					targetRoleId,
					targetGuildId: interaction.guild?.id || '',
					dryRun,
					confirmGuildName: dryRun ? '' : String(interaction.guild?.name || ''),
				}, { startedBy: interaction.user?.id || 'slash' });
				const done = await promise;
				if (done.status !== 'done') {
					await deferOrReply(interaction, { content: `❌ Ошибка: ${done.error || done.status}` });
					return;
				}
				const r = done.result || {};
				if (r.mode === 'dry_run') {
					await deferOrReply(interaction, {
						content: `🧪 **Dry-Run возврата роли @${r.targetRoleName}**: найдено носителей в снапшоте **${r.eligibleCount}** (~${r.estimatedSec} с).${r.warnings?.length ? `\n⚠️ ${r.warnings.join('; ')}` : ''}`,
					});
				} else {
					await deferOrReply(interaction, {
						content: `✅ **Роль @${r.targetRoleName} возвращена**: выдано **${r.restored}**, уже была **${r.alreadyHad}**, вышли с сервера **${r.notFound}**, ошибок **${r.failed}**.`,
					});
				}
			} catch (err) {
				await deferOrReply(interaction, { content: `❌ ${err.message}` });
			}
			return;
		}

		if (sub === 'restore') {
			const id = interaction.options?.getString?.('id') || '';
			const mode = interaction.options?.getString?.('mode') || 'dry_run';
			const channelName = (interaction.options?.getString?.('channel_name') || '').trim();
			const includeMessages = interaction.options?.getBoolean?.('include_messages') ?? true;

			try {
				const meta = db.getServerBackup(id);
				if (!meta) throw new Error(`Снапшот ${id} не найден`);
				const manifest = store.loadManifest(id);
				const selection = { roleIds: [], channelIds: [], sections: [] };
				if (mode === 'selective' && channelName) {
					const found = (manifest.channels ?? []).find(c => c.name.toLowerCase() === channelName.toLowerCase());
					if (!found) throw new Error(`Канал "${channelName}" не найден в снапшоте ${id}`);
					selection.channelIds.push(found.id);
				}

				const dryOpts = {
					mode: 'dry_run',
					targetGuildId: interaction.guild?.id || '',
					selection,
					sections: { messages: includeMessages },
				};
				const { promise } = startRestoreJob(id, dryOpts, { startedBy: interaction.user?.id || 'slash' });
				const dryJob = await promise;
				const r = dryJob.result || {};

				const lines = [
					`🧪 **План восстановления (\`${id}\` → режим \`${mode}\`)**`,
					`• Создать: **${(r.toCreate ?? []).length}** · Обновить: **${(r.toUpdate ?? []).length}** · Пропустить: **${(r.toSkip ?? []).length}**`,
					`• Оценка: ~${r.estimatedRequests ?? 0} запросов (~${r.estimatedSec ?? 0} с)`,
				];
				if ((r.warnings ?? []).length > 0) {
					lines.push(`⚠️ **Предупреждения (${r.warnings.length}):**\n${r.warnings.slice(0, 6).map(w => `• ${w}`).join('\n')}`);
				}

				if (mode === 'dry_run') {
					await deferOrReply(interaction, { content: lines.join('\n').slice(0, 1950) });
					return;
				}

				// Для живого восстановления создаём одноразовый токен 2FA-модалки
				const token = crypto.randomBytes(6).toString('hex');
				pendingConfirms.set(token, {
					backupId: id,
					guildId: String(interaction.guild?.id || ''),
					guildName: String(interaction.guild?.name || ''),
					userId: String(interaction.user?.id || ''),
					options: {
						mode,
						targetGuildId: String(interaction.guild?.id || ''),
						selection,
						sections: { messages: includeMessages },
					},
					expiresAt: nowFn() + CONFIRM_TTL_MS,
				});

				await deferOrReply(interaction, {
					content: `${lines.join('\n')}\n\nНажмите кнопку ниже и введите название сервера **${interaction.guild?.name}** для подтверждения. Перед запуском автоматически создастся страховочный \`pre_restore\` снапшот.`.slice(0, 1950),
					components: [{
						type: 1,
						components: [
							{ type: 2, style: 4, custom_id: `bak:confirm:${token}`, label: '⚠️ Подтвердить восстановление' },
						],
					}],
				});
			} catch (err) {
				await deferOrReply(interaction, { content: `❌ ${err.message}` });
			}
		}
	}

	async function handleBackupButton(interaction) {
		const parts = String(interaction.customId || '').split(':');
		const action = parts[1];
		const arg = parts[2] || '';

		if (action === 'confirm') {
			const pending = pendingConfirms.get(arg);
			if (!pending || pending.expiresAt < nowFn() || pending.userId !== String(interaction.user?.id)) {
				pendingConfirms.delete(arg);
				await interaction.reply?.({
					content: '⏳ Срок подтверждения истёк. Запустите `/backup restore` заново.',
					flags: EPHEMERAL_FLAG,
				}).catch(() => {});
				return;
			}
			await interaction.showModal?.({
				custom_id: `bak:modal:${arg}`,
				title: 'Подтверждение восстановления',
				components: [{
					type: 1,
					components: [{
						type: 4,
						custom_id: 'guild_name',
						label: `Введите название сервера: ${pending.guildName}`.slice(0, 45),
						style: 1,
						required: true,
						placeholder: pending.guildName.slice(0, 100),
					}],
				}],
			}).catch(() => {});
			return;
		}

		if (action === 'pin') {
			const cur = db.getServerBackup(arg);
			if (!cur) {
				await deferOrReply(interaction, { content: `❌ Снапшот \`${arg}\` не найден.` });
				return;
			}
			const { backup } = pinBackup(arg, { pinned: !cur.pinned });
			await deferOrReply(interaction, {
				content: `${backup.pinned ? '📌 Закреплён' : '📍 Откреплён'}: \`${backup.id}\``,
			});
			return;
		}

		if (typeof interaction.deferReply === 'function') {
			await interaction.deferReply({ flags: EPHEMERAL_FLAG }).catch(() => {});
		}

		if (action === 'diff') {
			try {
				const { diff } = await diffBackup(arg, 'live');
				await deferOrReply(interaction, { content: formatDiffSummaryText(diff) });
			} catch (err) {
				await deferOrReply(interaction, { content: `❌ ${err.message}` });
			}
			return;
		}

		if (action === 'dry') {
			try {
				const { promise } = startRestoreJob(arg, { mode: 'dry_run', targetGuildId: interaction.guild?.id || '' }, { startedBy: interaction.user?.id || 'btn' });
				const done = await promise;
				const r = done.result || {};
				await deferOrReply(interaction, {
					content: `🧪 **Dry-Run \`${arg}\`**: создать ${(r.toCreate ?? []).length}, обновить ${(r.toUpdate ?? []).length}, пропустить ${(r.toSkip ?? []).length}, предупреждений: ${(r.warnings ?? []).length} (~${r.estimatedSec ?? 0} с).`,
				});
			} catch (err) {
				await deferOrReply(interaction, { content: `❌ ${err.message}` });
			}
		}
	}

	async function handleBackupModal(interaction) {
		const token = String(interaction.customId || '').slice('bak:modal:'.length);
		const pending = pendingConfirms.get(token);
		pendingConfirms.delete(token);

		if (!pending || pending.expiresAt < nowFn() || pending.userId !== String(interaction.user?.id)) {
			await interaction.reply?.({ content: '⏳ Подтверждение истекло.', flags: EPHEMERAL_FLAG }).catch(() => {});
			return;
		}
		const typed = String(interaction.fields?.getTextInputValue?.('guild_name') ?? '').trim();
		if (typed.toLowerCase() !== pending.guildName.toLowerCase()) {
			await interaction.reply?.({
				content: `❌ Название сервера не совпало (ожидалось: «${pending.guildName}»). Восстановление отменено.`,
				flags: EPHEMERAL_FLAG,
			}).catch(() => {});
			return;
		}

		if (typeof interaction.deferReply === 'function') {
			await interaction.deferReply({ flags: EPHEMERAL_FLAG }).catch(() => {});
		}
		try {
			const { job, promise } = startRestoreJob(pending.backupId, {
				...pending.options,
				confirmGuildName: typed,
			}, { startedBy: interaction.user?.id || 'modal' });

			await deferOrReply(interaction, {
				content: `♻️ Восстановление запущено (задача \`${job.id}\`). Следите за прогрессом в \`/admin → Discord-бот\`.`,
			});
			promise.catch(() => {});
		} catch (err) {
			await deferOrReply(interaction, { content: `❌ ${err.message}` });
		}
	}

	return {
		store,
		jobs,
		setGuard,
		start,
		stop,
		runScheduledTick,
		listBackups,
		getBackupDetails,
		getBlob,
		diffBackup,
		pinBackup,
		deleteBackup,
		exportBackup,
		importBackup,
		syncTemplate,
		startCreateJob,
		startRestoreJob,
		startRestoreMemberRolesJob,
		listArchives,
		startArchiveSyncJob,
		exportArchive,
		deleteArchive,
		getJob: id => jobs.getJob(id),
		cancelJob: id => jobs.cancelJob(id),
		handleInteraction,
	};
}
