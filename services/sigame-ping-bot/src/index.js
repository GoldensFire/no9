// Точка входа Discord-бота контроля пингов ролей и приглашений SIGame.
// Работает поверх Node.js 24 + node:sqlite + локального SOCKS5h прокси ByeDPI.

import path from 'node:path';
import { Client, Events, GatewayIntentBits, Partials } from 'discord.js';
import { createConfigStore } from './config.js';
import { openBotDb } from './db.js';
import { createDiscordProxyAgents, installWsSocksProxy } from './proxy.js';
import { createPingHandler } from './pings.js';
import { createInviteHandler } from './invites.js';
import { createVipGuard } from './vip-guard.js';
import { createSigameMonitor } from './sigame-monitor.js';
import { createGatherTracker } from './gather-tracker.js';
import { createBackupManager } from './backup/manager.js';
import { createBackupGuard } from './backup/guard.js';
import { syncGuildCommands } from './commands.js';
import { startControlApi } from './control-api.js';

const DATA_DIR = process.env.BOT_DATA_DIR || '/var/lib/sigame-ping-bot';
const CONFIG_PATH = process.env.BOT_CONFIG_PATH || path.join(DATA_DIR, 'config.json');
const DB_PATH = process.env.BOT_DB_PATH || path.join(DATA_DIR, 'bot.db');
const PROXY_URL = process.env.DISCORD_PROXY_URL ?? 'socks5h://127.0.0.1:1080';
const CONTROL_HOST = process.env.CONTROL_API_HOST || '127.0.0.1';
const CONTROL_PORT = Number(process.env.CONTROL_API_PORT || 3099);
const CONTROL_SECRET = process.env.DISCORD_BOT_API_SECRET || '';
const DISCORD_TOKEN = (process.env.DISCORD_BOT_TOKEN || '').trim();

const startedAt = Date.now();
const configStore = createConfigStore(CONFIG_PATH);
configStore.load();

const { restAgent, wsAgent } = createDiscordProxyAgents(PROXY_URL);
installWsSocksProxy(wsAgent);

const db = openBotDb(DB_PATH);
const inviteHandler = createInviteHandler({ db, getConfig: () => configStore.get() });

const client = new Client({
	intents: [
		GatewayIntentBits.Guilds,
		GatewayIntentBits.GuildModeration,
		GatewayIntentBits.GuildVoiceStates,
		GatewayIntentBits.GuildMessages,
		GatewayIntentBits.GuildInvites,
		GatewayIntentBits.MessageContent,
		GatewayIntentBits.AutoModerationConfiguration,
	],
	partials: [Partials.Message, Partials.Channel],
	...(restAgent ? { rest: { agent: restAgent } } : {}),
	...(wsAgent ? { ws: { agent: wsAgent } } : {}),
});

function getTargetGuild() {
	const cfg = configStore.get();
	if (cfg.guildId) {
		return client.guilds.cache.get(cfg.guildId) ?? null;
	}
	return client.guilds.cache.first() ?? null;
}

const sigameMonitor = createSigameMonitor({
	db,
	getConfig: () => configStore.get(),
	getGuild: getTargetGuild,
});

const gatherTracker = createGatherTracker({
	db,
	getConfig: () => configStore.get(),
	getGuild: getTargetGuild,
	inviteHandler,
});

const pingHandler = createPingHandler({
	db,
	getConfig: () => configStore.get(),
	restAgent,
	gatherTracker,
});

const vipGuard = createVipGuard({
	db,
	getConfig: () => configStore.get(),
	isOutageActive: () => sigameMonitor.isOutageActive(),
});

const backupManager = createBackupManager({
	dataDir: DATA_DIR,
	db,
	configStore,
	getClient: () => client,
	getGuild: getTargetGuild,
	restAgent,
});

const backupGuard = createBackupGuard({
	db,
	configStore,
	getClient: () => client,
	getGuild: getTargetGuild,
	backupManager,
});
backupManager.setGuard(backupGuard);

client.once(Events.ClientReady, async readyClient => {
	console.log(`Discord Gateway READY: ${readyClient.user.tag} (гильдий: ${readyClient.guilds.cache.size})`);
	const guild = getTargetGuild();
	if (guild) {
		const count = await inviteHandler.syncGuildInvites(guild);
		console.log(`Целевой сервер: ${guild.name} (${guild.id}), участников: ${guild.memberCount}, инвайтов в кэше: ${count}`);
		syncGuildCommands(guild)
			.then(r => console.log(`Слэш-команды синхронизированы (${r.count}): /${r.commands.join(', /')}`))
			.catch(err => console.warn('Не удалось зарегистрировать слэш-команды:', err?.message || err));
	} else {
		console.log('Целевой сервер пока не найден (добавьте бота на сервер и укажите guildId в /admin).');
	}
	sigameMonitor.start();
	// Сборы, чей войс опустел, пока бот лежал, — снять кнопки; живым — обновить счётчик.
	gatherTracker.start();
	backupManager.start();
	backupGuard.start();
});

client.on(Events.GuildCreate, async guild => {
	const cfg = configStore.get();
	if (!cfg.guildId || cfg.guildId === guild.id) {
		console.log(`Подключён к серверу: ${guild.name} (${guild.id}), участников: ${guild.memberCount}`);
		await inviteHandler.syncGuildInvites(guild);
		syncGuildCommands(guild)
			.then(r => console.log(`Слэш-команды синхронизированы (${r.count}): /${r.commands.join(', /')}`))
			.catch(err => console.warn('Не удалось зарегистрировать слэш-команды:', err?.message || err));
	}
});

client.on(Events.InviteCreate, invite => inviteHandler.onInviteCreate(invite));
client.on(Events.InviteDelete, invite => inviteHandler.onInviteDelete(invite));

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
	try {
		gatherTracker.handleVoiceStateUpdate(oldState, newState);
	} catch (err) {
		console.error('Ошибка обработки VoiceStateUpdate:', err);
	}
});

client.on(Events.ChannelDelete, async channel => {
	try {
		await gatherTracker.handleChannelDelete(channel);
		await backupGuard.handleChannelDelete(channel);
	} catch (err) {
		console.error('Ошибка обработки ChannelDelete:', err);
	}
});

client.on(Events.GuildRoleDelete, async role => {
	try {
		await backupGuard.handleRoleDelete(role);
	} catch (err) {
		console.error('Ошибка обработки GuildRoleDelete:', err);
	}
});

client.on(Events.GuildBanAdd, async ban => {
	try {
		await backupGuard.handleGuildBanAdd(ban);
	} catch (err) {
		console.error('Ошибка обработки GuildBanAdd:', err);
	}
});

client.on(Events.AutoModerationRuleDelete, async rule => {
	try {
		await backupGuard.handleAutoModRuleDelete(rule);
	} catch (err) {
		console.error('Ошибка обработки AutoModerationRuleDelete:', err);
	}
});

client.on(Events.MessageCreate, async message => {
	try {
		const inv = await inviteHandler.handleMessage(message, 'create');
		if (inv.handled && inv.allowed === false && !inv.dryRun) {
			return;
		}
		const vip = await vipGuard.handleMessage(message, 'create');
		if (vip.handled && vip.deleted) {
			return;
		}
		await sigameMonitor.handleMessage(message);
		await pingHandler.handleMessage(message);
	} catch (err) {
		console.error('Ошибка обработки MessageCreate:', err);
	}
});

client.on(Events.MessageUpdate, async (oldMsg, newMsg) => {
	try {
		const full = newMsg.partial ? await newMsg.fetch().catch(() => null) : newMsg;
		if (!full) return;
		const inv = await inviteHandler.handleMessage(full, 'update');
		if (inv.handled && inv.allowed === false && !inv.dryRun) {
			return;
		}
		await vipGuard.handleMessage(full, 'update', oldMsg);
	} catch (err) {
		console.error('Ошибка обработки MessageUpdate:', err);
	}
});

client.on(Events.InteractionCreate, async interaction => {
	try {
		if (await backupManager.handleInteraction(interaction)) return;
		if (await sigameMonitor.handleInteraction(interaction)) return;
		if (await gatherTracker.handleInteraction(interaction)) return;
		await vipGuard.handleInteraction(interaction);
	} catch (err) {
		console.error('Ошибка обработки InteractionCreate:', err);
	}
});

client.on(Events.Error, err => console.error('Discord client error:', err));
client.on(Events.ShardError, err => console.error('Discord shard error:', err));
client.on(Events.Warn, msg => console.warn('Discord warn:', msg));

// Периодическая очистка просроченных кулдаунов и старых логов (> 30 дн.)
const cleanupTimer = setInterval(() => {
	try {
		db.cleanup();
	} catch (err) {
		console.error('DB cleanup error:', err);
	}
}, 15 * 60_000);
cleanupTimer.unref?.();

let shuttingDown = false;
async function shutdown(signal, code = 0) {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(`Остановка бота (${signal})...`);
	clearInterval(cleanupTimer);
	try { sigameMonitor.stop(); } catch { /* ignore */ }
	try { gatherTracker.stop(); } catch { /* ignore */ }
	try { backupGuard.stop(); } catch { /* ignore */ }
	try { backupManager.stop(); } catch { /* ignore */ }
	try { controlServer?.close(); } catch { /* ignore */ }
	try { await client.destroy(); } catch { /* ignore */ }
	try { await restAgent?.close?.(); } catch { /* ignore */ }
	try { db.close(); } catch { /* ignore */ }
	process.exit(code);
}

const controlServer = startControlApi({
	host: CONTROL_HOST,
	port: CONTROL_PORT,
	secret: CONTROL_SECRET,
	proxyUrl: PROXY_URL,
	startedAt,
	configStore,
	db,
	getClient: () => client,
	getGuild: getTargetGuild,
	getInviteStats: () => inviteHandler.getCacheStats(),
	getSigameMonitor: () => sigameMonitor,
	getBackupManager: () => backupManager,
	getBackupGuard: () => backupGuard,
	onConfigSaved: () => {
		sigameMonitor.start();
		backupManager.start();
		backupGuard.start();
	},
	onRestartRequest: () => shutdown('ADMIN_RESTART', 0),
});

process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));

if (DISCORD_TOKEN) {
	client.login(DISCORD_TOKEN).catch(err => {
		console.error('Не удалось войти в Discord Gateway:', err.message);
	});
} else {
	console.warn('DISCORD_BOT_TOKEN не задан — Control API запущен, ожидание токена.');
}
