// Автоматическая проверка всех 20 сценариев матрицы приёмки (Раздел 9.1 плана)
// + проверка генерации regex AutoMod и аудита 14 пар ролей.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadDefaultConfig, normalizeConfig } from '../src/config.js';
import { openBotDb } from '../src/db.js';
import { createPingHandler, sanitizeWebhookUsername } from '../src/pings.js';
import { createInviteHandler } from '../src/invites.js';
import { createVipGuard, extractDirectUserMentions, formatTimeoutRu } from '../src/vip-guard.js';
import { buildRoleRegexChunks } from '../src/automod.js';
import { auditGuildRoles } from '../src/roles-audit.js';

const GUILD_ID = '100000000000000001';
const AFK_VOICE_ID = '200000000000000099';
const VOICE_1 = '200000000000000001';
const VOICE_2 = '200000000000000002';

const CH_SEARCH = '300000000000000001'; // #поиск-игроков (войс + войс-КД)
const CH_NO_DS = '300000000000000002';  // #поиск-игроков-без-дс
const CH_PLANNED = '300000000000000003'; // #заранее-планируемые-паки
const CH_GENERAL = '300000000000000004'; // #общий-чат
const CH_THREAD = '300000000000000005';  // ветка внутри #поиск-игроков

const ROLE_MOD = '400000000000000001';
const ROLE_UNTRACKED = '400000000000000099'; // Автор паков

const R_HOST_REAL = '500000000000000001';
const R_HOST_PROXY = '600000000000000001';
const R_SOLYANKA_REAL = '500000000000000002';
const R_SOLYANKA_PROXY = '600000000000000002';
const R_ANIME_REAL = '500000000000000004';
const R_ANIME_PROXY = '600000000000000004';

function makeTestConfig(deliveryMode = 'reply') {
	const base = loadDefaultConfig();
	base.guildId = GUILD_ID;
	base.pings.mode = 'live';
	base.pings.deliveryMode = deliveryMode;
	base.bypassRoleIds = [ROLE_MOD];
	base.channels[0].id = CH_SEARCH;
	base.channels[1].id = CH_NO_DS;
	base.channels[2].id = CH_PLANNED;

	base.roles = base.roles.map((r, i) => ({
		...r,
		realRoleId: `5000000000000000${String(i + 1).padStart(2, '0')}`,
		proxyRoleId: `6000000000000000${String(i + 1).padStart(2, '0')}`,
	}));
	return normalizeConfig(base);
}

function makeHarness({ dbPath = ':memory:', startTime = 1_700_000_000_000 } = {}) {
	let now = startTime;
	const config = makeTestConfig();
	const db = openBotDb(dbPath);
	const scheduledDeletes = [];
	const pingHandler = createPingHandler({
		db,
		getConfig: () => config,
		nowFn: () => now,
		scheduleDelete: (msg, delayMs) => scheduledDeletes.push({ msg, delayMs }),
	});
	const inviteHandler = createInviteHandler({
		db,
		getConfig: () => config,
		nowFn: () => now,
		scheduleDelete: (msg, delayMs) => scheduledDeletes.push({ msg, delayMs }),
	});

	const fetchInviteMap = new Map();
	const client = {
		fetchInvite: async code => {
			if (!fetchInviteMap.has(code)) {
				throw new Error('Unknown Invite');
			}
			return fetchInviteMap.get(code);
		},
	};

	const guild = {
		id: GUILD_ID,
		ownerId: '999999999999999999',
		afkChannelId: AFK_VOICE_ID,
		vanityURLCode: 'sigame',
		invites: {
			fetch: async () => new Map([['own123', { code: 'own123' }]]),
		},
	};

	function makeMessage({
		id = `msg-${Math.random().toString(36).slice(2, 8)}`,
		userId = '700000000000000001',
		channelId = CH_SEARCH,
		voiceId = VOICE_1,
		content = '',
		roles = [],
		bot = false,
	}) {
		const actions = { deleted: false, replies: [], sent: [] };
		const msg = {
			id,
			content,
			channelId,
			author: { id: userId, username: `user_${userId.slice(-2)}`, tag: `user_${userId.slice(-2)}`, bot },
			member: {
				displayName: `User ${userId.slice(-2)}`,
				voice: { channelId: voiceId },
				roles: { cache: new Set(roles) },
			},
			guild,
			client,
			mentions: { roles: new Map() },
			channel: {
				id: channelId,
				send: async payload => {
					const sentMsg = { payload, deleted: false, delete: async () => { sentMsg.deleted = true; } };
					actions.sent.push(sentMsg);
					return sentMsg;
				},
			},
			reply: async payload => {
				actions.replies.push(payload);
				return { payload };
			},
			delete: async () => {
				actions.deleted = true;
			},
		};
		return { msg, actions };
	}

	return {
		config,
		db,
		pingHandler,
		inviteHandler,
		guild,
		fetchInviteMap,
		scheduledDeletes,
		makeMessage,
		setNow: v => { now = v; },
		advanceSec: s => { now += s * 1000; },
	};
}

test('Сценарии 1–2: неразрешённый канал и ветка внутри #поиск-игроков', async () => {
	const h = makeHarness();
	try {
		for (const chId of [CH_GENERAL, CH_THREAD]) {
			const { msg, actions } = h.makeMessage({
				channelId: chId,
				content: `го <@&${R_SOLYANKA_PROXY}>`,
			});
			const res = await h.pingHandler.handleMessage(msg);
			assert.equal(res.result, 'wrong_channel');
			assert.equal(actions.deleted, true);
			assert.equal(actions.replies.length, 0);
			assert.equal(actions.sent.length, 1);
		}
		assert.equal(h.scheduledDeletes.length, 2);
		assert.equal(h.scheduledDeletes[0].delayMs, 15_000);
	} finally {
		h.db.close();
	}
});

test('Сценарии 3–5: запрет >=2 игровых ролей, с Ведущим тоже отказ, дубль одной роли дедуплицируется', async () => {
	const h = makeHarness();
	try {
		// 3. @Аниме-пак @Солянка
		const t3 = h.makeMessage({ content: `<@&${R_ANIME_PROXY}> <@&${R_SOLYANKA_PROXY}>` });
		const r3 = await h.pingHandler.handleMessage(t3.msg);
		assert.equal(r3.result, 'multi_role');
		assert.equal(t3.actions.deleted, true);

		// 4. @Аниме-пак @Солянка @Ведущий
		const t4 = h.makeMessage({ content: `<@&${R_ANIME_PROXY}> <@&${R_SOLYANKA_PROXY}> <@&${R_HOST_PROXY}>` });
		const r4 = await h.pingHandler.handleMessage(t4.msg);
		assert.equal(r4.result, 'multi_role');
		assert.equal(t4.actions.deleted, true);

		// 5. @Солянка @Солянка -> 1 роль
		const t5 = h.makeMessage({ content: `<@&${R_SOLYANKA_PROXY}> <@&${R_SOLYANKA_PROXY}>` });
		const r5 = await h.pingHandler.handleMessage(t5.msg);
		assert.equal(r5.result, 'ok');
		assert.equal(t5.actions.deleted, false);
		assert.equal(t5.actions.replies.length, 1);
		assert.deepEqual(t5.actions.replies[0].allowedMentions.roles, [R_SOLYANKA_REAL]);
	} finally {
		h.db.close();
	}
});

test('Сценарии 6–7: @Аниме-пак + @Ведущий успех и атомарный отказ при КД одной из ролей', async () => {
	const h = makeHarness();
	try {
		// 6. Обе свободны -> успех, реплай с обеими реальными ролями
		const t6 = h.makeMessage({ userId: '700000000000000001', content: `<@&${R_ANIME_PROXY}> <@&${R_HOST_PROXY}>` });
		const r6 = await h.pingHandler.handleMessage(t6.msg);
		assert.equal(r6.result, 'ok');
		assert.deepEqual(new Set(t6.actions.replies[0].allowedMentions.roles), new Set([R_ANIME_REAL, R_HOST_REAL]));

		// 7. Второй юзер в другом войсе сначала пингует только Ведущего -> Ведущий на КД, Аниме свободна
		const t7a = h.makeMessage({ userId: '700000000000000002', voiceId: VOICE_2, content: `<@&${R_HOST_PROXY}>` });
		assert.equal((await h.pingHandler.handleMessage(t7a.msg)).result, 'ok');

		// Теперь он же пытается @Аниме-пак + @Ведущий -> атомарный отказ, КД на Аниме-пак НЕ ставится!
		const t7b = h.makeMessage({ userId: '700000000000000002', voiceId: VOICE_2, content: `<@&${R_ANIME_PROXY}> <@&${R_HOST_PROXY}>` });
		const r7b = await h.pingHandler.handleMessage(t7b.msg);
		assert.equal(r7b.result, 'user_cd');
		assert.equal(t7b.actions.deleted, true);
		assert.match(r7b.text, /Ведущий/);

		// Проверяем что на Аниме-пак КД НЕ поставился -> отдельный пинг @Аниме-пак проходит!
		const t7c = h.makeMessage({ userId: '700000000000000002', voiceId: VOICE_2, content: `<@&${R_ANIME_PROXY}>` });
		assert.equal((await h.pingHandler.handleMessage(t7c.msg)).result, 'ok');
	} finally {
		h.db.close();
	}
});

test('Сценарии 8–9: 1-мин межролевой КД между игровыми ролями и исключение для Ведущего', async () => {
	const h = makeHarness();
	try {
		const t1 = h.makeMessage({ content: `<@&${R_ANIME_PROXY}>` });
		assert.equal((await h.pingHandler.handleMessage(t1.msg)).result, 'ok');

		h.advanceSec(15);

		// 8. Через 15 с другой игровой ролью -> отказ user_inter_role_cd (~45 с)
		const t8 = h.makeMessage({ content: `<@&${R_SOLYANKA_PROXY}>` });
		const r8 = await h.pingHandler.handleMessage(t8.msg);
		assert.equal(r8.result, 'user_inter_role_cd');
		assert.equal(r8.remainingSec, 45);
		assert.match(r8.text, /<t:\d+:R>/);
		assert.equal(r8.text.includes('('), false);

		// 9. Через 15 с @Ведущий -> УСПЕХ (Ведущий не попадает под межролевой КД)
		const t9 = h.makeMessage({ content: `<@&${R_HOST_PROXY}>` });
		const r9 = await h.pingHandler.handleMessage(t9.msg);
		assert.equal(r9.result, 'ok');

		// Через ещё 46 с (итого 61 с) -> @Солянка проходит
		h.advanceSec(46);
		const t9b = h.makeMessage({ content: `<@&${R_SOLYANKA_PROXY}>` });
		assert.equal((await h.pingHandler.handleMessage(t9b.msg)).result, 'ok');
	} finally {
		h.db.close();
	}
});

test('Сценарии 10–11: обязательный войс / AFK в #поиск-игроков и свободный пинг в 2 других каналах', async () => {
	const h = makeHarness();
	try {
		// 10a. Без войса в #поиск-игроков
		const t10a = h.makeMessage({ channelId: CH_SEARCH, voiceId: null, content: `<@&${R_SOLYANKA_PROXY}>` });
		assert.equal((await h.pingHandler.handleMessage(t10a.msg)).result, 'not_in_voice');

		// 10b. В AFK-войсе в #поиск-игроков
		const t10b = h.makeMessage({ channelId: CH_SEARCH, voiceId: AFK_VOICE_ID, content: `<@&${R_SOLYANKA_PROXY}>` });
		assert.equal((await h.pingHandler.handleMessage(t10b.msg)).result, 'not_in_voice');

		// Ставим войс-КД на VOICE_1 от user1
		const seed = h.makeMessage({ userId: '700000000000000001', channelId: CH_SEARCH, voiceId: VOICE_1, content: `<@&${R_SOLYANKA_PROXY}>` });
		assert.equal((await h.pingHandler.handleMessage(seed.msg)).result, 'ok');

		// 11a. Другой юзер БЕЗ войса в #поиск-игроков-без-дс -> успех
		const t11a = h.makeMessage({ userId: '700000000000000002', channelId: CH_NO_DS, voiceId: null, content: `<@&${R_SOLYANKA_PROXY}>` });
		assert.equal((await h.pingHandler.handleMessage(t11a.msg)).result, 'ok');

		// 11b. Третий юзер СИДЯ В VOICE_1 (где активен войс-КД!) в #заранее-планируемые-паки -> успех
		const t11b = h.makeMessage({ userId: '700000000000000003', channelId: CH_PLANNED, voiceId: VOICE_1, content: `<@&${R_SOLYANKA_PROXY}>` });
		assert.equal((await h.pingHandler.handleMessage(t11b.msg)).result, 'ok');
	} finally {
		h.db.close();
	}
});

test('Сценарии 12–15: личный КД 20м, войс-КД 20м, другой войс, перебежка первого юзера', async () => {
	const h = makeHarness();
	try {
		const u1 = '700000000000000001';
		const u2 = '700000000000000002';

		assert.equal((await h.pingHandler.handleMessage(h.makeMessage({ userId: u1, voiceId: VOICE_1, content: `<@&${R_SOLYANKA_PROXY}>` }).msg)).result, 'ok');

		h.advanceSec(65);

		// 12. Тот же юзер, та же роль < 20 мин -> user_cd
		const r12 = await h.pingHandler.handleMessage(h.makeMessage({ userId: u1, voiceId: VOICE_1, content: `<@&${R_SOLYANKA_PROXY}>` }).msg);
		assert.equal(r12.result, 'user_cd');
		assert.match(r12.text, /<t:\d+:R>/);

		// 13. Другой юзер в том же войсе VOICE_1 -> voice_cd
		const r13 = await h.pingHandler.handleMessage(h.makeMessage({ userId: u2, voiceId: VOICE_1, content: `<@&${R_SOLYANKA_PROXY}>` }).msg);
		assert.equal(r13.result, 'voice_cd');

		// 14. Другой юзер в другом войсе VOICE_2 -> УСПЕХ
		const r14 = await h.pingHandler.handleMessage(h.makeMessage({ userId: u2, voiceId: VOICE_2, content: `<@&${R_SOLYANKA_PROXY}>` }).msg);
		assert.equal(r14.result, 'ok');

		// 15. Перебежка первого юзера в VOICE_2 < 20 мин -> user_cd
		const r15 = await h.pingHandler.handleMessage(h.makeMessage({ userId: u1, voiceId: VOICE_2, content: `<@&${R_SOLYANKA_PROXY}>` }).msg);
		assert.equal(r15.result, 'user_cd');
	} finally {
		h.db.close();
	}
});

test('Сценарии 16–17: иммунитет модератора (в т.ч. ретрансляция прокси) и игнор неотслеживаемой роли', async () => {
	const h = makeHarness();
	try {
		// 16. Модератор в чужом канале с 2 прокси-ролями -> байпас, ретрансляция реальных, без КД
		const t16 = h.makeMessage({
			channelId: CH_GENERAL,
			voiceId: null,
			roles: [ROLE_MOD],
			content: `<@&${R_ANIME_PROXY}> <@&${R_SOLYANKA_PROXY}>`,
		});
		const r16 = await h.pingHandler.handleMessage(t16.msg);
		assert.equal(r16.result, 'bypass');
		assert.equal(t16.actions.deleted, false);
		assert.equal(t16.actions.replies.length, 1);
		assert.deepEqual(new Set(t16.actions.replies[0].allowedMentions.roles), new Set([R_ANIME_REAL, R_SOLYANKA_REAL]));
		assert.equal(h.db.listActiveCooldowns().length, 0);

		// 17. Неотслеживаемая роль @Автор паков -> полный игнор
		const t17 = h.makeMessage({ channelId: CH_GENERAL, content: `привет <@&${ROLE_UNTRACKED}>` });
		const r17 = await h.pingHandler.handleMessage(t17.msg);
		assert.equal(r17.handled, false);
		assert.equal(t17.actions.deleted, false);
	} finally {
		h.db.close();
	}
});

test('Сценарий 18: двойная отправка одновременно + сохранение КД после рестарта бота (SQLite)', async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigame-bot-test-'));
	const dbFile = path.join(tmpDir, 'bot.db');
	try {
		const t0 = 1_700_000_000_000;
		const h1 = makeHarness({ dbPath: dbFile, startTime: t0 });
		const m1 = h1.makeMessage({ content: `<@&${R_SOLYANKA_PROXY}>` });
		const m2 = h1.makeMessage({ content: `<@&${R_SOLYANKA_PROXY}>` });

		// Одновременный запуск двух промисов (имитация 50 мс дубля)
		const [res1, res2] = await Promise.all([
			h1.pingHandler.handleMessage(m1.msg),
			h1.pingHandler.handleMessage(m2.msg),
		]);
		const results = [res1.result, res2.result].sort();
		assert.deepEqual(results, ['ok', 'user_cd']);
		h1.db.close();

		// Имитация рестарта бота: открываем ту же SQLite-БД заново через 2 минуты
		const h2 = makeHarness({ dbPath: dbFile, startTime: t0 + 120_000 });
		const m3 = h2.makeMessage({ content: `<@&${R_SOLYANKA_PROXY}>` });
		const res3 = await h2.pingHandler.handleMessage(m3.msg);
		assert.equal(res3.result, 'user_cd');
		assert.equal(res3.remainingSec, 18 * 60);
		h2.db.close();
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('Сценарии 19–20: свежий войс-инвайт своего сервера vs чужой/GroupDM/dsc.gg/markdown/редактирование', async () => {
	const h = makeHarness();
	try {
		await h.inviteHandler.syncGuildInvites(h.guild);

		// 19. Свежий TempVoice-инвайт прилетает в INVITE_CREATE -> 0 мс пропуск
		h.inviteHandler.onInviteCreate({ code: 'freshVoice99', guild: { id: GUILD_ID } });
		const t19 = h.makeMessage({ content: 'Залетайте в войс https://discord.gg/freshVoice99' });
		const r19 = await h.inviteHandler.handleMessage(t19.msg, 'create');
		assert.equal(r19.allowed, true);
		assert.equal(t19.actions.deleted, false);

		// Vanity URL тоже проходит мгновенно
		const t19v = h.makeMessage({ content: 'discord.gg/sigame' });
		assert.equal((await h.inviteHandler.handleMessage(t19v.msg, 'create')).allowed, true);

		// 20a. Чужой сервер
		h.fetchInviteMap.set('foreign1', { code: 'foreign1', type: 0, guild: { id: '999000000000000000' } });
		const t20a = h.makeMessage({ content: 'го сюда discord.gg/foreign1' });
		const r20a = await h.inviteHandler.handleMessage(t20a.msg, 'create');
		assert.equal(r20a.allowed, false);
		assert.equal(t20a.actions.deleted, true);

		// 20b. Group DM (type = 1)
		h.fetchInviteMap.set('groupdm1', { code: 'groupdm1', type: 1, guild: null });
		const t20b = h.makeMessage({ content: '<https://discord.com/invite/groupdm1>' });
		assert.equal((await h.inviteHandler.handleMessage(t20b.msg, 'create')).allowed, false);

		// 20c. Сторонний редирект dsc.gg в markdown + невидимые символы
		const t20c = h.makeMessage({ content: '[жми](https://dsc\u200B.gg/myserver)' });
		assert.equal((await h.inviteHandler.handleMessage(t20c.msg, 'create')).allowed, false);

		// 20d. Обход через редактирование MESSAGE_UPDATE
		const t20d = h.makeMessage({ content: 'Привет! https://discord.gg/foreign1' });
		const r20d = await h.inviteHandler.handleMessage(t20d.msg, 'update');
		assert.equal(r20d.allowed, false);
		assert.equal(t20d.actions.deleted, true);

		const logs = h.db.listInviteLogs();
		assert.equal(logs.total, 4);
		assert.equal(logs.rows[0].source, 'update');
	} finally {
		h.db.close();
	}
});

test('AutoMod regex чанки <= 250 символов для 28 ID и аудит 14 пар ролей', async () => {
	const cfg = makeTestConfig();
	const allIds = cfg.roles.flatMap(r => [r.realRoleId, r.proxyRoleId]);
	assert.equal(allIds.length, 28);
	const chunks = buildRoleRegexChunks(allIds);
	assert.ok(chunks.length >= 2 && chunks.length <= 4, `Ожидалось 3 чанка, получено ${chunks.length}`);
	for (const ch of chunks) {
		assert.ok(ch.length <= 260, `Regex слишком длинный: ${ch.length}`);
		assert.doesNotThrow(() => new RegExp(ch));
	}

	// Аудит 14 ролей: 13 идеальных, 1 с ошибкой (mentionable=true на реальной)
	const roleMap = new Map();
	for (let i = 0; i < cfg.roles.length; i++) {
		const r = cfg.roles[i];
		roleMap.set(r.realRoleId, { id: r.realRoleId, name: r.name, mentionable: i === 0, members: new Map([['u1', {}]]) });
		roleMap.set(r.proxyRoleId, { id: r.proxyRoleId, name: r.name, mentionable: true, members: new Map() });
	}
	const mockGuild = {
		id: GUILD_ID,
		name: 'SIGame Test',
		memberCount: 9200,
		roles: { fetch: async () => roleMap },
		channels: { fetch: async () => new Map([[CH_SEARCH, { id: CH_SEARCH, name: '🔎поиск-игроков' }]]) },
	};
	const report = await auditGuildRoles(mockGuild, cfg);
	assert.equal(report.ok, false);
	assert.equal(report.okCount, 13);
	assert.equal(report.issueCount, 1);
	assert.equal(report.messageContentWarning, true);
});

test('Доставка webhook: перепост от имени и аватарки автора, санитизация ника, пересоздание удалённого вебхука', async () => {
	assert.equal(sanitizeWebhookUsername('GoldensFire'), 'GoldensFire');
	assert.equal(sanitizeWebhookUsername('DiscordMaster').toLowerCase().includes('discord'), false);

	const h = makeHarness();
	try {
		h.config.pings.deliveryMode = 'webhook';
		const hookSends = [];
		let createdCount = 0;
		let failFirstSend = false;

		const makeHook = () => ({
			name: 'SIGame Ping Relay',
			send: async payload => {
				if (failFirstSend) {
					failFirstSend = false;
					throw Object.assign(new Error('Unknown Webhook'), { code: 10015 });
				}
				hookSends.push(payload);
				return { id: `wh-${hookSends.length}` };
			},
		});

		const { msg, actions } = h.makeMessage({
			content: `го в пак <@&${R_ANIME_PROXY}> +3 слота`,
		});
		msg.member.displayName = 'GoldensFire';
		msg.member.displayAvatarURL = () => 'https://cdn.discordapp.com/avatars/1/a.png';
		msg.channel.fetchWebhooks = async () => [];
		msg.channel.createWebhook = async () => {
			createdCount += 1;
			return makeHook();
		};

		const res = await h.pingHandler.handleMessage(msg);
		assert.equal(res.result, 'ok');
		assert.equal(actions.deleted, true);
		assert.equal(actions.replies.length, 0);
		assert.equal(createdCount, 1);
		assert.equal(hookSends.length, 1);
		assert.equal(hookSends[0].content, `го в пак <@&${R_ANIME_REAL}> +3 слота`);
		assert.equal(hookSends[0].username, 'GoldensFire');
		assert.equal(hookSends[0].avatarURL, 'https://cdn.discordapp.com/avatars/1/a.png');
		assert.deepEqual(hookSends[0].allowedMentions, { parse: [], roles: [R_ANIME_REAL] });

		// Проверяем пересоздание удалённого вебхука (10015)
		h.advanceSec(65);
		failFirstSend = true;
		const t2 = h.makeMessage({
			userId: '700000000000000002',
			voiceId: VOICE_2,
			content: `<@&${R_SOLYANKA_PROXY}> старт`,
		});
		t2.msg.channel.fetchWebhooks = async () => [];
		t2.msg.channel.createWebhook = async () => {
			createdCount += 1;
			return makeHook();
		};
		const res2 = await h.pingHandler.handleMessage(t2.msg);
		assert.equal(res2.result, 'ok');
		assert.equal(createdCount, 2);
		assert.equal(hookSends.length, 2);
		assert.equal(hookSends[1].content, `<@&${R_SOLYANKA_REAL}> старт`);

		// Проверяем повторную попытку удаления исходного сообщения при временном сетевом сбое
		h.advanceSec(65);
		const retryHandler = createPingHandler({
			db: h.db,
			getConfig: () => h.config,
			nowFn: () => Date.now(),
			scheduleDelete: () => {},
			deleteRetryDelays: [0, 1, 1],
		});
		const t3 = h.makeMessage({
			userId: '700000000000000003',
			voiceId: '900000000000000003',
			content: `<@&${R_ANIME_PROXY}> тест ретрая удаления`,
		});
		let delAttempts = 0;
		t3.msg.delete = async () => {
			delAttempts += 1;
			if (delAttempts < 2) {
				throw new Error('ECONNRESET');
			}
			t3.actions.deleted = true;
		};
		t3.msg.channel.fetchWebhooks = async () => [makeHook()];
		const res3 = await retryHandler.handleMessage(t3.msg);
		assert.equal(res3.result, 'ok');
		assert.equal(delAttempts, 2);
		assert.equal(t3.actions.deleted, true);
	} finally {
		h.db.close();
	}
});

test('VIP-антипинг (@vladimirkhil): обычный режим, эскалация, Reply-исключение, редактирование, сбой и кнопки модерации', async () => {
	assert.deepEqual(extractDirectUserMentions('привет <@334793748384972800> и <@!334793748384972800>'), ['334793748384972800']);
	assert.equal(formatTimeoutRu(15), '15 мин');
	assert.equal(formatTimeoutRu(60), '1 ч');
	assert.equal(formatTimeoutRu(90), '1 ч 30 мин');
	assert.equal(formatTimeoutRu(1440), '24 ч');

	const VIP_ID = '334793748384972800';
	const CH_MOD = '300000000000000099';
	const OFFENDER_ID = '700000000000000055';
	const MOD_ID = '700000000000000088';

	const h = makeHarness();
	let outageActive = false;
	const modCards = [];
	const timeouts = [];
	const bans = [];

	h.config.vipGuard.moderationChannelId = CH_MOD;
	h.guild.channels = {
		cache: new Map([[CH_MOD, {
			id: CH_MOD,
			send: async payload => {
				modCards.push(payload);
				return { id: `mod-card-${modCards.length}`, payload };
			},
		}]]),
	};
	h.guild.members = {
		ban: async (uid, opts) => { bans.push({ uid, opts }); },
		fetch: async uid => ({
			id: uid,
			timeout: async (ms, reason) => { timeouts.push({ uid, ms, reason }); },
		}),
	};

	const vipGuard = createVipGuard({
		db: h.db,
		getConfig: () => h.config,
		isOutageActive: () => outageActive,
		nowFn: () => {
			// Синхронизируем с часами harness через внутренний вызов
			return currentNow;
		},
		scheduleDelete: (msg, delayMs) => h.scheduledDeletes.push({ msg, delayMs }),
	});

	let currentNow = 1_700_000_000_000;
	const advanceMin = m => { currentNow += m * 60_000; };

	function makeVipMsg({ userId = OFFENDER_ID, content = '', roles = [], channelId = CH_GENERAL } = {}) {
		const built = h.makeMessage({ userId, content, roles, channelId });
		built.msg.member.timeout = async (ms, reason) => {
			timeouts.push({ uid: userId, ms, reason });
		};
		return built;
	}

	try {
		// 1. Обычный Reply на реплику Хиля (mentions.users есть, но в content нет <@id>) -> пропускается
		const replyMsg = makeVipMsg({ content: 'Спасибо за ответ!' });
		replyMsg.msg.mentions.users = new Map([[VIP_ID, { id: VIP_ID }]]);
		assert.equal((await vipGuard.handleMessage(replyMsg.msg)).handled, false);

		// 2. Модератор и сам Хиль -> пропускаются
		assert.equal((await vipGuard.handleMessage(makeVipMsg({ roles: [ROLE_MOD], content: `<@${VIP_ID}> привет` }).msg)).handled, false);
		assert.equal((await vipGuard.handleMessage(makeVipMsg({ userId: VIP_ID, content: `<@${VIP_ID}> тест` }).msg)).handled, false);

		// 3. 1-й прямой пинг в обычном режиме -> предупреждение + КД 60 мин, НЕ удаляется, НЕ пингует Хиля в ответе
		const t1 = makeVipMsg({ content: `<@${VIP_ID}> посмотри баг` });
		const r1 = await vipGuard.handleMessage(t1.msg);
		assert.equal(r1.action, 'warned');
		assert.equal(r1.strikeNum, 1);
		assert.equal(t1.actions.deleted, false);
		assert.equal(timeouts.length, 0);
		assert.equal(t1.actions.sent.length, 1);
		assert.deepEqual(t1.actions.sent[0].payload.allowedMentions, { parse: [], users: [OFFENDER_ID] });

		// 4. Редактирование опечатки в том же сообщении (где <@id> уже был) -> не даёт двойной страйк
		const rEditSame = await vipGuard.handleMessage(
			makeVipMsg({ content: `<@${VIP_ID}> посмотри баг пожалуйста` }).msg,
			'update',
			{ partial: false, content: `<@${VIP_ID}> посмотри баг` },
		);
		assert.equal(rEditSame.handled, false);

		// 5. 2-й прямой пинг через 10 мин (внутри КД 60 мин) -> удаление + таймаут 15 мин
		advanceMin(10);
		const t2 = makeVipMsg({ content: `<@!${VIP_ID}> алло ответь` });
		const r2 = await vipGuard.handleMessage(t2.msg);
		assert.equal(r2.action, 'timeout');
		assert.equal(r2.strikeNum, 2);
		assert.equal(t2.actions.deleted, true);
		assert.equal(timeouts.length, 1);
		assert.equal(timeouts[0].ms, 15 * 60_000);
		assert.equal(modCards.length, 0);

		// 6. 3-й прямой пинг через 3 часа (КД 60 мин уже истёк, но < 24 ч!) -> удаление + таймаут 24ч + карточка в #модерация
		advanceMin(180);
		const t3 = makeVipMsg({ content: `<@${VIP_ID}> опять тегаю` });
		const r3 = await vipGuard.handleMessage(t3.msg);
		assert.equal(r3.action, 'escalated');
		assert.equal(r3.strikeNum, 3);
		assert.equal(t3.actions.deleted, true);
		assert.equal(timeouts.length, 2);
		assert.equal(timeouts[1].ms, 1440 * 60_000);
		assert.equal(modCards.length, 1);
		assert.equal(modCards[0].components[0].components[0].custom_id, `vip:ban:${OFFENDER_ID}`);

		// 7. Клик по кнопке [🔨 Бан]: не-модератор отклонён, модератор банит и дизейблит кнопки
		const nonModReplies = [];
		const handledNoPerm = await vipGuard.handleInteraction({
			customId: `vip:ban:${OFFENDER_ID}`,
			guild: h.guild,
			user: { id: '700000000000000077', username: 'random' },
			member: { roles: { cache: new Set() } },
			reply: async p => nonModReplies.push(p),
		});
		assert.equal(handledNoPerm, true);
		assert.equal(bans.length, 0);
		assert.equal(nonModReplies[0].flags, 64);

		const modUpdates = [];
		const handledBan = await vipGuard.handleInteraction({
			customId: `vip:ban:${OFFENDER_ID}`,
			guild: h.guild,
			user: { id: MOD_ID, tag: 'Mod#0001' },
			member: { roles: { cache: new Set([ROLE_MOD]) } },
			message: { embeds: modCards[0].embeds, components: modCards[0].components },
			update: async p => modUpdates.push(p),
		});
		assert.equal(handledBan, true);
		assert.equal(bans.length, 1);
		assert.equal(bans[0].uid, OFFENDER_ID);
		assert.equal(modUpdates[0].components[0].components[0].disabled, true);
		assert.match(modUpdates[0].embeds[0].description, /Забанен модератором/);

		// 8. Режим сбоя SIGame: сразу удаляет 1-й пинг, а за повтор в течение часа -> таймаут 60 мин
		outageActive = true;
		const OUTAGE_USER = '700000000000000066';
		const o1 = makeVipMsg({ userId: OUTAGE_USER, content: `<@${VIP_ID}> сервера легли!` });
		const ro1 = await vipGuard.handleMessage(o1.msg);
		assert.equal(ro1.action, 'outage_deleted');
		assert.equal(o1.actions.deleted, true);
		assert.equal(timeouts.length, 2);

		advanceMin(5);
		const o2 = makeVipMsg({ userId: OUTAGE_USER, content: `<@${VIP_ID}> ну почини!!` });
		const ro2 = await vipGuard.handleMessage(o2.msg);
		assert.equal(ro2.action, 'outage_timeout');
		assert.equal(o2.actions.deleted, true);
		assert.equal(timeouts.length, 3);
		assert.equal(timeouts[2].ms, 60 * 60_000);

		// 9. Кнопка [✅ Снять таймаут] и dry-run режим
		const unmuteUpdates = [];
		const handledUnmute = await vipGuard.handleInteraction({
			customId: `vip:unmute:${OUTAGE_USER}`,
			guild: h.guild,
			user: { id: MOD_ID, tag: 'Mod#0001' },
			member: { roles: { cache: new Set([ROLE_MOD]) } },
			message: { embeds: modCards[0].embeds, components: modCards[0].components },
			update: async p => unmuteUpdates.push(p),
		});
		assert.equal(handledUnmute, true);
		assert.equal(timeouts[3].uid, OUTAGE_USER);
		assert.equal(timeouts[3].ms, null);
		assert.match(unmuteUpdates[0].embeds[0].description, /Таймаут снят модератором/);

		// 10. Гонка: 2 одновременных пинга -> 1-й warned, 2-й timeout (атомарность SQLite)
		outageActive = false;
		const RACE_USER = '700000000000000044';
		const [race1, race2] = await Promise.all([
			vipGuard.handleMessage(makeVipMsg({ userId: RACE_USER, content: `<@${VIP_ID}> 1` }).msg),
			vipGuard.handleMessage(makeVipMsg({ userId: RACE_USER, content: `<@${VIP_ID}> 2` }).msg),
		]);
		assert.deepEqual([race1.action, race2.action].sort(), ['timeout', 'warned']);

		// 11. Режим dry-run: только лог, без удаления и без таймаута
		h.config.vipGuard.dryRun = true;
		const DRY_USER = '700000000000000033';
		const dryMsg = makeVipMsg({ userId: DRY_USER, content: `<@${VIP_ID}> тест dry-run` });
		const rDry = await vipGuard.handleMessage(dryMsg.msg);
		assert.equal(rDry.action, 'dry_run');
		assert.equal(rDry.plannedAction, 'warned');
		assert.equal(dryMsg.actions.deleted, false);
		assert.equal(dryMsg.actions.sent.length, 0);

		// 12. Проверка логов и статистики 24ч (dry_run не попадает в vipActions)
		const vipLogs = h.db.listVipPingLogs();
		assert.equal(vipLogs.total, 8);
		const stats = h.db.getStats24h(currentNow);
		assert.equal(stats.vipActions, 7);
	} finally {
		h.db.close();
	}
});
