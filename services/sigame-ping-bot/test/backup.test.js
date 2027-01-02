// Автотесты подсистемы резервного копирования Discord-сервера (12 обязательных сценариев).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import { openBotDb } from '../src/db.js';
import { createConfigStore, loadDefaultConfig, normalizeConfig } from '../src/config.js';
import { computeStructureHash, maskWebhookUrls } from '../src/backup/schema.js';
import { createBackupStore, packTarBuffer, unpackTarBuffer } from '../src/backup/store.js';
import { captureGuildSnapshot } from '../src/backup/capture.js';
import { diffSnapshots } from '../src/backup/diff.js';
import { executeRestore, executeRestoreMemberRoles, remapAutoModRegexPatterns, remapBotConfig } from '../src/backup/restore.js';
import { createBackupManager, isBackupOwner } from '../src/backup/manager.js';
import { createBackupGuard, isGuardWhitelisted } from '../src/backup/guard.js';
import { syncChannelArchive, exportChannelArchive } from '../src/backup/archive.js';

function makeTempEnv() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigame-backup-test-'));
	const db = openBotDb(path.join(dir, 'bot.db'));
	const configStore = createConfigStore(path.join(dir, 'config.json'));
	configStore.load();
	const store = createBackupStore({ dataDir: dir, db });
	return {
		dir,
		db,
		configStore,
		store,
		cleanup() {
			try { db.close(); } catch { /* ignore */ }
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
}

function makeCollection(items) {
	const m = new Map(items.map(i => [String(i.id), i]));
	m.first = () => items[0] ?? undefined;
	m.find = fn => items.find(fn);
	return m;
}

function makeMockGuild({
	id = '100000000000000001',
	name = 'SIGame — Официальный сервер',
	ownerId = '999000000000000001',
	features = ['COMMUNITY', 'AUTO_MODERATION'],
	premiumTier = 0,
	botHighestPos = 50,
	roles = [],
	channels = [],
	autoModRules = [],
	onboarding = null,
	emojis = [],
	stickers = [],
	soundboardSounds = [],
	bans = [],
	messagesByChannel = {},
} = {}) {
	const mutations = [];
	const deletedWebhooks = [];
	let seq = 1;
	const nextId = prefix => `${prefix}${String(seq++).padStart(16, '0')}`;

	const roleList = [...roles];
	const chList = [...channels];
	const amList = [...autoModRules];
	const emojiList = [...emojis];
	const stickerList = [...stickers];

	const guild = {
		id,
		name,
		ownerId,
		description: 'Официальный сервер SIGame',
		preferredLocale: 'ru',
		features,
		premiumTier,
		verificationLevel: 2,
		defaultMessageNotifications: 1,
		explicitContentFilter: 2,
		afkTimeout: 300,
		afkChannelId: null,
		systemChannelId: null,
		systemChannelFlags: 0,
		rulesChannelId: null,
		publicUpdatesChannelId: null,
		safetyAlertsChannelId: null,
		premiumProgressBarEnabled: true,
		vanityURLCode: null,
		memberCount: 6600,
		members: {
			me: {
				roles: { highest: { position: botHighestPos, rawPosition: botHighestPos } },
			},
		},
		edit: async data => {
			mutations.push({ op: 'guild.edit', data });
			if (data.name) guild.name = data.name;
			return guild;
		},
		roles: {
			get cache() { return makeCollection(roleList); },
			get everyone() { return roleList.find(r => String(r.id) === String(id)); },
			fetch: async () => makeCollection(roleList),
			create: async data => {
				mutations.push({ op: 'role.create', data });
				const r = {
					id: nextId('80'),
					...data,
					rawPosition: roleList.length,
					position: roleList.length,
					managed: false,
					edit: async patch => {
						mutations.push({ op: 'role.edit', id: r.id, patch });
						Object.assign(r, patch);
						return r;
					},
					delete: async () => { mutations.push({ op: 'role.delete', id: r.id }); },
				};
				roleList.push(r);
				return r;
			},
			setPositions: async pos => {
				mutations.push({ op: 'role.setPositions', pos });
			},
		},
		channels: {
			get cache() { return makeCollection(chList); },
			fetch: async cid => {
				if (cid) return chList.find(c => String(c.id) === String(cid)) ?? null;
				return makeCollection(chList);
			},
			create: async data => {
				mutations.push({ op: 'channel.create', data });
				const c = makeMockChannel({
					id: nextId('70'),
					...data,
					parentId: data.parent ?? null,
					permissionOverwrites: data.permissionOverwrites ?? [],
				}, mutations, deletedWebhooks);
				chList.push(c);
				return c;
			},
			setPositions: async pos => {
				mutations.push({ op: 'channel.setPositions', pos });
			},
		},
		autoModerationRules: {
			fetch: async () => makeCollection(amList),
			create: async data => {
				mutations.push({ op: 'automod.create', data });
				const r = { id: nextId('60'), ...data, edit: async p => { Object.assign(r, p); return r; } };
				amList.push(r);
				return r;
			},
		},
		fetchOnboarding: async () => onboarding,
		editOnboarding: async data => {
			mutations.push({ op: 'onboarding.edit', data });
			onboarding = data;
			return data;
		},
		fetchWelcomeScreen: async () => null,
		emojis: {
			get cache() { return makeCollection(emojiList); },
			fetch: async () => makeCollection(emojiList),
			create: async data => {
				mutations.push({ op: 'emoji.create', name: data.name });
				const e = { id: nextId('55'), name: data.name, animated: false };
				emojiList.push(e);
				return e;
			},
		},
		stickers: {
			get cache() { return makeCollection(stickerList); },
			fetch: async () => makeCollection(stickerList),
			create: async data => {
				if (data.name === 'fail_50035') {
					const err = new Error('Invalid Form Body (50035)');
					err.code = 50035;
					throw err;
				}
				mutations.push({ op: 'sticker.create', name: data.name });
				const s = { id: nextId('56'), ...data };
				stickerList.push(s);
				return s;
			},
		},
		soundboardSounds: {
			fetch: async () => makeCollection(soundboardSounds),
			create: async data => {
				mutations.push({ op: 'soundboard.create', name: data.name });
				return { soundId: nextId('57'), ...data };
			},
		},
		bans: {
			fetch: async () => makeCollection(bans.map(b => ({ id: b.userId, user: { id: b.userId, username: b.username }, reason: b.reason }))),
			create: async (uid, data) => {
				mutations.push({ op: 'ban.create', userId: uid, data });
			},
		},
		fetchWebhooks: async () => makeCollection([]),
		scheduledEvents: {
			fetch: async () => makeCollection([]),
			create: async data => {
				mutations.push({ op: 'event.create', data });
			},
		},
		_mutations: mutations,
		_deletedWebhooks: deletedWebhooks,
	};

	for (const ch of chList) {
		ch.guild = guild;
		if (!ch.messages && messagesByChannel[ch.id]) {
			const msgs = messagesByChannel[ch.id];
			ch.messages = {
				fetchPinned: async () => makeCollection(msgs.filter(m => m.pinned)),
				fetch: async () => makeCollection(msgs),
			};
		}
	}

	return guild;
}

function makeMockChannel(opts, mutations = [], deletedWebhooks = []) {
	const ch = {
		id: String(opts.id),
		type: Number(opts.type ?? 0),
		name: String(opts.name ?? 'ch'),
		parentId: opts.parentId ?? null,
		position: Number(opts.position ?? 0),
		rawPosition: Number(opts.position ?? 0),
		topic: opts.topic ?? null,
		nsfw: Boolean(opts.nsfw),
		rateLimitPerUser: Number(opts.rateLimitPerUser ?? 0),
		bitrate: opts.bitrate ?? null,
		userLimit: opts.userLimit ?? null,
		availableTags: opts.availableTags ?? [],
		permissionOverwrites: {
			cache: makeCollection((opts.permissionOverwrites ?? []).map(o => ({
				id: String(o.id),
				type: Number(o.type ?? 0),
				allow: { bitfield: BigInt(String(o.allow ?? '0')) },
				deny: { bitfield: BigInt(String(o.deny ?? '0')) },
			}))),
		},
		edit: async patch => {
			mutations.push({ op: 'channel.edit', id: ch.id, patch });
			Object.assign(ch, patch);
			return ch;
		},
		delete: async () => {
			mutations.push({ op: 'channel.delete', id: ch.id });
		},
		createWebhook: async ({ name }) => {
			const hookId = `wh_${ch.id}`;
			mutations.push({ op: 'webhook.create', channelId: ch.id, name });
			return {
				id: hookId,
				send: async payload => {
					mutations.push({ op: 'webhook.send', channelId: ch.id, payload });
					return {
						id: `sent_${Date.now()}_${Math.random()}`,
						pin: async () => { mutations.push({ op: 'message.pin', channelId: ch.id }); },
					};
				},
				delete: async () => {
					deletedWebhooks.push(hookId);
					mutations.push({ op: 'webhook.delete', hookId });
				},
			};
		},
	};
	return ch;
}

// -----------------------------------------------------------------------------
// Тест 1: CAS дедупликация + GC
// -----------------------------------------------------------------------------
test('Сценарий 1: CAS дедупликация blobs и сборка мусора GC', () => {
	const env = makeTempEnv();
	try {
		const emojiBuf = Buffer.from('\x89PNG\r\n\x1a\nsigame-emoji-binary');
		const blob1 = env.store.writeBlob(emojiBuf);
		const blob2 = env.store.writeBlob(emojiBuf);
		assert.equal(blob1.sha256, blob2.sha256);

		const makeManifest = id => ({
			schemaVersion: 1,
			id,
			createdAt: Date.now(),
			guild: { id: '100', name: 'Test', assets: {} },
			roles: [],
			channels: [],
			emojis: [{ id: 'e1', name: 'si', animated: false, roles: [], blob: { ...blob1, ext: 'png', mime: 'image/png' } }],
		});

		const b1 = env.store.saveBackup(makeManifest('bak_20270102_010000_aaaaaa'), { kind: 'manual' });
		const b2 = env.store.saveBackup(makeManifest('bak_20270102_020000_bbbbbb'), { kind: 'manual' });

		// На диске строго 1 файл blob на 2 снапшота
		assert.equal(env.store.getStorageStats().blobCount, 1);

		// Удаление 1-го снапшота НЕ должно удалять общий blob
		const del1 = env.store.deleteBackup(b1.id);
		assert.equal(del1.gc.removedCount, 0);
		assert.equal(env.store.hasBlob(blob1.sha256), true);

		// Удаление 2-го снапшота удаляет неиспользуемый blob с диска
		const del2 = env.store.deleteBackup(b2.id);
		assert.equal(del2.gc.removedCount, 1);
		assert.equal(env.store.hasBlob(blob1.sha256), false);
	} finally {
		env.cleanup();
	}
});

// -----------------------------------------------------------------------------
// Тест 2: GFS-ротация + защита pinned
// -----------------------------------------------------------------------------
test('Сценарий 2: GFS-ротация авто-снапшотов и неприкосновенность pinned', () => {
	const env = makeTempEnv();
	try {
		const baseTs = Date.UTC(2027, 0, 1, 4, 0, 0);
		// Создаём 25 ежедневных авто-снапшотов + 1 очень старый закреплённый
		const pinnedBak = env.store.saveBackup({
			schemaVersion: 1,
			id: 'bak_20260101_040000_pinned',
			createdAt: Date.UTC(2026, 0, 1, 4, 0, 0),
			guild: { id: '100', name: 'Test', assets: {} },
			roles: [],
			channels: [],
		}, { kind: 'auto', pinned: true, label: 'Эталон' });

		for (let i = 0; i < 25; i++) {
			const ts = baseTs - i * 86_400_000;
			env.store.saveBackup({
				schemaVersion: 1,
				id: `bak_auto_${String(i).padStart(2, '0')}_test00`,
				createdAt: ts,
				guild: { id: '100', name: 'Test', assets: {} },
				roles: [],
				channels: [],
			}, { kind: 'auto', pinned: false });
		}

		const res = env.store.pruneBackups({
			guildId: '100',
			retentionDaily: 7,
			retentionWeekly: 4,
			retentionMonthly: 3,
			maxStorageMB: 500,
		});

		const remaining = env.db.listServerBackups({ guildId: '100' });
		assert.ok(remaining.some(b => b.id === pinnedBak.id), 'Закреплённый снапшот обязан сохраниться');
		assert.ok(res.deletedIds.length >= 10, `Ожидалось удаление лишних авто-снапшотов, удалено: ${res.deletedIds.length}`);
		assert.ok(remaining.length <= 15, `Должно остаться <= 15 снапшотов (7d+4w+3m+1pin), осталось: ${remaining.length}`);
	} finally {
		env.cleanup();
	}
});

// -----------------------------------------------------------------------------
// Тест 3: Экспорт / Импорт .tar.gz + проверка целостности SHA-256
// -----------------------------------------------------------------------------
test('Сценарий 3: Круговой экспорт/импорт .tar.gz и отказ при битом SHA-256', () => {
	const env1 = makeTempEnv();
	const env2 = makeTempEnv();
	try {
		const raw = Buffer.from('\x89PNG\r\n\x1a\nicon-content-123');
		const blob = env1.store.writeBlob(raw);
		const saved = env1.store.saveBackup({
			schemaVersion: 1,
			id: 'bak_20270102_030000_export',
			createdAt: Date.now(),
			guild: { id: '100', name: 'SIGame', assets: { icon: { ...blob, ext: 'png', mime: 'image/png' } } },
			roles: [{ id: '100', name: '@everyone', isEveryone: true, permissions: '0', position: 0 }],
			channels: [],
		}, { kind: 'manual', label: 'Портативный' });

		const archive = env1.store.exportBackupArchiveBuffer(saved.id);
		const imported = env2.store.importBackupArchive(archive, { createdBy: 'test' });
		assert.equal(imported.kind, 'imported');
		assert.equal(env2.store.hasBlob(blob.sha256), true);
		assert.deepEqual(env2.store.readBlob(blob.sha256), raw);

		// Портим 1 байт внутри blob в tar и проверяем, что импорт отвергнет архив
		const entries = unpackTarBuffer(zlib.gunzipSync(archive));
		const tampered = entries.map(e => (
			e.name === `blobs/${blob.sha256}`
				? { ...e, data: Buffer.from('CORRUPTED_BYTES') }
				: e
		));
		const badArchive = zlib.gzipSync(packTarBuffer(tampered));
		assert.throws(
			() => env2.store.importBackupArchive(badArchive),
			/SHA-256/i,
		);
	} finally {
		env1.cleanup();
		env2.cleanup();
	}
});

// -----------------------------------------------------------------------------
// Тесты 4 и 5: Фильтрация TempVoice и маскировка секретов вебхуков
// -----------------------------------------------------------------------------
test('Сценарии 4–5: Фильтрация TempVoice (стабильный structureHash) и маскировка webhook URL', async () => {
	const env = makeTempEnv();
	try {
		const secretUrl = 'https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz1234567890';
		assert.equal(
			maskWebhookUrls(`Токен: ${secretUrl} конец`),
			'Токен: https://discord.com/api/webhooks/123456789012345678/[REDACTED] конец',
		);

		const rulesCh = makeMockChannel({ id: '300000000000000010', type: 0, name: 'правила', position: 0 });
		const tempCat = makeMockChannel({ id: '300000000000000099', type: 4, name: 'TempVoice', position: 1 });
		const tempRoom = makeMockChannel({ id: '300000000000000100', type: 2, name: 'Комната Vasya', parentId: '300000000000000099', position: 0 });

		const guildWithTemp = makeMockGuild({
			channels: [rulesCh, tempCat, tempRoom],
			messagesByChannel: {
				'300000000000000010': [
					{
						id: '9001',
						createdTimestamp: 1790000000000,
						pinned: true,
						author: { id: 'u1', username: 'Admin', bot: false },
						content: `Не светите ${secretUrl}`,
						embeds: [{ title: 'Инфо', description: secretUrl }],
						components: [],
						attachments: makeCollection([]),
					},
				],
			},
		});

		const guildWithoutTemp = makeMockGuild({
			channels: [rulesCh],
			messagesByChannel: { '300000000000000010': [] },
		});

		const cfg = normalizeConfig({
			...loadDefaultConfig(),
			backup: {
				excludeCategoryIds: ['300000000000000099'],
				infoChannelIds: ['300000000000000010'],
			},
		});

		const cap1 = await captureGuildSnapshot({ guild: guildWithTemp, config: cfg, store: env.store });
		const cap2 = await captureGuildSnapshot({ guild: guildWithoutTemp, config: cfg, store: env.store });

		assert.equal(cap1.excludedChannelsCount, 2);
		assert.equal(cap1.manifest.channels.length, 1);
		assert.equal(cap1.manifest.structureHash, cap2.manifest.structureHash);

		const savedMsg = cap1.manifest.messages['300000000000000010'].items[0];
		assert.ok(!savedMsg.content.includes('AbCdEfGhIjKlMnOpQrStUvWxYz'), 'Секретный токен вебхука должен быть замаскирован');
		assert.ok(savedMsg.content.includes('[REDACTED]'));
		assert.ok(savedMsg.embeds[0].description.includes('[REDACTED]'));
	} finally {
		env.cleanup();
	}
});

// -----------------------------------------------------------------------------
// Тесты 6 и 7: 14 пар одноимённых ролей + перемаппинг AutoMod regex и config.json
// -----------------------------------------------------------------------------
test('Сценарии 6–7: 14 пар одноимённых ролей (real vs proxy), ремап AutoMod regex и config.json', async () => {
	const env = makeTempEnv();
	try {
		const realId = '500000000000000001';
		const proxyId = '500000000000000002';
		const bypassId = '500000000000000099';
		const searchChId = '300000000000000001';

		const srcCfg = normalizeConfig({
			...loadDefaultConfig(),
			guildId: '100000000000000001',
			bypassRoleIds: [bypassId],
			channels: [{ id: searchChId, name: 'поиск-игроков', enabled: true, requireVoice: true, useVoiceCooldown: true }],
			roles: [{ name: 'Солянка', kind: 'game', realRoleId: realId, proxyRoleId: proxyId, cooldownMin: 20, enabled: true }],
			automod: { ruleId: '600000000000000001', ruleName: 'SIGame Ping Guard', customMessage: 'Нельзя' },
		});

		const srcGuild = makeMockGuild({
			id: '100000000000000001',
			roles: [
				{ id: '100000000000000001', name: '@everyone', color: 0, hoist: false, mentionable: false, permissions: { bitfield: 0n }, rawPosition: 0, managed: false },
				{ id: realId, name: 'Солянка', color: 0x3498db, hoist: false, mentionable: false, permissions: { bitfield: 0n }, rawPosition: 2, managed: false },
				{ id: proxyId, name: 'Солянка', color: 0x3498db, hoist: false, mentionable: true, permissions: { bitfield: 0n }, rawPosition: 3, managed: false },
				{ id: bypassId, name: 'Модератор', color: 0xe74c3c, hoist: true, mentionable: false, permissions: { bitfield: 8n }, rawPosition: 10, managed: false },
			],
			channels: [makeMockChannel({ id: searchChId, type: 0, name: 'поиск-игроков', position: 0 })],
			autoModRules: [{
				id: '600000000000000001',
				name: 'SIGame Ping Guard',
				eventType: 1,
				triggerType: 1,
				triggerMetadata: { regexPatterns: [`<@&(?:${realId}|${proxyId})>`] },
				actions: [{ type: 1, metadata: { customMessage: 'Нельзя' } }],
				enabled: true,
				exemptRoles: [bypassId],
				exemptChannels: [searchChId],
			}],
			onboarding: {
				enabled: true,
				mode: 0,
				defaultChannels: [searchChId],
				prompts: [{
					id: 'p1',
					title: 'Выберите паки',
					singleSelect: false,
					required: false,
					inOnboarding: true,
					options: [{ id: 'o1', title: 'Солянка', roles: [realId], channels: [] }],
				}],
			},
		});

		const { manifest } = await captureGuildSnapshot({ guild: srcGuild, config: srcCfg, store: env.store });
		const snapReal = manifest.roles.find(r => r.id === realId);
		const snapProxy = manifest.roles.find(r => r.id === proxyId);
		assert.equal(snapReal.botRoleKind, 'real');
		assert.equal(snapProxy.botRoleKind, 'proxy');

		// Клонируем на чистый тестовый сервер с другими ID
		const dstGuild = makeMockGuild({
			id: '200000000000000002',
			name: 'SIGame Staging',
			roles: [{ id: '200000000000000002', name: '@everyone', color: 0, hoist: false, mentionable: false, permissions: { bitfield: 0n }, rawPosition: 0, managed: false }],
		});

		const result = await executeRestore({
			manifest,
			targetGuild: dstGuild,
			store: env.store,
			currentConfig: srcCfg,
			options: { mode: 'clone', targetGuildId: dstGuild.id, skipPreRestoreSnapshot: true },
			pacing: { rolePosMs: 0, emojiMs: 0, stickerMs: 0, soundMs: 0, webhookMsgMs: 0, banMs: 0 },
		});

		const newRealId = result.idMap.roles[realId];
		const newProxyId = result.idMap.roles[proxyId];
		const newBypassId = result.idMap.roles[bypassId];
		const newSearchChId = result.idMap.channels[searchChId];

		assert.ok(newRealId && newProxyId && newRealId !== newProxyId, 'Обе одноимённые роли должны создаться раздельно');

		// AutoMod должен получить перемапленные ID в regexPatterns и exempt
		const amCreate = dstGuild._mutations.find(m => m.op === 'automod.create');
		assert.ok(amCreate, 'AutoMod правило должно быть создано');
		assert.equal(amCreate.data.triggerMetadata.regexPatterns[0], `<@&(?:${newRealId}|${newProxyId})>`);
		assert.deepEqual(amCreate.data.exemptRoles, [newBypassId]);
		assert.deepEqual(amCreate.data.exemptChannels, [newSearchChId]);

		// Onboarding обязан привязаться строго к newRealId (а не к proxy!)
		const obEdit = dstGuild._mutations.find(m => m.op === 'onboarding.edit');
		assert.ok(obEdit, 'Onboarding должен быть восстановлен');
		assert.deepEqual(obEdit.data.prompts[0].options[0].roles, [newRealId]);

		// remappedBotConfig обязан получить новые ID
		assert.equal(result.remappedBotConfig.guildId, dstGuild.id);
		assert.equal(result.remappedBotConfig.roles[0].realRoleId, newRealId);
		assert.equal(result.remappedBotConfig.roles[0].proxyRoleId, newProxyId);
		assert.equal(result.remappedBotConfig.channels[0].id, newSearchChId);

		// Проверка чистых хелперов напрямую
		const rx = remapAutoModRegexPatterns([`<@&(?:${realId}|${proxyId})>`], new Map([[realId, '111111111111111111'], [proxyId, '222222222222222222']]));
		assert.equal(rx[0], '<@&(?:111111111111111111|222222222222222222)>');
		const remapped = remapBotConfig(srcCfg, {
			targetGuildId: '200000000000000002',
			roleIdMap: new Map([[realId, '111111111111111111'], [proxyId, '222222222222222222']]),
			channelIdMap: new Map([[searchChId, '333333333333333333']]),
		});
		assert.equal(remapped.roles[0].realRoleId, '111111111111111111');
	} finally {
		env.cleanup();
	}
});

// -----------------------------------------------------------------------------
// Тест 8: Diff-движок
// -----------------------------------------------------------------------------
test('Сценарий 8: Diff-движок ловит каналы, 1 бит overwrites, mentionable на роли и AutoMod', () => {
	const base = {
		id: 'bak_1',
		guild: { id: '1', name: 'SIGame' },
		roles: [
			{ id: 'r1', name: 'Солянка', mentionable: false, permissions: '0', position: 1, botRoleKind: 'real' },
		],
		channels: [
			{ id: 'c1', type: 0, name: 'правила', permissionOverwrites: [{ id: '1', type: 0, allow: '0', deny: '2048' }] },
			{ id: 'c2', type: 0, name: 'удалённый', permissionOverwrites: [] },
		],
		autoModRules: [
			{ id: 'a1', name: 'Guard', enabled: true, triggerMetadata: { regexPatterns: ['a'] }, actions: [], exemptRoles: [], exemptChannels: [] },
		],
	};

	const target = {
		id: 'live',
		guild: { id: '1', name: 'SIGame' },
		roles: [
			{ id: 'r1', name: 'Солянка', mentionable: true, permissions: '0', position: 1, botRoleKind: 'real' },
		],
		channels: [
			{ id: 'c1', type: 0, name: 'правила', permissionOverwrites: [{ id: '1', type: 0, allow: '0', deny: '2049' }] },
			{ id: 'c3', type: 0, name: 'новый', permissionOverwrites: [] },
		],
		autoModRules: [
			{ id: 'a1', name: 'Guard', enabled: false, triggerMetadata: { regexPatterns: ['a'] }, actions: [], exemptRoles: [], exemptChannels: [] },
		],
	};

	const diff = diffSnapshots(base, target);
	assert.equal(diff.hasChanges, true);
	assert.equal(diff.roles.modified.length, 1);
	assert.equal(diff.roles.modified[0].changes[0].field, 'mentionable');
	assert.equal(diff.channels.added.length, 1);
	assert.equal(diff.channels.removed.length, 1);
	assert.equal(diff.channels.modified.length, 1);
	assert.equal(diff.channels.modified[0].changes[0].field, 'permissionOverwrites');
	assert.equal(diff.autoModRules.modified.length, 1);
	assert.equal(diff.autoModRules.modified[0].changes[0].field, 'enabled');
});

// -----------------------------------------------------------------------------
// Тест 9: dry_run без единой мутации + preflight-предупреждения
// -----------------------------------------------------------------------------
test('Сценарий 9: dry_run делает 0 мутаций и предупреждает про иерархию, non-Community и bitrate', async () => {
	const env = makeTempEnv();
	try {
		const manifest = {
			schemaVersion: 1,
			id: 'bak_dry',
			guild: { id: '100', name: 'SIGame', premiumTier: 2, features: ['COMMUNITY'], assets: {} },
			roles: [
				{ id: '100', name: '@everyone', isEveryone: true, permissions: '0', position: 0 },
				{ id: 'r_high', name: 'Владелец', color: 0, hoist: false, mentionable: false, permissions: '8', position: 90, managed: false },
			],
			channels: [
				{ id: 'c_forum', type: 15, name: 'форум', position: 0, permissionOverwrites: [] },
				{ id: 'c_voice', type: 2, name: 'войс-hd', bitrate: 256_000, position: 1, permissionOverwrites: [] },
			],
			onboarding: { enabled: true, mode: 0, defaultChannelIds: [], prompts: [] },
			bans: [{ userId: 'u_bad', username: 'bad', reason: 'spam' }],
		};

		const targetGuild = makeMockGuild({
			id: '100',
			name: 'SIGame',
			features: [], // non-Community!
			premiumTier: 0, // Tier 0 -> max bitrate 96k
			botHighestPos: 27,
			roles: [
				{ id: '100', name: '@everyone', permissions: { bitfield: 0n }, rawPosition: 0, managed: false },
				{ id: 'r_high', name: 'Владелец', permissions: { bitfield: 8n }, rawPosition: 90, managed: false },
			],
		});

		const res = await executeRestore({
			manifest,
			targetGuild,
			store: env.store,
			options: { mode: 'dry_run' },
		});

		assert.equal(targetGuild._mutations.length, 0, 'dry_run не смеет вызывать мутации Discord');
		assert.ok(res.warnings.some(w => /COMMUNITY/i.test(w)));
		assert.ok(res.warnings.some(w => /не ниже роли бота/i.test(w)));
		assert.ok(res.warnings.some(w => /bitrate/i.test(w)));
		assert.ok(res.toSkip.some(s => s.kind === 'bans'), 'Баны должны быть пропущены по умолчанию');
	} finally {
		env.cleanup();
	}
});

// -----------------------------------------------------------------------------
// Тест 10: selective (точечный undelete ровно 1 канала с правами и закрепами)
// -----------------------------------------------------------------------------
test('Сценарий 10: selective undelete восстанавливает ровно 1 удалённый канал с закрепами', async () => {
	const env = makeTempEnv();
	try {
		const keptCh = makeMockChannel({ id: 'c_keep', type: 0, name: 'общий-чат', position: 0 });
		const manifest = {
			schemaVersion: 1,
			id: 'bak_sel',
			guild: { id: '100', name: 'SIGame', features: ['COMMUNITY'], assets: {} },
			roles: [
				{ id: '100', name: '@everyone', isEveryone: true, permissions: '0', position: 0 },
				{ id: 'r_other', name: 'Другая роль', permissions: '0', position: 1 },
			],
			channels: [
				{ id: 'c_keep', type: 0, name: 'общий-чат', position: 0, permissionOverwrites: [] },
				{
					id: 'c_deleted',
					type: 0,
					name: 'правила',
					topic: 'Главные правила',
					position: 1,
					permissionOverwrites: [{ id: '100', type: 0, allow: '0', deny: '2048' }],
				},
			],
			messages: {
				c_deleted: {
					scope: 'pins_only',
					items: [{
						id: 'm1',
						createdTimestamp: 1790000000000,
						pinned: true,
						author: { id: 'u1', name: 'Admin' },
						content: 'Правило №1: уважение',
						embeds: [],
						attachments: [],
					}],
					threads: [],
				},
			},
		};

		const targetGuild = makeMockGuild({
			id: '100',
			name: 'SIGame',
			roles: [{ id: '100', name: '@everyone', permissions: { bitfield: 0n }, rawPosition: 0 }],
			channels: [keptCh],
		});

		const res = await executeRestore({
			manifest,
			targetGuild,
			store: env.store,
			options: {
				mode: 'selective',
				selection: { channelIds: ['c_deleted'], roleIds: [], sections: [] },
				skipPreRestoreSnapshot: true,
			},
			pacing: { rolePosMs: 0, emojiMs: 0, stickerMs: 0, soundMs: 0, webhookMsgMs: 0, banMs: 0 },
		});

		assert.equal(res.createdCounts.channels, 1);
		assert.equal(res.createdCounts.roles, 0, 'Невыбранные роли не должны создаваться');
		assert.equal(res.createdCounts.messages, 1);
		assert.ok(targetGuild._mutations.some(m => m.op === 'message.pin'), 'Закреп должен быть закреплён');
		assert.equal(targetGuild._deletedWebhooks.length, 1, 'Временный вебхук должен быть удалён');
	} finally {
		env.cleanup();
	}
});

// -----------------------------------------------------------------------------
// Тест 11: Устойчивость к 50035 на стикере + отмена через AbortSignal с очисткой вебхука
// -----------------------------------------------------------------------------
test('Сценарий 11: 50035 на стикере идёт в warnings, а AbortSignal чисто удаляет временный вебхук', async () => {
	const env = makeTempEnv();
	try {
		const blob = env.store.writeBlob(Buffer.from('png-data'));
		const manifest = {
			schemaVersion: 1,
			id: 'bak_err',
			guild: { id: '100', name: 'SIGame', features: ['COMMUNITY'], assets: {} },
			roles: [{ id: '100', name: '@everyone', isEveryone: true, permissions: '0', position: 0 }],
			channels: [{ id: 'c1', type: 0, name: 'инфо', position: 0, permissionOverwrites: [] }],
			stickers: [
				{ id: 's_lottie', name: 'lottie_s', formatType: 3, blob: { ...blob, ext: 'json', mime: 'application/json' } },
				{ id: 's_bad', name: 'fail_50035', formatType: 1, tags: 'smile', blob: { ...blob, ext: 'png', mime: 'image/png' } },
			],
			messages: {
				c1: {
					scope: 'info_full',
					items: [
						{ id: 'm1', createdTimestamp: 1790000000000, pinned: false, author: { name: 'A' }, content: 'msg 1', embeds: [], attachments: [] },
						{ id: 'm2', createdTimestamp: 1790000001000, pinned: false, author: { name: 'A' }, content: 'msg 2', embeds: [], attachments: [] },
					],
					threads: [],
				},
			},
		};

		// 11a: Ошибка 50035 и Lottie не валят восстановление
		const g1 = makeMockGuild({
			id: '100',
			name: 'SIGame',
			roles: [{ id: '100', name: '@everyone', permissions: { bitfield: 0n }, rawPosition: 0 }],
		});
		const res1 = await executeRestore({
			manifest,
			targetGuild: g1,
			store: env.store,
			options: { mode: 'repair', skipPreRestoreSnapshot: true },
			pacing: { rolePosMs: 0, emojiMs: 0, stickerMs: 0, soundMs: 0, webhookMsgMs: 0, banMs: 0 },
		});
		assert.ok(res1.warnings.some(w => w.includes('Lottie')));
		assert.ok(res1.warnings.some(w => w.includes('50035')));
		assert.equal(res1.createdCounts.messages, 2);

		// 11b: Отмена во время отправки сообщений через вебхук обязана удалить временный вебхук в finally
		const g2 = makeMockGuild({
			id: '100',
			name: 'SIGame',
			roles: [{ id: '100', name: '@everyone', permissions: { bitfield: 0n }, rawPosition: 0 }],
		});
		const ac = new AbortController();
		const origCreate = g2.channels.create;
		g2.channels.create = async data => {
			const ch = await origCreate(data);
			const origWh = ch.createWebhook;
			ch.createWebhook = async opts => {
				const wh = await origWh(opts);
				const origSend = wh.send;
				wh.send = async p => {
					const r = await origSend(p);
					ac.abort(new Error('Отменено'));
					return r;
				};
				return wh;
			};
			return ch;
		};

		await assert.rejects(
			() => executeRestore({
				manifest,
				targetGuild: g2,
				store: env.store,
				options: { mode: 'repair', skipPreRestoreSnapshot: true },
				signal: ac.signal,
				pacing: { rolePosMs: 0, emojiMs: 0, stickerMs: 0, soundMs: 0, webhookMsgMs: 10, banMs: 0 },
			}),
			err => err.name === 'AbortError',
		);
		assert.equal(g2._deletedWebhooks.length, 1, 'Временный вебхук обязан удалиться при AbortSignal');
	} finally {
		env.cleanup();
	}
});

// -----------------------------------------------------------------------------
// Тест 12: Строгие права доступа (/backup только ownerId + подтверждение имени сервера)
// -----------------------------------------------------------------------------
test('Сценарий 12: Обычный модератор получает отказ на /backup; владелец проходит только с подтверждением', async () => {
	const env = makeTempEnv();
	try {
		const guild = makeMockGuild({
			id: '100000000000000001',
			name: 'SIGame Official',
			ownerId: '999000000000000001',
			roles: [{ id: '100000000000000001', name: '@everyone', permissions: { bitfield: 0n }, rawPosition: 0 }],
		});

		env.configStore.save({
			...env.configStore.get(),
			guildId: guild.id,
			bypassRoleIds: ['777000000000000001'],
		});

		const manager = createBackupManager({
			dataDir: env.dir,
			db: env.db,
			configStore: env.configStore,
			getClient: () => ({ guilds: { cache: makeCollection([guild]) } }),
			getGuild: () => guild,
			pacing: { rolePosMs: 0, emojiMs: 0, stickerMs: 0, soundMs: 0, webhookMsgMs: 0, banMs: 0 },
		});

		// Модератор с bypassRoleIds и ManageMessages НЕ является владельцем бэкапов
		assert.equal(isBackupOwner('888000000000000002', guild, env.configStore.get()), false);
		assert.equal(isBackupOwner('999000000000000001', guild, env.configStore.get()), true);

		const modReplies = [];
		const handledMod = await manager.handleInteraction({
			isChatInputCommand: () => true,
			commandName: 'backup',
			guild,
			user: { id: '888000000000000002' },
			member: { roles: { cache: makeCollection([{ id: '777000000000000001' }]) } },
			memberPermissions: { has: () => true },
			options: { getSubcommand: () => 'restore' },
			reply: async payload => { modReplies.push(payload); },
		});
		assert.equal(handledMod, true);
		assert.equal(modReplies.length, 1);
		assert.equal(modReplies[0].flags, 64, 'Ответ обязан быть EPHEMERAL');
		assert.match(modReplies[0].content, /только владельцу сервера/i);

		// Создаём снапшот от имени владельца
		const { promise: createP } = manager.startCreateJob({ guildId: guild.id, createdBy: guild.ownerId });
		const createdJob = await createP;
		assert.equal(createdJob.status, 'done');
		const bakId = createdJob.result.backupId;

		// Попытка запустить repair без точного confirmGuildName обязана отклоняться
		assert.throws(
			() => manager.startRestoreJob(bakId, { mode: 'repair', targetGuildId: guild.id, confirmGuildName: 'Не то имя' }),
			/точное название целевого сервера/i,
		);

		// С точным confirmGuildName восстановление запускается и завершается успешно
		const { promise: restoreP } = manager.startRestoreJob(bakId, {
			mode: 'repair',
			targetGuildId: guild.id,
			confirmGuildName: 'SIGame Official',
		});
		const restoredJob = await restoreP;
		assert.equal(restoredJob.status, 'done');
		assert.ok(restoredJob.result.preRestoreBackupId, 'Обязан создаться страховочный pre_restore снапшот');
		assert.ok(computeStructureHash(env.store.loadManifest(bakId)).startsWith('sha256:'));
	} finally {
		env.cleanup();
	}
});

// -----------------------------------------------------------------------------
// Тест 13 (Этап 3): Ежедневный тихий конфиг-дрифт отчёт и дедупликация
// -----------------------------------------------------------------------------
test('Сценарий 13 (Этап 3): Конфиг-дрифт отчёт находит изменения, шлёт embed с кнопкой и логирует событие', async () => {
	const env = makeTempEnv();
	try {
		const reportMessages = [];
		const staffCh = makeMockChannel({ id: '300000000000000099', type: 0, name: 'чат-стаффа' });
		staffCh.send = async payload => {
			reportMessages.push(payload);
			return { id: `rep_${reportMessages.length}` };
		};
		const mainCh = makeMockChannel({ id: '300000000000000010', type: 0, name: 'общий' });

		const guild = makeMockGuild({
			id: '100000000000000001',
			name: 'SIGame Official',
			ownerId: '999000000000000001',
			roles: [{ id: '100000000000000001', name: '@everyone', permissions: { bitfield: 0n }, rawPosition: 0 }],
			channels: [staffCh, mainCh],
		});

		env.configStore.save({
			...env.configStore.get(),
			guildId: guild.id,
			backup: {
				...env.configStore.get().backup,
				enabled: true,
				guard: {
					enabled: true,
					driftReportEnabled: true,
					driftReportChannelId: staffCh.id,
					antiNukeEnabled: false,
					trustedUserIds: [],
				},
			},
		});

		const manager = createBackupManager({
			dataDir: env.dir,
			db: env.db,
			configStore: env.configStore,
			getClient: () => ({ guilds: { cache: makeCollection([guild]) } }),
			getGuild: () => guild,
		});
		const guard = createBackupGuard({
			db: env.db,
			configStore: env.configStore,
			getClient: () => ({ user: { id: 'bot_1' }, guilds: { cache: makeCollection([guild]) } }),
			getGuild: () => guild,
			backupManager: manager,
		});
		manager.setGuard(guard);

		// 1. Делаем базовый снапшот
		const { promise: createP } = manager.startCreateJob({ guildId: guild.id, createdBy: 'test' });
		await createP;

		// 2. Пока изменений нет — дрифт-отчёт не шумит
		const check1 = await guard.runDriftCheck({ force: false });
		assert.equal(check1.hasChanges, false);
		assert.equal(reportMessages.length, 0);

		// 3. Добавляем новый канал на живом сервере -> дрифт обязан сработать
		await guild.channels.create({ name: 'левый-канал', type: 0 });

		const check2 = await guard.runDriftCheck({ force: false });
		assert.equal(check2.hasChanges, true);
		assert.equal(reportMessages.length, 1);
		assert.ok(reportMessages[0].embeds?.[0]?.title.includes('Дрифт'));
		assert.ok(reportMessages[0].components?.[0]?.components?.some(c => c.custom_id.startsWith('bak:dry:')));

		// 4. Повторный автоматический тик в тот же день не спамит
		const check3 = await guard.runDriftCheck({ force: false });
		assert.equal(check3.skipped, 'already_reported_today');
		assert.equal(reportMessages.length, 1);

		const status = guard.getStatus({ guildId: guild.id });
		assert.equal(status.events.length, 1);
		assert.equal(status.events[0].eventType, 'drift_report');
	} finally {
		env.cleanup();
	}
});

// -----------------------------------------------------------------------------
// Тест 14 (Этап 3): Anti-Nuke tripwire (белый список, снятие ролей, кик взломанного бота)
// -----------------------------------------------------------------------------
test('Сценарий 14 (Этап 3): Anti-Nuke игнорирует белый список, разоружает нарушителя и кикает взломанного бота', async () => {
	const env = makeTempEnv();
	try {
		const alerts = [];
		const staffCh = makeMockChannel({ id: '300000000000000099', type: 0, name: 'чат-стаффа' });
		staffCh.send = async payload => { alerts.push(payload); return { id: `al_${alerts.length}` }; };

		const guild = makeMockGuild({
			id: '100000000000000001',
			name: 'SIGame Official',
			ownerId: '999000000000000001',
			botHighestPos: 30,
			roles: [{ id: '100000000000000001', name: '@everyone', permissions: { bitfield: 0n }, rawPosition: 0 }],
			channels: [staffCh],
		});

		const strippedRoles = [];
		const kickedBots = [];
		const membersMap = new Map([
			['555000000000000001', {
				id: '555000000000000001',
				user: { id: '555000000000000001', username: 'rogue_mod', bot: false },
				roles: {
					highest: { position: 15 },
					cache: makeCollection([
						{ id: guild.id, name: '@everyone', managed: false, position: 0 },
						{ id: 'r_mod', name: 'Модератор', managed: false, position: 15 },
						{ id: 'r_boost', name: 'Booster', managed: true, position: 5 },
					]),
					set: async keep => { strippedRoles.push({ uid: '555000000000000001', keep }); },
				},
			}],
			['666000000000000002', {
				id: '666000000000000002',
				user: { id: '666000000000000002', username: 'hacked_bot', bot: true },
				roles: {
					highest: { position: 20 },
					cache: makeCollection([
						{ id: guild.id, name: '@everyone', managed: false, position: 0 },
						{ id: 'r_bot_managed', name: 'HackedBot', managed: true, position: 20 },
					]),
					set: async keep => { strippedRoles.push({ uid: '666000000000000002', keep }); },
				},
				kick: async reason => { kickedBots.push({ uid: '666000000000000002', reason }); },
			}],
		]);
		guild.members.fetch = async uid => membersMap.get(String(uid)) ?? null;
		guild.members.cache = makeCollection([...membersMap.values()]);

		let now = 1798862400000;
		let nextAuditExecutor = null;
		guild.fetchAuditLogs = async () => ({
			entries: makeCollection(nextAuditExecutor ? [{
				id: 'aud_1',
				targetId: nextAuditExecutor.targetId,
				executorId: nextAuditExecutor.id,
				executor: { id: nextAuditExecutor.id, tag: nextAuditExecutor.tag },
				createdTimestamp: now,
			}] : []),
		});

		env.configStore.save({
			...env.configStore.get(),
			guildId: guild.id,
			backup: {
				...env.configStore.get().backup,
				enabled: true,
				guard: {
					enabled: true,
					driftReportEnabled: true,
					driftReportChannelId: staffCh.id,
					antiNukeEnabled: true,
					windowSec: 30,
					maxChannelDeletes: 3,
					maxRoleDeletes: 3,
					maxBans: 5,
					kickCompromisedBots: true,
					trustedUserIds: ['444000000000000001'],
				},
			},
		});

		const manager = createBackupManager({
			dataDir: env.dir,
			db: env.db,
			configStore: env.configStore,
			getClient: () => ({ user: { id: 'bot_1' }, guilds: { cache: makeCollection([guild]) } }),
			getGuild: () => guild,
		});
		const { promise: bakP } = manager.startCreateJob({ guildId: guild.id, createdBy: 'test' });
		const bakJob = await bakP;

		const guard = createBackupGuard({
			db: env.db,
			configStore: env.configStore,
			getClient: () => ({ user: { id: 'bot_1' }, guilds: { cache: makeCollection([guild]) } }),
			getGuild: () => guild,
			backupManager: manager,
			nowFn: () => now,
		});

		assert.equal(isGuardWhitelisted('444000000000000001', guild, env.configStore.get(), 'bot_1'), true);
		assert.equal(isGuardWhitelisted('555000000000000001', guild, env.configStore.get(), 'bot_1'), false);

		// 14a: Доверенный пользователь удаляет 4 канала — Anti-Nuke его не трогает
		for (let i = 1; i <= 4; i++) {
			nextAuditExecutor = { id: '444000000000000001', tag: 'trusted_admin', targetId: `tc_${i}` };
			const r = await guard.handleChannelDelete({ id: `tc_${i}`, name: `ch-${i}`, guild });
			assert.equal(r.ignored, true);
			assert.equal(r.reason, 'whitelisted');
		}
		assert.equal(alerts.length, 0);

		// 14b: Взломанный модератор удаляет 3 канала за 10 с -> снятие ролей + алерт с кнопкой плана восстановления
		for (let i = 1; i <= 3; i++) {
			now += 2000;
			nextAuditExecutor = { id: '555000000000000001', tag: 'rogue_mod', targetId: `rc_${i}` };
			const r = await guard.handleChannelDelete({ id: `rc_${i}`, name: `bad-${i}`, guild });
			if (i < 3) {
				assert.equal(r.triggered, false);
			} else {
				assert.equal(r.triggered, true);
				assert.equal(r.mitigated, true);
				assert.equal(r.latestBackupId, bakJob.result.backupId);
			}
		}
		assert.equal(strippedRoles.length, 1);
		assert.ok(!strippedRoles[0].keep.includes('r_mod'), 'Опасная роль Модератор обязана быть снята');
		assert.ok(strippedRoles[0].keep.includes('r_boost'), 'Managed-роль Booster сохраняется в set()');
		assert.equal(alerts.length, 1);
		assert.ok(alerts[0].components?.[0]?.components?.[0]?.custom_id === `bak:dry:${bakJob.result.backupId}`);

		// 14c: Взломанный чужой бот удаляет 3 роли -> бот кикается
		for (let i = 1; i <= 3; i++) {
			now += 2000;
			nextAuditExecutor = { id: '666000000000000002', tag: 'hacked_bot#0001', targetId: `rr_${i}` };
			const r = await guard.handleRoleDelete({ id: `rr_${i}`, name: `role-${i}`, guild });
			if (i === 3) {
				assert.equal(r.triggered, true);
				assert.equal(r.mitigated, true);
			}
		}
		assert.equal(kickedBots.length, 1);
		assert.equal(kickedBots[0].uid, '666000000000000002');
	} finally {
		env.cleanup();
	}
});

// -----------------------------------------------------------------------------
// Тест 15 (Этап 4): Инкрементальный архив каналов (докачка after + экспорт HTML/JSON)
// -----------------------------------------------------------------------------
test('Сценарий 15 (Этап 4): Инкрементальный архив каналов докачивает только новые сообщения и экспортирует HTML/JSON', async () => {
	const env = makeTempEnv();
	try {
		const storedMsgs = [
			{
				id: '100000000000000001',
				createdTimestamp: 1790000001000,
				pinned: true,
				author: { id: 'u1', username: 'Mod1', bot: false },
				content: 'Первое сообщение <script>alert(1)</script> https://discord.com/api/webhooks/123456789012345678/SUPER_SECRET_TOKEN_XYZ',
				embeds: [],
				attachments: makeCollection([]),
			},
			{
				id: '100000000000000002',
				createdTimestamp: 1790000002000,
				pinned: false,
				author: { id: 'u2', username: 'Mod2', bot: false },
				content: 'Второе сообщение',
				embeds: [{ title: 'Жалоба', description: 'Текст жалобы' }],
				attachments: makeCollection([{ name: 'proof.png', url: 'https://cdn.discordapp.com/proof.png', size: 2048 }]),
			},
		];

		const fetchCalls = [];
		const modCh = makeMockChannel({ id: '300000000000000050', type: 0, name: 'модерация' });
		modCh.messages = {
			fetch: async opts => {
				fetchCalls.push(opts);
				if (opts?.after) {
					return makeCollection(storedMsgs.filter(m => BigInt(m.id) > BigInt(opts.after)));
				}
				return makeCollection([...storedMsgs].reverse());
			},
		};

		const guild = makeMockGuild({
			id: '100000000000000001',
			name: 'SIGame Official',
			channels: [modCh],
		});

		// 1. Первичная синхронизация
		const r1 = await syncChannelArchive({
			guild,
			db: env.db,
			channelIds: [modCh.id],
		});
		assert.equal(r1.syncedChannels, 1);
		assert.equal(r1.totalInserted, 2);
		assert.equal(r1.results[0].incremental, false);

		// 2. Появляется 3-е сообщение -> повторная синхронизация обязана передать after=100000000000000002
		storedMsgs.push({
			id: '100000000000000003',
			createdTimestamp: 1790000003000,
			pinned: false,
			author: { id: 'u1', username: 'Mod1', bot: false },
			content: 'Новое сообщение после паузы',
			embeds: [],
			attachments: makeCollection([]),
		});
		const r2 = await syncChannelArchive({
			guild,
			db: env.db,
			channelIds: [modCh.id],
		});
		assert.equal(r2.totalInserted, 1);
		assert.equal(r2.results[0].incremental, true);
		assert.equal(r2.results[0].total, 3);
		assert.equal(fetchCalls[1].after, '100000000000000002');

		// 3. Экспорт в JSON (токен вебхука замаскирован!) и HTML (XSS экранирован!)
		const expJson = exportChannelArchive({ db: env.db, channelId: modCh.id, format: 'json' });
		const parsed = JSON.parse(expJson.buffer.toString('utf8'));
		assert.equal(parsed.messageCount, 3);
		assert.ok(!parsed.messages[0].content.includes('SUPER_SECRET_TOKEN_XYZ'));
		assert.ok(parsed.messages[0].content.includes('[REDACTED]'));

		const expHtml = exportChannelArchive({ db: env.db, channelId: modCh.id, format: 'html' });
		const htmlStr = expHtml.buffer.toString('utf8');
		assert.ok(!htmlStr.includes('<script>alert(1)</script>'), 'HTML обязан экранировать XSS');
		assert.ok(htmlStr.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
		assert.ok(htmlStr.includes('Новое сообщение после паузы'));
	} finally {
		env.cleanup();
	}
});

// -----------------------------------------------------------------------------
// Тест 16 (Этап 4): memberRoles (staff_only и full) + точечный возврат роли носителям
// -----------------------------------------------------------------------------
test('Сценарий 16 (Этап 4): захват memberRoles (staff_only/full) и точечный возврат пересозданной роли', async () => {
	const env = makeTempEnv();
	try {
		const addedCalls = [];
		const makeMember = (id, username, roleIds) => {
			const rSet = new Set(roleIds);
			return {
				id,
				user: { id, username },
				nickname: username === 'Staff1' ? 'Главный' : null,
				roles: {
					cache: makeCollection([...rSet].map(rid => ({ id: rid }))),
					add: async rid => {
						addedCalls.push({ userId: id, roleId: rid });
						rSet.add(rid);
					},
				},
			};
		};

		const liveMembers = new Map([
			['u_owner', makeMember('u_owner', 'Owner', ['100', 'r_old_solyanka'])],
			['u_staff1', makeMember('u_staff1', 'Staff1', ['100', 'r_old_solyanka', 'r_mod'])],
			['u_already', makeMember('u_already', 'Already', ['100', 'r_old_solyanka', 'r_new_solyanka'])],
			['u_regular', makeMember('u_regular', 'Regular', ['100', 'r_old_solyanka'])],
		]);

		const srcGuild = makeMockGuild({
			id: '100',
			name: 'SIGame',
			ownerId: 'u_owner',
			roles: [
				{ id: '100', name: '@everyone', permissions: { bitfield: 0n }, rawPosition: 0 },
				{ id: 'r_old_solyanka', name: 'Солянка', mentionable: false, permissions: { bitfield: 0n }, rawPosition: 5 },
				{ id: 'r_mod', name: 'Модератор', mentionable: false, permissions: { bitfield: 0n }, rawPosition: 10 },
			],
		});
		srcGuild.members.fetch = async uid => (uid ? (liveMembers.get(String(uid)) ?? null) : makeCollection([...liveMembers.values()]));
		srcGuild.members.list = async () => makeCollection([...liveMembers.values()]);

		// 16a: Режим staff_only без GUILD_MEMBERS берёт только owner + whitelist
		const capStaff = await captureGuildSnapshot({
			guild: srcGuild,
			config: env.configStore.get(),
			store: env.store,
			options: {
				includeAssets: false,
				includeBans: false,
				includePins: false,
				includeInfoMessages: false,
				includeMemberRoles: 'staff_only',
				memberRolesWhitelistIds: ['u_staff1'],
			},
		});
		assert.equal(capStaff.manifest.memberRoles.mode, 'staff_only');
		assert.deepEqual(
			capStaff.manifest.memberRoles.items.map(x => x.userId).sort(),
			['u_owner', 'u_staff1'],
		);

		// 16b: Режим full собирает всех участников с ролями
		const capFull = await captureGuildSnapshot({
			guild: srcGuild,
			config: env.configStore.get(),
			store: env.store,
			options: {
				includeAssets: false,
				includeBans: false,
				includePins: false,
				includeInfoMessages: false,
				includeMemberRoles: 'full',
			},
		});
		assert.equal(capFull.manifest.memberRoles.mode, 'full');
		assert.equal(capFull.manifest.memberRoles.items.length, 4);

		// 16c: Симулируем, что роль r_old_solyanka удалили и пересоздали под новым ID r_new_solyanka, а u_regular вышел с сервера
		const targetMembers = new Map([
			['u_owner', makeMember('u_owner', 'Owner', ['100'])],
			['u_staff1', makeMember('u_staff1', 'Staff1', ['100', 'r_mod'])],
			['u_already', makeMember('u_already', 'Already', ['100', 'r_new_solyanka'])],
		]);
		const targetGuild = makeMockGuild({
			id: '100',
			name: 'SIGame',
			ownerId: 'u_owner',
			botHighestPos: 27,
			roles: [
				{ id: '100', name: '@everyone', permissions: { bitfield: 0n }, rawPosition: 0 },
				{ id: 'r_new_solyanka', name: 'Солянка', mentionable: false, permissions: { bitfield: 0n }, rawPosition: 5 },
			],
		});
		targetGuild.members.fetch = async uid => targetMembers.get(String(uid)) ?? null;

		// Dry-run находит пересозданную роль автоматически по (name, mentionable)
		const dry = await executeRestoreMemberRoles({
			manifest: capFull.manifest,
			targetGuild,
			roleId: 'r_old_solyanka',
			dryRun: true,
			pacing: { memberRoleMs: 0 },
		});
		assert.equal(dry.targetRoleId, 'r_new_solyanka');
		assert.equal(dry.eligibleCount, 4);
		assert.equal(addedCalls.length, 0);

		// Живой возврат выдаёт роль u_owner и u_staff1, пропускает u_already и u_regular (вышел)
		const live = await executeRestoreMemberRoles({
			manifest: capFull.manifest,
			targetGuild,
			roleId: 'r_old_solyanka',
			dryRun: false,
			pacing: { memberRoleMs: 0 },
		});
		assert.equal(live.restored, 2);
		assert.equal(live.alreadyHad, 1);
		assert.equal(live.notFound, 1);
		assert.equal(live.failed, 0);
		assert.deepEqual(addedCalls.map(c => c.userId).sort(), ['u_owner', 'u_staff1']);
	} finally {
		env.cleanup();
	}
});
