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
	{
		name: 'backup',
		description: 'Резервное копирование и восстановление сервера Discord (только владелец)',
		default_member_permissions: String(1n << 3n), // Administrator
		options: [
			{
				type: 1, // SUB_COMMAND
				name: 'create',
				description: 'Создать новый снапшот сервера',
				options: [
					{
						type: 3, // STRING
						name: 'label',
						description: 'Подпись снапшота (например: Перед чисткой прав)',
						required: false,
						max_length: 100,
					},
					{
						type: 5, // BOOLEAN
						name: 'messages',
						description: 'Сохранять закрепы и инфо-каналы',
						required: false,
					},
					{
						type: 5, // BOOLEAN
						name: 'bans',
						description: 'Сохранять бан-лист',
						required: false,
					},
				],
			},
			{
				type: 1, // SUB_COMMAND
				name: 'list',
				description: 'Показать последние снапшоты сервера',
				options: [
					{
						type: 4, // INTEGER
						name: 'limit',
						description: 'Сколько показать (1–20)',
						required: false,
						min_value: 1,
						max_value: 20,
					},
				],
			},
			{
				type: 1, // SUB_COMMAND
				name: 'info',
				description: 'Подробная карточка снапшота и быстрые действия',
				options: [
					{
						type: 3, // STRING
						name: 'id',
						description: 'ID снапшота (bak_...)',
						required: true,
					},
				],
			},
			{
				type: 1, // SUB_COMMAND
				name: 'diff',
				description: 'Сравнить снапшот с живым сервером или другим снапшотом',
				options: [
					{
						type: 3, // STRING
						name: 'id',
						description: 'ID базового снапшота',
						required: true,
					},
					{
						type: 3, // STRING
						name: 'target_id',
						description: 'ID второго снапшота (оставьте пустым для сравнения с живым сервером)',
						required: false,
					},
				],
			},
			{
				type: 1, // SUB_COMMAND
				name: 'restore',
				description: 'План (dry-run) или восстановление сервера из снапшота',
				options: [
					{
						type: 3, // STRING
						name: 'id',
						description: 'ID снапшота',
						required: true,
					},
					{
						type: 3, // STRING
						name: 'mode',
						description: 'Режим восстановления',
						required: true,
						choices: [
							{ name: 'Dry-Run (только план, без изменений)', value: 'dry_run' },
							{ name: 'Repair (починить живой сервер in-place)', value: 'repair' },
							{ name: 'Selective (точечное восстановление)', value: 'selective' },
						],
					},
					{
						type: 3, // STRING
						name: 'channel_name',
						description: 'Имя канала для точечного selective-отката',
						required: false,
						max_length: 100,
					},
					{
						type: 5, // BOOLEAN
						name: 'include_messages',
						description: 'Восстанавливать закрепы/инфо-сообщения',
						required: false,
					},
				],
			},
			{
				type: 1, // SUB_COMMAND
				name: 'pin',
				description: 'Закрепить или открепить снапшот (защита от ротации)',
				options: [
					{
						type: 3, // STRING
						name: 'id',
						description: 'ID снапшота',
						required: true,
					},
					{
						type: 5, // BOOLEAN
						name: 'pinned',
						description: 'true — закрепить, false — открепить',
						required: true,
					},
				],
			},
			{
				type: 1, // SUB_COMMAND
				name: 'template-sync',
				description: 'Синхронизировать нативный Discord Server Template',
			},
			{
				type: 1, // SUB_COMMAND
				name: 'guard',
				description: 'Живой щит: статус Anti-Nuke и проверка конфиг-дрифта',
				options: [
					{
						type: 3, // STRING
						name: 'action',
						description: 'Действие',
						required: false,
						choices: [
							{ name: 'Статус Живого щита', value: 'status' },
							{ name: 'Проверить дрифт и отправить отчёт', value: 'drift-check' },
						],
					},
				],
			},
			{
				type: 1, // SUB_COMMAND
				name: 'archive',
				description: 'Инкрементальный архив избранных каналов (форум, модерация, стафф)',
				options: [
					{
						type: 3, // STRING
						name: 'action',
						description: 'Действие',
						required: false,
						choices: [
							{ name: 'Статус архива', value: 'status' },
							{ name: 'Докачать новые сообщения сейчас', value: 'sync' },
						],
					},
				],
			},
			{
				type: 1, // SUB_COMMAND
				name: 'restore-roles',
				description: 'Точечно вернуть удалённую роль прежним носителям из снапшота',
				options: [
					{
						type: 3, // STRING
						name: 'id',
						description: 'ID снапшота с данными memberRoles',
						required: true,
					},
					{
						type: 3, // STRING
						name: 'role_id',
						description: 'ID роли в снапшоте',
						required: true,
					},
					{
						type: 3, // STRING
						name: 'target_role_id',
						description: 'ID пересозданной роли на сервере (если ID изменился)',
						required: false,
					},
					{
						type: 5, // BOOLEAN
						name: 'dry_run',
						description: 'true — только расчёт (по умолчанию), false — выдать роли',
						required: false,
					},
				],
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
