// Аудит 14 пар ролей на сервере Discord:
//   • у настоящей роли mentionable === false;
//   • у прокси-роли mentionable === true, 0 участников и то же имя;
//   • также подсказывает найденные по имени каналы, роли и роли байпаса
//     (удобно при первичном подключении к тестовому или боевому серверу).

export async function auditGuildRoles(guild, config) {
	if (!guild) {
		throw new Error('Бот не подключён к серверу Discord');
	}

	const rolesCache = await guild.roles.fetch();
	const channelsCache = await guild.channels.fetch();

	const byName = new Map();
	for (const role of rolesCache.values()) {
		const key = role.name.trim().toLowerCase();
		if (!byName.has(key)) byName.set(key, []);
		byName.get(key).push(role);
	}

	const roleReports = [];
	let okCount = 0;
	let issueCount = 0;

	for (const item of config.roles ?? []) {
		const realRole = item.realRoleId ? rolesCache.get(item.realRoleId) ?? null : null;
		const proxyRole = item.proxyRoleId ? rolesCache.get(item.proxyRoleId) ?? null : null;
		const sameName = byName.get(item.name.trim().toLowerCase()) ?? [];

		const issues = [];
		if (!item.realRoleId) {
			issues.push('Не задан ID настоящей роли');
		} else if (!realRole) {
			issues.push('Настоящая роль не найдена на сервере');
		} else if (realRole.mentionable) {
			issues.push('У настоящей роли включено mentionable (будут ложные пинги!)');
		}

		if (!item.proxyRoleId) {
			issues.push('Не задан ID прокси-роли');
		} else if (!proxyRole) {
			issues.push('Прокси-роль не найдена на сервере');
		} else {
			if (!proxyRole.mentionable) {
				issues.push('У прокси-роли выключено mentionable (юзеры не увидят её в @)');
			}
			const proxyMembers = proxyRole.members?.size ?? 0;
			if (proxyMembers > 0) {
				issues.push(`У прокси-роли ${proxyMembers} участников (должно быть 0)`);
			}
			if (realRole && proxyRole.id === realRole.id) {
				issues.push('ID прокси-роли совпадает с ID настоящей роли');
			}
		}

		if (issues.length === 0) {
			okCount += 1;
		} else {
			issueCount += 1;
		}

		roleReports.push({
			name: item.name,
			kind: item.kind,
			enabled: item.enabled,
			realRoleId: item.realRoleId,
			realFound: Boolean(realRole),
			realName: realRole?.name ?? null,
			realMentionable: realRole ? Boolean(realRole.mentionable) : null,
			realMembers: realRole?.members?.size ?? null,
			proxyRoleId: item.proxyRoleId,
			proxyFound: Boolean(proxyRole),
			proxyName: proxyRole?.name ?? null,
			proxyMentionable: proxyRole ? Boolean(proxyRole.mentionable) : null,
			proxyMembers: proxyRole?.members?.size ?? null,
			candidates: sameName.map(r => ({
				id: r.id,
				name: r.name,
				mentionable: Boolean(r.mentionable),
				members: r.members?.size ?? 0,
			})),
			ok: issues.length === 0,
			issues,
		});
	}

	const channelReports = (config.channels ?? []).map(ch => {
		const found = ch.id ? channelsCache.get(ch.id) ?? null : null;
		const byNameMatch = !found && ch.name
			? [...channelsCache.values()].find(c => c?.name?.toLowerCase() === ch.name.trim().toLowerCase())
			: null;
		return {
			id: ch.id,
			name: ch.name,
			enabled: ch.enabled,
			found: Boolean(found),
			liveName: found?.name ?? null,
			suggestedId: byNameMatch?.id ?? null,
		};
	});

	const bypassReports = (config.bypassRoleIds ?? []).map(id => {
		const role = rolesCache.get(id) ?? null;
		return { id, found: Boolean(role), name: role?.name ?? null };
	});

	const suggestedBypass = (config.bypassRoleNames ?? [])
		.flatMap(name => byName.get(name.trim().toLowerCase()) ?? [])
		.map(r => ({ id: r.id, name: r.name }));

	const memberCount = Number(guild.memberCount ?? 0);

	return {
		ok: issueCount === 0,
		guildId: guild.id,
		guildName: guild.name,
		memberCount,
		messageContentWarning: memberCount >= 9000,
		okCount,
		issueCount,
		roles: roleReports,
		channels: channelReports,
		bypass: bypassReports,
		suggestedBypass,
	};
}
