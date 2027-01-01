// Подписи для журнала и кулдаунов в панели /admin: вместо голых ID Discord —
// имена каналов, участников и ролей. Бот их знает из кэша гильдии, а панель
// на сайте — нет, поэтому подписываем строки здесь, прямо перед отдачей
// (см. /logs и /cooldowns в src/control-api.js). В базе по-прежнему лежат ID:
// канал могут переименовать, а журнал должен показывать его нынешнее имя.

const VOICE_SCOPES = new Set(['voice', 'voice_any_game']);
const VIP_SCOPES = new Set(['vip_user', 'vip_outage']);

function channelName(guild, id) {
	if (!id) return '';
	return guild?.channels?.cache?.get?.(String(id))?.name || '';
}

function memberName(guild, id) {
	if (!id) return '';
	const member = guild?.members?.cache?.get?.(String(id));
	if (member) {
		return member.displayName || member.user?.globalName || member.user?.username || '';
	}
	const user = guild?.client?.users?.cache?.get?.(String(id));
	return user?.globalName || user?.username || '';
}

function roleName(guild, config, id) {
	if (!id) return '';
	const own = (config?.roles ?? []).find(r => r.realRoleId === id || r.proxyRoleId === id);
	if (own?.name) return own.name;
	return guild?.roles?.cache?.get?.(String(id))?.name || '';
}

/** Упоминания в тексте сообщения — словами: <@&id> → @Роль, <@id> → @ник, <#id> → #канал. */
export function humanizeMentions(text, guild, config) {
	return String(text ?? '')
		.replace(/<@&(\d{17,21})>/g, (m, id) => `@${roleName(guild, config, id) || 'роль'}`)
		.replace(/<@!?(\d{17,21})>/g, (m, id) => `@${memberName(guild, id) || 'участник'}`)
		.replace(/<#(\d{17,21})>/g, (m, id) => `#${channelName(guild, id) || 'канал'}`);
}

export function labelLogRows(kind, rows, guild, config) {
	return (rows ?? []).map(row => {
		const out = {
			...row,
			channel_name: channelName(guild, row.channel_id),
		};
		if (row.voice_id) {
			out.voice_name = channelName(guild, row.voice_id);
		}
		if (!row.user_tag) {
			out.user_tag = memberName(guild, row.user_id);
		}
		if (kind === 'vip') {
			out.target_name = memberName(guild, row.target_user_id);
		}
		if (Array.isArray(row.role_ids)) {
			out.role_names = row.role_ids.map(id => roleName(guild, config, id) || id);
		}
		if (row.excerpt) {
			out.excerpt = humanizeMentions(row.excerpt, guild, config);
		}
		return out;
	});
}

export function labelCooldownRows(rows, guild) {
	return (rows ?? []).map(row => {
		const scopeName = VOICE_SCOPES.has(row.scope)
			? channelName(guild, row.scopeId)
			: memberName(guild, row.scopeId);
		const out = {
			...row,
			scopeName,
			triggeredByName: memberName(guild, row.triggeredBy),
			channelName: channelName(guild, row.channelId),
		};
		if (VIP_SCOPES.has(row.scope)) {
			out.roleName = `VIP: ${memberName(guild, row.roleId) || row.roleId}`;
		}
		return out;
	});
}
