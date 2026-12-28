// Синхронизация единственного правила Discord AutoMod для мгновенной блокировки
// пингов 14 отслеживаемых ролей (+ 14 прокси) во всех неразрешённых каналах.
//
// Учитывает жёсткие лимиты Discord API:
//   • до 10 regex в 1 правиле, каждый строго <= 260 символов (держим <= 250);
//   • до 50 exempt_channels и до 20 exempt_roles;
//   • custom_message <= 150 символов.

const REGEX_MAX_LEN = 250;

export function buildRoleRegexChunks(roleIds, maxLen = REGEX_MAX_LEN) {
	const unique = [...new Set((roleIds ?? []).map(s => String(s).trim()).filter(Boolean))];
	if (unique.length === 0) return [];

	const chunks = [];
	let current = [];

	const format = list => `<@&(?:${list.join('|')})>`;

	for (const id of unique) {
		const candidate = [...current, id];
		if (current.length > 0 && format(candidate).length > maxLen) {
			chunks.push(format(current));
			current = [id];
		} else {
			current = candidate;
		}
	}
	if (current.length > 0) {
		chunks.push(format(current));
	}
	return chunks;
}

export async function syncAutoModRule(guild, configStore) {
	if (!guild) {
		throw new Error('Бот не подключён к серверу Discord');
	}
	const config = configStore.get();

	const roleIds = [];
	for (const r of config.roles ?? []) {
		if (!r.enabled) continue;
		if (r.realRoleId) roleIds.push(r.realRoleId);
		if (r.proxyRoleId) roleIds.push(r.proxyRoleId);
	}

	const regexPatterns = buildRoleRegexChunks(roleIds);
	if (regexPatterns.length === 0) {
		throw new Error('Не указано ни одного ID отслеживаемой роли для правила AutoMod');
	}
	if (regexPatterns.length > 10) {
		throw new Error(`Слишком много regex-паттернов (${regexPatterns.length} > 10)`);
	}

	const exemptChannels = [...new Set(
		(config.channels ?? []).filter(c => c.enabled && c.id).map(c => c.id),
	)].slice(0, 50);

	const exemptRoles = [...new Set((config.bypassRoleIds ?? []).filter(Boolean))].slice(0, 20);
	const ruleName = config.automod.ruleName || 'SIGame Ping Guard';
	const customMessage = (config.automod.customMessage || 'Здесь пинговать игровые роли нельзя.').slice(0, 150);

	const payload = {
		name: ruleName,
		eventType: 1, // MESSAGE_SEND
		triggerType: 1, // KEYWORD
		triggerMetadata: {
			regexPatterns,
		},
		actions: [
			{
				type: 1, // BLOCK_MESSAGE
				metadata: { customMessage },
			},
		],
		enabled: true,
		exemptRoles,
		exemptChannels,
	};

	const existingRules = await guild.autoModerationRules.fetch();
	let target = null;
	if (config.automod.ruleId) {
		target = existingRules.get(config.automod.ruleId) ?? null;
	}
	if (!target) {
		target = existingRules.find(r => r.name === ruleName) ?? null;
	}

	let saved;
	let action;
	if (target) {
		saved = await target.edit(payload);
		action = 'updated';
	} else {
		saved = await guild.autoModerationRules.create(payload);
		action = 'created';
	}

	configStore.save({
		...config,
		automod: {
			...config.automod,
			ruleId: saved.id,
		},
	});

	return {
		ok: true,
		action,
		ruleId: saved.id,
		ruleName: saved.name,
		regexCount: regexPatterns.length,
		regexLengths: regexPatterns.map(p => p.length),
		exemptChannelsCount: exemptChannels.length,
		exemptRolesCount: exemptRoles.length,
	};
}
