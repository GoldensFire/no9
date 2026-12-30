// Определения и регистрация гильдейских слэш-команд бота SIGame.
// Используем гильдейские команды (guild.commands.set), потому что они появляются
// на сервере мгновенно (включая тестовый сервер goldensfire), без часовой задержки.

export const GUILD_COMMANDS = [
	{
		name: 'sigame',
		description: 'Проверить статус серверов SIGame (API, веб-клиент, контент-сервер)',
	},
	{
		name: 'outage',
		description: 'Управление «Режимом сбоя SIGame» (только модераторы)',
		default_member_permissions: String(1n << 13n), // ManageMessages
		options: [
			{
				type: 1, // SUB_COMMAND
				name: 'on',
				description: 'Включить режим сбоя SIGame и закрепить уведомление',
				options: [
					{
						type: 3, // STRING
						name: 'reason',
						description: 'Причина или пояснение (например: Ошибка «Плохой пакет вопросов»)',
						required: false,
						max_length: 200,
					},
				],
			},
			{
				type: 1, // SUB_COMMAND
				name: 'off',
				description: 'Выключить режим сбоя и уведомить подписчиков',
				options: [
					{
						type: 3, // STRING
						name: 'comment',
						description: 'Необязательный комментарий к восстановлению',
						required: false,
						max_length: 200,
					},
				],
			},
			{
				type: 1, // SUB_COMMAND
				name: 'status',
				description: 'Показать текущее состояние режима сбоя и число подписчиков',
			},
		],
	},
];

export async function syncGuildCommands(guild) {
	if (!guild || typeof guild.commands?.set !== 'function') {
		throw new Error('Бот не подключён к серверу Discord');
	}
	const registered = await guild.commands.set(GUILD_COMMANDS);
	return {
		ok: true,
		guildId: guild.id,
		guildName: guild.name,
		count: registered?.size ?? GUILD_COMMANDS.length,
		commands: GUILD_COMMANDS.map(c => c.name),
	};
}
