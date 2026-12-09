// Исходный словарь 338 SVG-иконок тем «Пак целиком про одно».
// В браузер целиком как JS больше не уезжает (см. web/subject-icons.js):
// scripts/build-web.js и src/server/http.js собирают из него единый SVG-спрайт
// /subject-icons.svg с кэшем immutable на год.

export const SUBJECT_ICONS = {
	// ————— Праздники (8 из HOLIDAYS в src/names.js) —————

	// Новый год: нарядная ёлка со звездой и огоньками
	'novyi god': '<path d="M12 2.2l1 2.2 2.3.3-1.7 1.5.5 2.2-2.1-1.1-2.1 1.1.5-2.2-1.7-1.5 2.3-.3z" fill="#fbbf24"/>'
		+ '<path d="M12 7.2L6.6 13.5h2.5L5.2 18.8h13.6l-3.9-5.3h2.5z" fill="#22c55e" stroke="#15803d" stroke-width="1"/>'
		+ '<rect x="10.4" y="18.8" width="3.2" height="3" rx="0.6" fill="#b45309"/>'
		+ '<circle cx="10.2" cy="12.5" r="1" fill="#ef4444"/><circle cx="14" cy="14.8" r="1" fill="#fbbf24"/>'
		+ '<circle cx="9.2" cy="16.8" r="1" fill="#38bdf8"/><circle cx="14.5" cy="17.2" r="0.9" fill="#f472b6"/>',

	// 8 марта: букет с весенним тюльпаном и мимозой
	'8 marta': '<path d="M12 21.5V12" stroke="#22c55e" stroke-width="1.8" stroke-linecap="round"/>'
		+ '<path d="M12 18.5c-3 0-5-1.8-5.5-4.2 2.4.2 4.3 1.5 5.5 3.4" fill="#4ade80"/>'
		+ '<path d="M12 17c3 0 5-1.6 5.5-4-2.4.2-4.3 1.4-5.5 3.2" fill="#22c55e"/>'
		+ '<path d="M7.5 7.8C7.5 11.4 9.5 13 12 13s4.5-1.6 4.5-5.2c0-1.9-.9-3.6-2-4.5L12 6.2 9.5 3.3c-1.1.9-2 2.6-2 4.5z" fill="#f43f5e"/>'
		+ '<path d="M10.2 5.4L12 2.4l1.8 3" fill="#fb7185"/>'
		+ '<circle cx="5.2" cy="8.5" r="1.4" fill="#facc15"/><circle cx="18.8" cy="7.5" r="1.4" fill="#fde047"/>'
		+ '<circle cx="6.2" cy="5.5" r="1.1" fill="#fde047"/><circle cx="17.8" cy="10.2" r="1.1" fill="#facc15"/>',

	// День святого Валентина: сияющее сердце со стрелой Купидона
	'den svyatogo valentina': '<path d="M12 20.6C7 17.1 3.6 13.7 3.6 9.6A4.5 4.5 0 0 1 12 7.2a4.5 4.5 0 0 1 8.4 2.4c0 4.1-3.4 7.5-8.4 11z" fill="#e11d48" stroke="#fda4af" stroke-width="0.9"/>'
		+ '<path d="M3.2 20.2L20.4 4.2" stroke="#fbbf24" stroke-width="1.6" stroke-linecap="round"/>'
		+ '<path d="M17.2 4h3.5v3.5" fill="none" stroke="#fbbf24" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>'
		+ '<path d="M8.4 9.4a1.6 1.6 0 0 1 2.2-1.4" stroke="#ffe4e6" stroke-width="1.3" stroke-linecap="round" fill="none"/>',

	// 1 апреля: яркий колпак шута с бубенцами
	'1 aprelya': '<path d="M4.5 17.5C4.5 11.5 8 7 12 7s7.5 4.5 7.5 10.5z" fill="#a855f7"/>'
		+ '<path d="M4.5 17.5C4 12.5 5.2 8.2 8.8 7.5 7 10.5 7.4 14 10 17.5z" fill="#06b6d4"/>'
		+ '<path d="M19.5 17.5c.5-5-.7-9.3-4.3-10 1.8 3 1.4 6.5-1.2 10z" fill="#f43f5e"/>'
		+ '<path d="M3.5 17.5h17v2.4a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z" fill="#fbbf24"/>'
		+ '<circle cx="4.4" cy="9.2" r="1.7" fill="#fde047"/><circle cx="12" cy="4.4" r="1.8" fill="#34d399"/><circle cx="19.6" cy="9.2" r="1.7" fill="#fb7185"/>',

	// Хэллоуин: светящийся фонарь из тыквы
	'hellouin': '<path d="M12 3.2c.4 1.6 1.5 2.4 2.4 2.4" stroke="#22c55e" stroke-width="1.9" stroke-linecap="round" fill="none"/>'
		+ '<ellipse cx="12" cy="13.8" rx="8.8" ry="6.8" fill="#f97316" stroke="#c2410c" stroke-width="1"/>'
		+ '<ellipse cx="12" cy="13.8" rx="4.4" ry="6.7" fill="none" stroke="#ea580c" stroke-width="1"/>'
		+ '<path d="M7.5 12.6l2.4-2.2 1 2.2zM16.5 12.6l-2.4-2.2-1 2.2z" fill="#fef08a"/>'
		+ '<path d="M7.4 16l1.7 1.4 1.4-1.2 1.5 1.3 1.5-1.3 1.4 1.2 1.7-1.4-1.2 2.4-3.4.5-3.4-.5z" fill="#fef08a"/>',

	// 23 февраля: золотая защитная звезда
	'23 fevralya': '<path d="M12 2.4l2.8 5.9 6.5.9-4.7 4.5 1.2 6.5L12 17l-5.8 3.2 1.2-6.5-4.7-4.5 6.5-.9z" fill="#dc2626" stroke="#fbbf24" stroke-width="1.3" stroke-linejoin="round"/>'
		+ '<path d="M12 6.8l1.5 3.1 3.4.5-2.5 2.4.6 3.4-3-1.6-3 1.6.6-3.4-2.5-2.4 3.4-.5z" fill="#fbbf24"/>',

	// День Победы: георгиевская лента и салют
	'den pobedy': '<path d="M3.5 17.5L14.5 6.5l5.5 5.5-11 11z" fill="#f97316" stroke="#18181b" stroke-width="1.2"/>'
		+ '<path d="M5.5 19.5l11-11M7.5 21.5l11-11" stroke="#18181b" stroke-width="1.7"/>'
		+ '<circle cx="6.2" cy="6.2" r="1.4" fill="#fbbf24"/><path d="M6.2 2.5v1.6M6.2 8.3v1.6M2.5 6.2h1.6M8.3 6.2h1.6M3.6 3.6l1.1 1.1M7.7 7.7l1.1 1.1" stroke="#fde047" stroke-width="1.3" stroke-linecap="round"/>',

	// Пасха: расписное пасхальное яйцо
	'pasha': '<path d="M12 2.8C8.2 2.8 5.4 8.2 5.4 13.6c0 4.4 2.9 7.6 6.6 7.6s6.6-3.2 6.6-7.6c0-5.4-2.8-10.8-6.6-10.8z" fill="#f472b6" stroke="#db2777" stroke-width="1"/>'
		+ '<path d="M5.8 11.4l2.1-1.6 2 1.6 2.1-1.6 2.1 1.6 2-1.6 2.1 1.6" fill="none" stroke="#fef08a" stroke-width="1.6" stroke-linejoin="round"/>'
		+ '<path d="M6 15.8h12" stroke="#38bdf8" stroke-width="2.2"/>'
		+ '<circle cx="9.2" cy="15.8" r="0.9" fill="#fef08a"/><circle cx="12" cy="15.8" r="0.9" fill="#fef08a"/><circle cx="14.8" cy="15.8" r="0.9" fill="#fef08a"/>',

	// ————— Топ-50 самых частых тем —————

	// Футбол: классический футбольный мяч
	'futbol': '<circle cx="12" cy="12" r="9.2" fill="#f1f5f9" stroke="#334155" stroke-width="1.5"/>'
		+ '<polygon points="12,7.4 15.8,10.2 14.3,14.6 9.7,14.6 8.2,10.2" fill="#1e293b"/>'
		+ '<path d="M12 2.8v4.6M15.8 10.2l4.8-1.4M14.3 14.6l3.2 4.3M9.7 14.6l-3.2 4.3M8.2 10.2L3.4 8.8" stroke="#334155" stroke-width="1.3"/>'
		+ '<path d="M9.6 3.1l2.4 1.3 2.4-1.3M20.3 9l-1 2.5 1.3 2.2M17 19.6l-2.6-.7-2.4 1.9-2.4-1.9-2.6.7M3.7 9l1 2.5-1.3 2.2" fill="none" stroke="#475569" stroke-width="1.1"/>',

	// Dota: алый квадрат с рекой и двумя базами
	'dota': '<rect x="3" y="3" width="18" height="18" rx="3" fill="#dc2626" stroke="#991b1b" stroke-width="1.2"/>'
		+ '<path d="M6.4 6.6L17.4 17.6" stroke="#fee2e2" stroke-width="2.9" stroke-linecap="round"/>'
		+ '<path d="M15.2 6.8l2 2M6.8 15.2l2 2" stroke="#fca5a5" stroke-width="2.4" stroke-linecap="round"/>',

	// League of Legends: золотая эмблема L на бирюзовом щите
	'league of legends': '<circle cx="12" cy="12" r="9" fill="#0f2942" stroke="#eab308" stroke-width="1.7"/>'
		+ '<path d="M8.8 6.5h2.9v9.4h4.5v2.3H8.8z" fill="#facc15"/>'
		+ '<path d="M7.8 6.5h4.2M7.8 18.2h8.8" stroke="#fef08a" stroke-width="1" stroke-linecap="round"/>',

	// Наруто: спираль листа Конохи
	'naruto': '<circle cx="12" cy="12" r="9" fill="#1e293b" stroke="#f97316" stroke-width="1.6"/>'
		+ '<path d="M13 12.2a1.6 1.6 0 1 1-1.6-1.6 3.1 3.1 0 0 1 3.1 3.1 4.8 4.8 0 0 1-4.8 4.8c-2.8 0-4.9-2.1-4.9-4.9 0-3.2 2.5-5.8 6.2-5.8 2.4 0 4.5.9 6.6-1.2" fill="none" stroke="#fb923c" stroke-width="1.8" stroke-linecap="round"/>'
		+ '<path d="M5.4 16.5L3.6 18.8" stroke="#fb923c" stroke-width="1.7" stroke-linecap="round"/>',

	// Мемы: тролл-улыбка в солнечном круге
	'memy': '<circle cx="12" cy="12" r="9" fill="#facc15" stroke="#ca8a04" stroke-width="1.3"/>'
		+ '<path d="M7.5 10c.7-1.1 1.9-1.1 2.6 0M13.9 10c.7-1.1 1.9-1.1 2.6 0" fill="none" stroke="#1e293b" stroke-width="1.8" stroke-linecap="round"/>'
		+ '<path d="M6.8 13.6c1.6 3.8 8.8 3.8 10.4 0z" fill="#ffffff" stroke="#1e293b" stroke-width="1.4" stroke-linejoin="round"/>'
		+ '<path d="M10.2 13.8v2.6M13.8 13.8v2.6" stroke="#1e293b" stroke-width="1.1"/>',

	// История: античная мраморная колонна
	'istoriya': '<path d="M4.5 6.2h15v2.2h-15zM5.5 18.4h13v2.4h-13z" fill="#d97706"/>'
		+ '<path d="M7.2 8.4h9.6v10H7.2z" fill="#fde68a" stroke="#b45309" stroke-width="1.2"/>'
		+ '<path d="M10 8.8v9.2M14 8.8v9.2" stroke="#d97706" stroke-width="1.2"/>'
		+ '<circle cx="5.2" cy="7.3" r="1.4" fill="#f59e0b"/><circle cx="18.8" cy="7.3" r="1.4" fill="#f59e0b"/>',

	// Гарри Поттер: круглые очки и шрам-молния
	'garri potter': '<path d="M13 2.5L10.6 7h2.3l-1.5 3.6 3.4-4.5h-2.1z" fill="#facc15"/>'
		+ '<circle cx="7.4" cy="15.2" r="4" fill="none" stroke="#a855f7" stroke-width="1.9"/>'
		+ '<circle cx="16.6" cy="15.2" r="4" fill="none" stroke="#a855f7" stroke-width="1.9"/>'
		+ '<path d="M11.4 15.2h1.2M3.4 14.5l-1.2-.8M20.6 14.5l1.2-.8" stroke="#c084fc" stroke-width="1.7" stroke-linecap="round"/>',

	// Counter-Strike: прицел-эмблема в стиле CS
	'counter strike': '<circle cx="12" cy="12" r="8.6" fill="#1e293b" stroke="#f59e0b" stroke-width="1.6"/>'
		+ '<circle cx="12" cy="12" r="3.6" fill="none" stroke="#fbbf24" stroke-width="1.5"/>'
		+ '<path d="M12 2.4v4.4M12 17.2v4.4M2.4 12h4.4M17.2 12h4.4" stroke="#f59e0b" stroke-width="1.8" stroke-linecap="round"/>'
		+ '<circle cx="12" cy="12" r="1.1" fill="#ef4444"/>',

	// Warcraft: синий щит Альянса и золотая буква W
	'warcraft': '<path d="M12 2.6l7.6 2.8v6.2c0 4.6-3.2 8.4-7.6 9.8-4.4-1.4-7.6-5.2-7.6-9.8V5.4z" fill="#1d4ed8" stroke="#facc15" stroke-width="1.6"/>'
		+ '<path d="M7.2 8.4l1.8 7.4L12 10.6l3 5.2 1.8-7.4" fill="none" stroke="#fde047" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',

	// География: планета с материками
	'geografiya': '<circle cx="12" cy="12" r="9" fill="#0284c7" stroke="#38bdf8" stroke-width="1.3"/>'
		+ '<path d="M7 6.8c2 .4 3.4 1.6 3 3.2-.4 1.5-2.6 1.5-2.4 3.2.2 1.6 2.2 2.4 1.6 4.4-1.8-.8-3.6-2.8-3.8-5.4-.2-2.2.5-4.1 1.6-5.4z" fill="#4ade80"/>'
		+ '<path d="M14.2 5.4c2 .6 3.8 2.4 4.2 4.6-1.4.4-2.8.2-3.4 1.2-.8 1.2.4 2.8-.6 4.4-.8 1.2-2.2 1.6-2.4 1 .4-1.6-.6-3.2.2-4.8.8-1.4 2.4-2.2 1.4-4-.4-.8.1-1.8.6-2.4z" fill="#22c55e"/>',

	// Рэп: студийный микрофон с золотой решёткой
	'rep': '<rect x="8.2" y="3.2" width="7.6" height="10.4" rx="3.8" fill="#eab308" stroke="#ca8a04" stroke-width="1.2"/>'
		+ '<path d="M8.5 7.4h7M8.5 10h7" stroke="#713f12" stroke-width="1.2"/>'
		+ '<path d="M5.6 10.6a6.4 6.4 0 0 0 12.8 0M12 17v3.8M8.8 20.8h6.4" fill="none" stroke="#94a3b8" stroke-width="1.8" stroke-linecap="round"/>',

	// Знаменитости: золотая звезда Аллеи славы
	'znamenitosti': '<path d="M12 2.4l2.8 6 6.6.8-4.8 4.6 1.2 6.6L12 17.2l-5.8 3.2 1.2-6.6-4.8-4.6 6.6-.8z" fill="#f59e0b" stroke="#fde047" stroke-width="1.2" stroke-linejoin="round"/>'
		+ '<circle cx="12" cy="12.2" r="2.2" fill="#fffbeb"/>',

	// Русский рэп: бейсболка с козырьком и цепью
	'russkii rep': '<path d="M4.5 13.8a7.2 7.2 0 0 1 14.4 0H4.5z" fill="#ef4444"/>'
		+ '<path d="M4.5 13.8h16.2c.8 0 1.3.7 1 1.4l-.6 1.2H4.5z" fill="#1e293b"/>'
		+ '<circle cx="11.7" cy="6.4" r="1.2" fill="#fbbf24"/>'
		+ '<path d="M8 18.6c1.5 1.8 6.5 1.8 8 0" fill="none" stroke="#fbbf24" stroke-width="1.8" stroke-linecap="round"/>',

	// ДжоДжо: звезда Джостаров и молния
	'dzhodzho': '<path d="M12 2.4l2.6 5.8 6.2.8-4.6 4.4 1.2 6.2-5.4-3-5.4 3 1.2-6.2L3.2 9l6.2-.8z" fill="#d946ef" stroke="#f0abfc" stroke-width="1.2"/>'
		+ '<path d="M8.8 10.2h6.4l-4.2 3.8h4.2" fill="none" stroke="#fef08a" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',

	// Рок-музыка: электрогитара
	'rok muzyka': '<path d="M17.2 3.2l3.6 3.6-1.8 1.8-1-1-5.4 5.4c1.4 2.2.8 5.2-1.2 6.8-2.2 1.8-5.6 1.5-7.4-.6-1.6-1.9-1.4-4.8.4-6.6 1.4-1.4 3.6-1.8 5.4-1l5.4-5.4-1-1z" fill="#ef4444" stroke="#fca5a5" stroke-width="1.1"/>'
		+ '<circle cx="8" cy="16.2" r="1.6" fill="#1e293b"/>',

	// Genshin Impact: четырёхлучевой примогем
	'genshin impact': '<path d="M12 2.2L14.8 9.2L21.8 12L14.8 14.8L12 21.8L9.2 14.8L2.2 12L9.2 9.2z" fill="#38bdf8" stroke="#e0f2fe" stroke-width="1.2"/>'
		+ '<path d="M12 6.2L13.5 10.5L17.8 12L13.5 13.5L12 17.8L10.5 13.5L6.2 12L10.5 10.5z" fill="#bae6fd"/>',

	// Игра престолов: железная корона с острыми мечами
	'igra prestolov': '<path d="M4 18.6L5.5 7.5l4 4.2L12 4.2l2.5 7.5 4-4.2 1.5 11.1z" fill="#94a3b8" stroke="#e2e8f0" stroke-width="1.2" stroke-linejoin="round"/>'
		+ '<rect x="4" y="18.2" width="16" height="2.6" rx="0.8" fill="#475569"/>'
		+ '<circle cx="12" cy="15.2" r="1.3" fill="#ef4444"/>',

	// Marvel: щит супергероя со звездой
	'marvel': '<circle cx="12" cy="12" r="9.2" fill="#dc2626"/>'
		+ '<circle cx="12" cy="12" r="6.8" fill="#f8fafc"/>'
		+ '<circle cx="12" cy="12" r="4.6" fill="#2563eb"/>'
		+ '<path d="M12 8.2l1 2.5 2.7.2-2.1 1.7.7 2.6-2.3-1.5-2.3 1.5.7-2.6-2.1-1.7 2.7-.2z" fill="#ffffff"/>',

	// PUBG: легендарный шлем 3-го уровня
	'pubg': '<path d="M5 13.5a7 7 0 0 1 14 0v5.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 19z" fill="#475569" stroke="#cbd5e1" stroke-width="1.3"/>'
		+ '<rect x="7" y="11" width="10" height="4.2" rx="1.2" fill="#0f172a" stroke="#f59e0b" stroke-width="1.2"/>'
		+ '<path d="M10.5 13.1h3" stroke="#fbbf24" stroke-width="1.5" stroke-linecap="round"/>',

	// Поп-музыка: сверкающий диско-шар
	'pop muzyka': '<path d="M12 2.2v2.4" stroke="#f472b6" stroke-width="1.6"/>'
		+ '<circle cx="12" cy="13" r="8" fill="#ec4899" stroke="#fbcfe8" stroke-width="1.2"/>'
		+ '<path d="M4.2 13h15.6M6 8.5h12M6 17.5h12M12 5a10 10 0 0 0 0 16M12 5a10 10 0 0 1 0 16" fill="none" stroke="#fce7f3" stroke-width="1"/>',

	// Реслинг: чемпионский пояс
	'resling': '<rect x="2.4" y="8.8" width="19.2" height="6.4" rx="1.6" fill="#1e293b" stroke="#64748b" stroke-width="1.2"/>'
		+ '<ellipse cx="12" cy="12" rx="4.4" ry="5.2" fill="#facc15" stroke="#b45309" stroke-width="1.3"/>'
		+ '<circle cx="6" cy="12" r="1.4" fill="#fbbf24"/><circle cx="18" cy="12" r="1.4" fill="#fbbf24"/>'
		+ '<circle cx="12" cy="12" r="1.5" fill="#dc2626"/>',

	// Haxball: круглый диск-игрок на зелёном поле
	'haxball': '<rect x="2.6" y="4.6" width="18.8" height="14.8" rx="2.4" fill="#15803d" stroke="#86efac" stroke-width="1.3"/>'
		+ '<circle cx="9.2" cy="12" r="3.6" fill="#ef4444" stroke="#ffffff" stroke-width="1.6"/>'
		+ '<circle cx="16.4" cy="12" r="2.2" fill="#f8fafc" stroke="#1e293b" stroke-width="1.2"/>',

	// Overwatch: культовый разорванный круг с оранжевой дугой
	'overwatch': '<path d="M6.4 6.4a8 8 0 0 1 11.2 0" fill="none" stroke="#f97316" stroke-width="2.6" stroke-linecap="round"/>'
		+ '<path d="M18.6 8a8 8 0 1 1-13.2 0" fill="none" stroke="#cbd5e1" stroke-width="2.4" stroke-linecap="round"/>'
		+ '<path d="M7.5 16.5l3.6-4.2V7.6M16.5 16.5l-3.6-4.2V7.6" fill="none" stroke="#e2e8f0" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',

	// Автомобили: спортивный силуэт авто
	'avtomobili': '<path d="M3.4 13.8l2-4.6A2.2 2.2 0 0 1 7.4 8h9.2a2.2 2.2 0 0 1 2 1.2l2 4.6v4.2h-2.2a2.2 2.2 0 0 1-4.4 0H10a2.2 2.2 0 0 1-4.4 0H3.4z" fill="#ef4444" stroke="#fca5a5" stroke-width="1.1"/>'
		+ '<path d="M7 10.2h10l1.2 2.8H5.8z" fill="#bae6fd"/>'
		+ '<circle cx="7.8" cy="17.8" r="2" fill="#1e293b" stroke="#cbd5e1" stroke-width="1.1"/>'
		+ '<circle cx="16.2" cy="17.8" r="2" fill="#1e293b" stroke="#cbd5e1" stroke-width="1.1"/>',

	// Dark Souls: костёр с витым мечом
	'dark souls': '<path d="M12 19.6c-4 0-6.5-2.6-6.5-6 0-3.1 2.2-5 3.6-6.8-.2 2.2.8 3.2 1.8 3.2C11.4 7.5 13 5.4 14 3.4c1.6 2.6 4.5 5.4 4.5 10.2 0 3.4-2.5 6-6.5 6z" fill="#f97316"/>'
		+ '<path d="M12 19.6c-2 0-3.4-1.4-3.4-3.2 0-2 1.6-3.4 3.4-5 1.8 1.6 3.4 3 3.4 5 0 1.8-1.4 3.2-3.4 3.2z" fill="#fde047"/>'
		+ '<path d="M15.4 4.6L9.4 19.2M12.6 6.2l3.6 1.5" stroke="#cbd5e1" stroke-width="1.7" stroke-linecap="round"/>',

	// Dead by Daylight: пять кровавых засечек
	'dead by daylight': '<path d="M4.6 5.2v13.6M8.8 4.4v15.2M13 4.8v14.4M17.2 5.4v13.2" stroke="#ef4444" stroke-width="2.2" stroke-linecap="round"/>'
		+ '<path d="M3.2 15.6L20.8 8.4" stroke="#fca5a5" stroke-width="2.2" stroke-linecap="round"/>',

	// Ван-Пис: соломенная шляпа Луффи
	'van pis': '<path d="M6.2 14.2a5.8 5.8 0 0 1 11.6 0z" fill="#facc15" stroke="#ca8a04" stroke-width="1.2"/>'
		+ '<path d="M6.4 12.6h11.2v2H6.4z" fill="#dc2626"/>'
		+ '<ellipse cx="12" cy="15.2" rx="9.4" ry="2.6" fill="#fde047" stroke="#ca8a04" stroke-width="1.2"/>',

	// Ведьмак: медальон волка
	'vedmak': '<path d="M12 20.6L5.2 14l1.2-7.8 3.2 3.2L12 7.8l2.4 1.6 3.2-3.2 1.2 7.8z" fill="#94a3b8" stroke="#e2e8f0" stroke-width="1.2" stroke-linejoin="round"/>'
		+ '<path d="M8.5 12.8l2 1M15.5 12.8l-2 1" stroke="#ef4444" stroke-width="1.8" stroke-linecap="round"/>'
		+ '<path d="M10.2 16.5l1.8 1.5 1.8-1.5" fill="none" stroke="#1e293b" stroke-width="1.3"/>',

	// Зарубежная музыка: виниловая пластинка с бирюзовой этикеткой
	'zarubezhnaya muzyka': '<circle cx="12" cy="12" r="9.2" fill="#1e293b" stroke="#64748b" stroke-width="1.3"/>'
		+ '<circle cx="12" cy="12" r="6.2" fill="none" stroke="#475569" stroke-width="0.9"/>'
		+ '<circle cx="12" cy="12" r="3.4" fill="#06b6d4"/>'
		+ '<circle cx="12" cy="12" r="1.1" fill="#0f172a"/>',

	// Lineage 2: скрещённый двуручный меч и лазурный кристалл
	'lineage': '<path d="M12 2.4l3 4.8-3 14.4-3-14.4z" fill="#38bdf8" stroke="#bae6fd" stroke-width="1.1"/>'
		+ '<path d="M6.4 15.2h11.2" stroke="#f59e0b" stroke-width="2.4" stroke-linecap="round"/>'
		+ '<circle cx="12" cy="15.2" r="1.8" fill="#fbbf24"/>',

	// Искусство: палитра художника с красками
	'iskusstvo': '<path d="M12 3a9 9 0 1 0 0 18c1.5 0 2.5-1 2.5-2.2 0-.6-.2-1.1-.5-1.5-.3-.4-.5-.8-.5-1.3 0-1 .8-1.8 1.8-1.8h2.2a3.5 3.5 0 0 0 3.5-3.5C21 6.2 17 3 12 3z" fill="#e2b98a" stroke="#b45309" stroke-width="1.2"/>'
		+ '<circle cx="7.8" cy="10.2" r="1.4" fill="#ef4444"/><circle cx="11.2" cy="7.2" r="1.4" fill="#eab308"/>'
		+ '<circle cx="15.2" cy="8.2" r="1.4" fill="#3b82f6"/><circle cx="8.2" cy="14.4" r="1.4" fill="#22c55e"/>',

	// Osu!: розовый ритм-круг с кольцом
	'osu': '<circle cx="12" cy="12" r="9" fill="#ec4899" stroke="#fbcfe8" stroke-width="2"/>'
		+ '<circle cx="12" cy="12" r="5.2" fill="none" stroke="#ffffff" stroke-width="1.8"/>'
		+ '<circle cx="12" cy="12" r="1.7" fill="#ffffff"/>',

	// Великая Отечественная война: орденская красная звезда на золотых лучах
	'velikaya russkaya voina': '<path d="M12 2.2l1.8 4.2 4.6-1.4-1.4 4.6 4.2 1.8-4.2 1.8 1.4 4.6-4.6-1.4-1.8 4.2-1.8-4.2-4.6 1.4 1.4-4.6-4.2-1.8 4.2-1.8-1.4-4.6 4.6 1.4z" fill="#f59e0b"/>'
		+ '<path d="M12 5.4l1.8 4 4.3.5-3.2 2.9.8 4.3-3.7-2.1-3.7 2.1.8-4.3-3.2-2.9 4.3-.5z" fill="#dc2626"/>',

	// Живопись: картина в золотой раме с пейзажем
	'zhivopis': '<rect x="3" y="4.2" width="18" height="15.6" rx="1.6" fill="#0ea5e9" stroke="#d97706" stroke-width="2"/>'
		+ '<path d="M4.2 17.8l4.8-5.6 3.6 3.4 2.8-3 4.4 5.2z" fill="#16a34a"/>'
		+ '<circle cx="16.2" cy="8.4" r="1.8" fill="#fef08a"/>',

	// История России: купол храма с золотым шпилем
	'istoriya rossii': '<path d="M12 2.6v3.2" stroke="#fbbf24" stroke-width="1.7" stroke-linecap="round"/>'
		+ '<path d="M12 5.8c-3.8 2.4-5.4 5.2-4.6 8.4h9.2c.8-3.2-.8-6-4.6-8.4z" fill="#f59e0b" stroke="#fde047" stroke-width="1"/>'
		+ '<rect x="6.6" y="14.2" width="10.8" height="6.8" rx="0.8" fill="#dc2626" stroke="#fca5a5" stroke-width="1"/>'
		+ '<path d="M10.4 21v-3.8a1.6 1.6 0 0 1 3.2 0V21" fill="#fef08a"/>',

	// Когда плачут цикады: тесак Рены с алым бликом
	'kogda plachut cikady': '<path d="M5.2 4.5h9.6v10.4a2.2 2.2 0 0 1-2.2 2.2H5.2z" fill="#cbd5e1" stroke="#64748b" stroke-width="1.2"/>'
		+ '<circle cx="12.2" cy="7.2" r="1.1" fill="#ef4444"/>'
		+ '<rect x="5.6" y="16.8" width="3.2" height="4.4" rx="0.8" fill="#78350f"/>'
		+ '<path d="M5.4 12.2c2.5.4 4.5 2 6.8 4.4" stroke="#dc2626" stroke-width="2" stroke-linecap="round"/>',

	// Программирование: угловые скобки кода </>
	'programmirovanie': '<path d="M8.4 7.2L3.4 12l5 4.8M15.6 7.2l5 4.8-5 4.8" fill="none" stroke="#38bdf8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'
		+ '<path d="M13.6 5.4l-3.2 13.2" stroke="#a855f7" stroke-width="2.1" stroke-linecap="round"/>',

	// Русский рок: знак козы на тёмно-красном круге
	'russkii rok': '<path d="M7 14V5.6a1.4 1.4 0 0 1 2.8 0V11h1.4V9.4a1.3 1.3 0 0 1 2.6 0V11h1.4V6.2a1.4 1.4 0 0 1 2.8 0v8.2c0 3.6-2.4 6.2-5.6 6.2H11c-2.6 0-4-1.8-4-4.2z" fill="#f97316" stroke="#fed7aa" stroke-width="1.1"/>'
		+ '<path d="M7 13.2h5.2" stroke="#7c2d12" stroke-width="1.4" stroke-linecap="round"/>',

	// Формула-1: клетчатый финишный флаг
	'formula': '<path d="M4.8 3.6v17.2" stroke="#94a3b8" stroke-width="2" stroke-linecap="round"/>'
		+ '<path d="M5.8 4.2h14v9.4h-14z" fill="#f8fafc" stroke="#475569" stroke-width="1.2"/>'
		+ '<rect x="5.8" y="4.2" width="3.5" height="3.1" fill="#0f172a"/><rect x="12.8" y="4.2" width="3.5" height="3.1" fill="#0f172a"/>'
		+ '<rect x="9.3" y="7.3" width="3.5" height="3.1" fill="#0f172a"/><rect x="16.3" y="7.3" width="3.5" height="3.1" fill="#0f172a"/>'
		+ '<rect x="5.8" y="10.4" width="3.5" height="3.1" fill="#0f172a"/><rect x="12.8" y="10.4" width="3.5" height="3.1" fill="#0f172a"/>',

	// Hearthstone: синяя руна-спираль в золотом камне
	'hearthstone': '<ellipse cx="12" cy="12" rx="7.6" ry="9.2" fill="#f59e0b" stroke="#fef08a" stroke-width="1.3"/>'
		+ '<path d="M12 6.8a5.2 5.2 0 1 0 5.2 5.2c0-2.1-1.6-3.6-3.6-3.6a2.4 2.4 0 0 0-2.4 2.4 1.4 1.4 0 0 0 2.6.6" fill="none" stroke="#0284c7" stroke-width="2.1" stroke-linecap="round"/>',

	// K-pop: светящийся лайтстик-сердце
	'k pop': '<rect x="10.8" y="13.2" width="2.4" height="8" rx="1.2" fill="#cbd5e1"/>'
		+ '<circle cx="12" cy="8.8" r="6" fill="#ec4899" stroke="#f9a8d4" stroke-width="1.3"/>'
		+ '<path d="M12 11.4L9.3 8.8a1.9 1.9 0 0 1 2.7-2.6 1.9 1.9 0 0 1 2.7 2.6z" fill="#ffffff"/>',

	// Mass Effect: полоса N7
	'mass effect': '<rect x="2.6" y="4.8" width="18.8" height="14.4" rx="2.4" fill="#0f172a" stroke="#64748b" stroke-width="1.2"/>'
		+ '<path d="M5.5 15.8V8.2l4.8 7.6V8.2" fill="none" stroke="#f8fafc" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
		+ '<path d="M13 8.2h5.4l-3.2 7.6" fill="none" stroke="#ef4444" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',

	// The Elder Scrolls: драконий знак Империи
	'the elder scrolls': '<path d="M12 2.4l5.8 8.2-3 2.4 3.2 4.6-6 4-6-4 3.2-4.6-3-2.4z" fill="#cbd5e1" stroke="#475569" stroke-width="1.2" stroke-linejoin="round"/>'
		+ '<path d="M12 5.6v12.8M8.8 10.6h6.4" stroke="#1e293b" stroke-width="1.4" stroke-linecap="round"/>',

	// Touhou Project: красно-белая сфера инь-ян
	'touhou project': '<circle cx="12" cy="12" r="9" fill="#f8fafc" stroke="#dc2626" stroke-width="1.5"/>'
		+ '<path d="M12 3a9 9 0 0 1 0 18 4.5 4.5 0 0 1 0-9 4.5 4.5 0 0 0 0-9z" fill="#dc2626"/>'
		+ '<circle cx="12" cy="7.5" r="1.6" fill="#f8fafc"/><circle cx="12" cy="16.5" r="1.6" fill="#dc2626"/>',

	// Бесконечное лето: зелёный пионерский автобус/лагерные ворота и солнце
	'beskonechnoe leto': '<circle cx="12" cy="11" r="6.8" fill="#fbbf24"/>'
		+ '<path d="M3 16.2c3-2.4 6-2.4 9 0s6 2.4 9 0v3.6H3z" fill="#22c55e"/>'
		+ '<path d="M9.6 15.5l2.4-7.4 2.4 7.4" fill="none" stroke="#ef4444" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',

	// Вторая мировая война: силуэт танка
	'vtoraya mirovaya voina': '<path d="M14 9.2h7" stroke="#65a30d" stroke-width="2" stroke-linecap="round"/>'
		+ '<rect x="7" y="7.2" width="7.4" height="4.4" rx="1.4" fill="#65a30d" stroke="#bef264" stroke-width="1"/>'
		+ '<path d="M4.2 11.6h14.4l2 3.2H3z" fill="#4d7c0f"/>'
		+ '<rect x="3.2" y="14.6" width="17.6" height="4.4" rx="2.2" fill="#334155" stroke="#94a3b8" stroke-width="1.2"/>'
		+ '<circle cx="6.8" cy="16.8" r="1" fill="#cbd5e1"/><circle cx="12" cy="16.8" r="1" fill="#cbd5e1"/><circle cx="17.2" cy="16.8" r="1" fill="#cbd5e1"/>',

	// Исторические личности: лавровый венок с бюстом
	'istoricheskie lichnosti': '<circle cx="12" cy="8.4" r="3.4" fill="#eab308"/>'
		+ '<path d="M6.8 18.8a5.2 5.2 0 0 1 10.4 0z" fill="#ca8a04"/>'
		+ '<path d="M4.6 15.6C3 12 4 7.4 7.2 5.2M19.4 15.6C21 12 20 7.4 16.8 5.2" fill="none" stroke="#22c55e" stroke-width="1.8" stroke-linecap="round"/>',

	// Математика: символ Пи на доске
	'matematika': '<rect x="3" y="3.8" width="18" height="16.4" rx="2.4" fill="#1e3a8a" stroke="#60a5fa" stroke-width="1.3"/>'
		+ '<path d="M6.8 8.6h10.4M9.6 8.6v7.4M14.4 8.6v6.2c0 1 .6 1.5 1.5 1.4" fill="none" stroke="#f8fafc" stroke-width="2" stroke-linecap="round"/>',

	// Русская музыка: балалайка-треугольник
	'russkaya muzyka': '<path d="M12 9.4l7.6 10.8H4.4z" fill="#f59e0b" stroke="#b45309" stroke-width="1.2" stroke-linejoin="round"/>'
		+ '<path d="M12 9.4V3.2" stroke="#78350f" stroke-width="2.2" stroke-linecap="round"/>'
		+ '<circle cx="12" cy="15.4" r="1.8" fill="#451a03"/>',

	// Хонкай: Стар Рейл: золотой звёздный билет экспресса
	'honkai': '<rect x="3" y="6.8" width="18" height="10.4" rx="2" fill="#f59e0b" stroke="#fef08a" stroke-width="1.3"/>'
		+ '<circle cx="3" cy="12" r="2" fill="#0f172a"/><circle cx="21" cy="12" r="2" fill="#0f172a"/>'
		+ '<path d="M12 8.2l1.2 2.6 2.8.4-2 2 .5 2.8-2.5-1.4-2.5 1.4.5-2.8-2-2 2.8-.4z" fill="#1e293b"/>',

	// Escape from Tarkov: тактический прицел и жетон
	'escape from tarkov': '<rect x="6.2" y="3.2" width="11.6" height="17.6" rx="4.2" fill="#64748b" stroke="#cbd5e1" stroke-width="1.4"/>'
		+ '<circle cx="12" cy="6.4" r="1.2" fill="#0f172a"/>'
		+ '<path d="M8.8 11.4h6.4M8.8 14.4h4.4" stroke="#fde047" stroke-width="1.6" stroke-linecap="round"/>',

	// Fortnite: боевой автобус / дельтаплан с синим шаром
	'fortnite': '<circle cx="12" cy="8.4" r="5.2" fill="#3b82f6" stroke="#93c5fd" stroke-width="1.3"/>'
		+ '<path d="M8.4 13l1.6 3.6h4l1.6-3.6" fill="none" stroke="#cbd5e1" stroke-width="1.4"/>'
		+ '<rect x="8.8" y="16.4" width="6.4" height="4.2" rx="1" fill="#eab308"/>',

	// Minecraft: изометрический куб травы и земли
	'minecraft': '<polygon points="12,3 20,7.5 12,12 4,7.5" fill="#4ade80" stroke="#166534" stroke-width="1"/>'
		+ '<polygon points="4,7.5 12,12 12,21 4,16.5" fill="#92400e" stroke="#451a03" stroke-width="1"/>'
		+ '<polygon points="20,7.5 12,12 12,21 20,16.5" fill="#78350f" stroke="#451a03" stroke-width="1"/>'
		+ '<path d="M4 10l2.5 1.4 2.5-.6 3 1.8 3-1.8 2.5.6L20 10" fill="none" stroke="#22c55e" stroke-width="2"/>',

	// Rainbow Six Siege: цифра 6 с пистолетом внутри
	'rainbow six siege': '<rect x="3.4" y="3.4" width="17.2" height="17.2" rx="3" fill="#1e293b" stroke="#94a3b8" stroke-width="1.4"/>'
		+ '<path d="M15.4 7.4H11a2.6 2.6 0 0 0-2.6 2.6v4.6a3.4 3.4 0 1 0 6.8 0 3.2 3.2 0 0 0-3.2-3.2H8.4" fill="none" stroke="#f8fafc" stroke-width="2.2" stroke-linecap="round"/>',

	// Valorant: фирменный знак V
	'valorant': '<rect x="3" y="3" width="18" height="18" rx="3.4" fill="#ff4655"/>'
		+ '<path d="M6.4 8.2l5.2 7.6H9.2L6.4 11.6zM17.6 8.2v3.4l-2.4 3.6h-2.4z" fill="#ffffff"/>',

	// Атака титанов: Крылья Свободы
	'ataka titanov': '<path d="M12 20V5.2" stroke="#94a3b8" stroke-width="1.6"/>'
		+ '<path d="M11.6 6.2C7.4 6.2 4.2 8.2 3.2 11c2.4-.2 4.6.4 6.2 1.6-2 .2-3.8 1-4.8 2.4 2.2 0 4.8.4 7 2z" fill="#f8fafc" stroke="#94a3b8" stroke-width="0.9"/>'
		+ '<path d="M12.4 6.2c4.2 0 7.4 2 8.4 4.8-2.4-.2-4.6.4-6.2 1.6 2 .2 3.8 1 4.8 2.4-2.2 0-4.8.4-7 2z" fill="#3b82f6" stroke="#1d4ed8" stroke-width="0.9"/>',

	// Гражданская оборона: кассетная плёнка и панк-молния
	'grazhdanskaya oborona': '<rect x="3" y="6" width="18" height="12" rx="2" fill="#27272a" stroke="#ef4444" stroke-width="1.5"/>'
		+ '<circle cx="8.4" cy="12" r="2.2" fill="none" stroke="#f8fafc" stroke-width="1.5"/>'
		+ '<circle cx="15.6" cy="12" r="2.2" fill="none" stroke="#f8fafc" stroke-width="1.5"/>'
		+ '<path d="M8.4 15.8h7.2" stroke="#ef4444" stroke-width="1.6" stroke-linecap="round"/>',

	// Еда: сочный бургер
	'eda': '<path d="M4.2 11a7.8 5.2 0 0 1 15.6 0z" fill="#f59e0b"/>'
		+ '<path d="M3.6 13.4c1.4-.9 2.8.9 4.2 0s2.8.9 4.2 0 2.8.9 4.2 0 2.8.9 4.2 0" fill="none" stroke="#22c55e" stroke-width="2" stroke-linecap="round"/>'
		+ '<rect x="4.2" y="14.6" width="15.6" height="2.4" rx="1.2" fill="#7c2d12"/>'
		+ '<path d="M4.6 17.6h14.8a1.8 1.8 0 0 1-1.8 1.8H6.4a1.8 1.8 0 0 1-1.8-1.8z" fill="#d97706"/>',

	// Звёздные войны: скрещённые световые мечи
	'zvezdnye voiny': '<path d="M5 19L18.6 5.4" stroke="#38bdf8" stroke-width="2.4" stroke-linecap="round"/>'
		+ '<path d="M19 19L5.4 5.4" stroke="#ef4444" stroke-width="2.4" stroke-linecap="round"/>'
		+ '<path d="M4.4 19.6l3-3M19.6 19.6l-3-3" stroke="#94a3b8" stroke-width="3" stroke-linecap="round"/>',

	// Классическая музыка: золотой скрипичный ключ
	'klassicheskaya muzyka': '<path d="M13.2 19.6c0 1.4-1.2 2.2-2.4 2.2s-2.2-.9-2.2-2c0-1 .8-1.6 1.6-1.6V6.2c0-2 1.2-3.4 2.4-3.4 1.3 0 2 1.2 2 2.8 0 2.4-4.8 4.4-4.8 7.6 0 2 1.6 3.2 3.4 3.2 2 0 3.4-1.4 3.4-3.2 0-1.8-1.4-3-3-3-1.4 0-2.4 1-2.4 2.2" fill="none" stroke="#eab308" stroke-width="2" stroke-linecap="round"/>',

	// Кухня: поварской колпак
	'kuhnya': '<path d="M6.4 14.4a3.6 3.6 0 0 1-.8-7A4.6 4.6 0 0 1 12 4a4.6 4.6 0 0 1 6.4 3.4 3.6 3.6 0 0 1-.8 7z" fill="#f8fafc" stroke="#94a3b8" stroke-width="1.3"/>'
		+ '<rect x="6.4" y="14.4" width="11.2" height="5.4" rx="1.2" fill="#f1f5f9" stroke="#94a3b8" stroke-width="1.3"/>'
		+ '<path d="M6.8 17.4h10.4" stroke="#ef4444" stroke-width="1.4"/>',

	// Нэнси Дрю: детективная лупа с замочной скважиной
	'nensi dryu': '<circle cx="10.4" cy="10.4" r="6.6" fill="#1e293b" stroke="#f59e0b" stroke-width="2"/>'
		+ '<path d="M15.4 15.4l5 5" stroke="#d97706" stroke-width="2.6" stroke-linecap="round"/>'
		+ '<circle cx="10.4" cy="9.4" r="1.6" fill="#fde047"/><path d="M9.4 13.6l.6-3h.8l.6 3z" fill="#fde047"/>',

	// Оружие: перекрестье с пулей/щитом
	'oruzhie': '<path d="M3.6 10.6h13.2l3.6 1.8-3.6 1.8H11l-1.4 4.2H6.4l1-4.2H3.6z" fill="#64748b" stroke="#cbd5e1" stroke-width="1.2" stroke-linejoin="round"/>'
		+ '<path d="M12.4 8.4h2.6" stroke="#f97316" stroke-width="1.6" stroke-linecap="round"/>',

	// Смешарики: круглый Крош с длинными ушками
	'smeshariki': '<ellipse cx="9.2" cy="5.6" rx="1.8" ry="3.6" transform="rotate(-12 9.2 5.6)" fill="#38bdf8"/>'
		+ '<ellipse cx="14.8" cy="5.6" rx="1.8" ry="3.6" transform="rotate(12 14.8 5.6)" fill="#38bdf8"/>'
		+ '<circle cx="12" cy="14.2" r="6.8" fill="#38bdf8" stroke="#0284c7" stroke-width="1.2"/>'
		+ '<circle cx="9.8" cy="13" r="1.4" fill="#ffffff"/><circle cx="14.2" cy="13" r="1.4" fill="#ffffff"/>'
		+ '<circle cx="10" cy="13" r="0.7" fill="#0f172a"/><circle cx="14" cy="13" r="0.7" fill="#0f172a"/>'
		+ '<circle cx="12" cy="15.2" r="1" fill="#f43f5e"/>',

	// Fate: командное заклинание (красная печать)
	'fate': '<path d="M12 2.6L14.5 9l6.5 1-5 4.2 1.6 6.8L12 17.2 6.4 21 8 14.2 3 10l6.5-1z" fill="none" stroke="#ef4444" stroke-width="1.9" stroke-linejoin="round"/>'
		+ '<circle cx="12" cy="12" r="3" fill="#dc2626"/>',

	// Kino (группа «Кино»): звезда по имени Солнце
	'kino': '<circle cx="12" cy="12" r="8.8" fill="#18181b" stroke="#f8fafc" stroke-width="1.4"/>'
		+ '<circle cx="12" cy="12" r="4.2" fill="#f59e0b"/>'
		+ '<path d="M12 4.6v1.8M12 17.6v1.8M4.6 12h1.8M17.6 12h1.8M6.8 6.8l1.2 1.2M16 16l1.2 1.2M17.2 6.8L16 8M8 16l-1.2 1.2" stroke="#fde047" stroke-width="1.5" stroke-linecap="round"/>',

	// Mafia: гангстерская федора с лентой
	'mafia': '<path d="M6.4 13.8l1.6-6.2c.4-1.2 1.6-1.6 2.8-1l1.2.6 1.2-.6c1.2-.6 2.4-.2 2.8 1l1.6 6.2z" fill="#334155" stroke="#94a3b8" stroke-width="1.2"/>'
		+ '<path d="M6.8 12.2h10.4v1.8H6.8z" fill="#dc2626"/>'
		+ '<ellipse cx="12" cy="15" rx="9.2" ry="2.4" fill="#1e293b" stroke="#94a3b8" stroke-width="1.2"/>',

	// The Binding of Isaac: заплаканное лицо Айзека
	'the binding of isaac': '<circle cx="12" cy="12" r="8.6" fill="#fecdd3" stroke="#e11d48" stroke-width="1.3"/>'
		+ '<circle cx="8.6" cy="11.2" r="1.6" fill="#1e293b"/><circle cx="15.4" cy="11.2" r="1.6" fill="#1e293b"/>'
		+ '<path d="M8.6 12.8v5.4M15.4 12.8v5.4" stroke="#38bdf8" stroke-width="2.1" stroke-linecap="round"/>'
		+ '<path d="M10.4 16.2a2.2 2.2 0 0 1 3.2 0" fill="none" stroke="#1e293b" stroke-width="1.3" stroke-linecap="round"/>',

	// Warhammer: имперский череп в шестерне
	'warhammer': '<circle cx="12" cy="12" r="8.6" fill="#b45309" stroke="#fbbf24" stroke-width="1.6" stroke-dasharray="3.2 1.8"/>'
		+ '<circle cx="12" cy="11.2" r="5" fill="#f1f5f9"/>'
		+ '<rect x="9.4" y="14.6" width="5.2" height="3.2" rx="0.8" fill="#f1f5f9"/>'
		+ '<circle cx="10.2" cy="11" r="1.3" fill="#0f172a"/><circle cx="13.8" cy="11" r="1.3" fill="#0f172a"/>',

	// Алкогольные напитки: коктейльный бокал с оливкой
	'alkogolnye napitki': '<path d="M4.6 5.2h14.8L12 13.6z" fill="#38bdf8" stroke="#bae6fd" stroke-width="1.3" stroke-linejoin="round"/>'
		+ '<path d="M12 13.6v6.4M8.4 20h7.2" stroke="#cbd5e1" stroke-width="1.8" stroke-linecap="round"/>'
		+ '<circle cx="13.6" cy="7.8" r="1.6" fill="#84cc16"/><path d="M12.4 9l4.2-4.8" stroke="#fbbf24" stroke-width="1.3" stroke-linecap="round"/>',

	// Анекдоты: театральная смеющаяся маска
	'anekdoty': '<path d="M4.8 5.2h14.4v7.4a7.2 7.2 0 0 1-14.4 0z" fill="#fbbf24" stroke="#d97706" stroke-width="1.3"/>'
		+ '<path d="M8 10c.8-1 2-1 2.8 0M13.2 10c.8-1 2-1 2.8 0" fill="none" stroke="#1e293b" stroke-width="1.6" stroke-linecap="round"/>'
		+ '<path d="M8.2 13.6c1.2 2.4 6.4 2.4 7.6 0z" fill="#7c2d12"/>',

	// Армейские песни: акустическая гитара в камуфляжно-зелёном цвете
	'armeiskie pesni': '<circle cx="9.6" cy="15.2" r="4.8" fill="#65a30d" stroke="#bef264" stroke-width="1.2"/>'
		+ '<circle cx="13" cy="11.2" r="3" fill="#65a30d" stroke="#bef264" stroke-width="1.2"/>'
		+ '<path d="M14.8 9.2L19.6 4.4" stroke="#d97706" stroke-width="2.4" stroke-linecap="round"/>'
		+ '<circle cx="9.6" cy="15.2" r="1.5" fill="#1e293b"/>',

	// Астрономия: Сатурн с кольцом
	'astronomiya': '<circle cx="12" cy="12" r="5.4" fill="#818cf8" stroke="#c7d2fe" stroke-width="1.2"/>'
		+ '<ellipse cx="12" cy="12" rx="10" ry="3.2" transform="rotate(-24 12 12)" fill="none" stroke="#fbbf24" stroke-width="1.8"/>'
		+ '<circle cx="18.5" cy="5.2" r="1.2" fill="#fef08a"/>',

	// Баскетбол: оранжевый баскетбольный мяч
	'basketbol': '<circle cx="12" cy="12" r="9" fill="#f97316" stroke="#9a3412" stroke-width="1.4"/>'
		+ '<path d="M3 12h18M12 3v18M5.8 5.8c3.6 3.6 3.6 8.8 0 12.4M18.2 5.8c-3.6 3.6-3.6 8.8 0 12.4" fill="none" stroke="#7c2d12" stroke-width="1.3"/>',

	// Блич: маска пустого Ичиго
	'blich': '<path d="M12 3.2c4.4 0 7.4 3.4 7.4 8.2 0 4.6-3.2 9.4-7.4 9.4s-7.4-4.8-7.4-9.4c0-4.8 3-8.2 7.4-8.2z" fill="#f8fafc" stroke="#94a3b8" stroke-width="1.2"/>'
		+ '<path d="M7.2 10.6l3.4 1.2-2.6 1.4zM16.8 10.6l-3.4 1.2 2.6 1.4z" fill="#0f172a"/>'
		+ '<path d="M6.4 6.2l3.8 2.4M5.4 9.2l3.6 1.4M8.8 16.6h6.4" stroke="#dc2626" stroke-width="1.6" stroke-linecap="round"/>',

	// Блогеры: кнопка воспроизведения и камера
	'blogery': '<rect x="2.6" y="5.2" width="18.8" height="13.6" rx="3.4" fill="#ef4444" stroke="#fca5a5" stroke-width="1.2"/>'
		+ '<polygon points="10,8.6 16.4,12 10,15.4" fill="#ffffff"/>',

	// Браво: стильный жёлтый галстук-бабочка
	'bravo': '<path d="M3.4 7.4L12 12 3.4 16.6zM20.6 7.4L12 12l8.6 4.6z" fill="#facc15" stroke="#ca8a04" stroke-width="1.3" stroke-linejoin="round"/>'
		+ '<circle cx="12" cy="12" r="2.2" fill="#f97316"/>',

	// Властелин Колец: Кольцо Всевластья с огненной гравировкой
	'vlastelin kolec': '<circle cx="12" cy="12" r="8" fill="none" stroke="#eab308" stroke-width="3.4"/>'
		+ '<circle cx="12" cy="12" r="8" fill="none" stroke="#fef08a" stroke-width="0.9" stroke-dasharray="3 2.5"/>'
		+ '<path d="M9.6 5.2l2.4-2.4 2.4 2.4" fill="none" stroke="#f97316" stroke-width="1.5" stroke-linecap="round"/>',

	// Военные песни: пятиконечная звезда с нотой
	'voennye pesni': '<path d="M12 2.8l2.4 5.2 5.6.8-4.1 3.9 1 5.6-4.9-2.6-4.9 2.6 1-5.6-4.1-3.9 5.6-.8z" fill="#15803d" stroke="#86efac" stroke-width="1.2"/>'
		+ '<path d="M11.6 14.8V9.2l3.2-.8v4.6" fill="none" stroke="#fef08a" stroke-width="1.5" stroke-linecap="round"/>'
		+ '<circle cx="10.4" cy="14.8" r="1.2" fill="#fef08a"/>',

	// Готика: рудный меч и оранжевая руна Белиара/Инноса
	'gotika': '<polygon points="12,2.8 18.6,12 12,21.2 5.4,12" fill="#334155" stroke="#f97316" stroke-width="1.6"/>'
		+ '<path d="M12 6.8v10.4M9 10.6h6M9.6 14.4h4.8" stroke="#fbbf24" stroke-width="1.7" stroke-linecap="round"/>',

	// Доктор Кто: синяя будка ТАРДИС
	'doktor kto': '<rect x="6.2" y="5.6" width="11.6" height="15.2" rx="0.8" fill="#1d4ed8" stroke="#93c5fd" stroke-width="1.2"/>'
		+ '<rect x="10.8" y="2.8" width="2.4" height="2.8" rx="0.6" fill="#fef08a"/>'
		+ '<rect x="7.8" y="8" width="3.2" height="3.2" fill="#e0f2fe"/><rect x="13" y="8" width="3.2" height="3.2" fill="#e0f2fe"/>'
		+ '<path d="M12 7.2v13.2" stroke="#60a5fa" stroke-width="1.1"/>',

	// Евровидение: поющее сердце с крыльями
	'evrovidenie': '<path d="M12 20.2C7.4 16.8 4.4 13.8 4.4 10A4.2 4.2 0 0 1 12 7.6 4.2 4.2 0 0 1 19.6 10c0 3.8-3 6.8-7.6 10.2z" fill="#8b5cf6" stroke="#e9d5ff" stroke-width="1.2"/>'
		+ '<path d="M11 14.2V9.8l3.4-.8v3.8" fill="none" stroke="#fef08a" stroke-width="1.5"/>'
		+ '<circle cx="9.8" cy="14.2" r="1.2" fill="#fef08a"/>',

	// Иван Васильевич меняет профессию: царская шапка Мономаха
	'ivan vasilevich menyaet professiyu': '<path d="M12 3v3" stroke="#fbbf24" stroke-width="1.8" stroke-linecap="round"/><path d="M10.8 4.2h2.4" stroke="#fbbf24" stroke-width="1.4" stroke-linecap="round"/>'
		+ '<path d="M5.4 14.8c0-4.4 3-8.2 6.6-8.2s6.6 3.8 6.6 8.2z" fill="#eab308" stroke="#fef08a" stroke-width="1.1"/>'
		+ '<rect x="4" y="14.6" width="16" height="4.4" rx="2" fill="#92400e" stroke="#d97706" stroke-width="1.1"/>'
		+ '<circle cx="12" cy="11.2" r="1.3" fill="#dc2626"/>',

	// Игровые саундтреки: геймпад с музыкальной нотой
	'igrovye saundtreki': '<rect x="3.2" y="9.2" width="17.6" height="10" rx="4.6" fill="#0d9488" stroke="#5eead4" stroke-width="1.2"/>'
		+ '<path d="M10.4 10.6V4.2l5-1.2v5.4" fill="none" stroke="#f472b6" stroke-width="1.8" stroke-linecap="round"/>'
		+ '<circle cx="8.8" cy="11.4" r="1.4" fill="#f472b6"/><circle cx="15.8" cy="14.2" r="1.2" fill="#fef08a"/>',

	// Караоке: микрофон со звёздочками
	'karaoke': '<circle cx="15.8" cy="8.2" r="4.2" fill="#f472b6" stroke="#fbcfe8" stroke-width="1.3"/>'
		+ '<path d="M12.6 11.4L5 19l2 2 7.6-7.6" fill="#64748b" stroke="#cbd5e1" stroke-width="1.1"/>'
		+ '<path d="M5.8 6.2l.8 1.6 1.6.8-1.6.8-.8 1.6-.8-1.6-1.6-.8 1.6-.8z" fill="#fde047"/>',

	// Киномешапы: скрещённая киноплёнка и две сцены
	'kinomeshapy': '<rect x="3.2" y="4.2" width="11.4" height="9.4" rx="1.6" fill="#22c55e" stroke="#bbf7d0" stroke-width="1.2"/>'
		+ '<rect x="9.4" y="10.4" width="11.4" height="9.4" rx="1.6" fill="#8b5cf6" stroke="#ddd6fe" stroke-width="1.2"/>'
		+ '<polygon points="13.8,13 17.6,15.1 13.8,17.2" fill="#ffffff"/>',

	// Клипы: телевизор/экран с музыкальной нотой
	'klipy': '<rect x="3" y="4.8" width="18" height="14.4" rx="2.6" fill="#312e81" stroke="#818cf8" stroke-width="1.4"/>'
		+ '<path d="M10.2 15V8.6l5.4-1.2v6.2" fill="none" stroke="#f472b6" stroke-width="1.8" stroke-linecap="round"/>'
		+ '<circle cx="8.8" cy="15.2" r="1.5" fill="#f472b6"/><circle cx="14.2" cy="14" r="1.5" fill="#f472b6"/>',

	// Компьютерное железо: процессор CPU с ножками
	'kompyuternoe zhelezo': '<rect x="6.4" y="6.4" width="11.2" height="11.2" rx="1.8" fill="#0f766e" stroke="#5eead4" stroke-width="1.4"/>'
		+ '<rect x="9.4" y="9.4" width="5.2" height="5.2" rx="0.8" fill="#2dd4bf"/>'
		+ '<path d="M9 3.2v3.2M12 3.2v3.2M15 3.2v3.2M9 17.6v3.2M12 17.6v3.2M15 17.6v3.2M3.2 9h3.2M3.2 12h3.2M3.2 15h3.2M17.6 9h3.2M17.6 12h3.2M17.6 15h3.2" stroke="#94a3b8" stroke-width="1.5" stroke-linecap="round"/>',

	// Король и Шут: панк-корона и ухмылка шута
	'korol i shut': '<path d="M4.2 12.2L6.2 5l3.6 3.6L12 3.6l2.2 5 3.6-3.6 2 7.2z" fill="#dc2626" stroke="#fca5a5" stroke-width="1.1" stroke-linejoin="round"/>'
		+ '<path d="M5.4 13.8c1.8 5.2 11.4 5.2 13.2 0" fill="#18181b" stroke="#f8fafc" stroke-width="1.4"/>'
		+ '<path d="M8.6 15.2h6.8M10.4 14.4v2.2M13.6 14.4v2.2" stroke="#f8fafc" stroke-width="1.2"/>',

	// Кроссоверы: переплетённые стрелки двух миров
	'krossovery': '<path d="M4 7h5l6 10h5" fill="none" stroke="#38bdf8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'
		+ '<path d="M4 17h5l6-10h5" fill="none" stroke="#f43f5e" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'
		+ '<path d="M17.5 4.8L20.4 7l-2.9 2.2M17.5 14.8L20.4 17l-2.9 2.2" fill="none" stroke="#fbbf24" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',

	// Медицина: медицинский крест в круге
	'medicina': '<circle cx="12" cy="12" r="9" fill="#f8fafc" stroke="#ef4444" stroke-width="1.6"/>'
		+ '<path d="M9.6 6.2h4.8v3.4h3.4v4.8h-3.4v3.4H9.6v-3.4H6.2V9.6h3.4z" fill="#ef4444"/>',

	// Мой маленький пони: радужная подкова со звёздочкой
	'moi malenkii poni': '<path d="M6.4 6v7.4a5.6 5.6 0 0 0 11.2 0V6" fill="none" stroke="#c084fc" stroke-width="3" stroke-linecap="round"/>'
		+ '<path d="M12 4.6l1.1 2.4 2.6.4-1.9 1.8.4 2.6-2.2-1.2-2.2 1.2.4-2.6-1.9-1.8 2.6-.4z" fill="#f472b6"/>',

	// Музыкальный микс: эквалайзер из цветных полос
	'muzykalnyi miks': '<rect x="3.4" y="11" width="2.8" height="9" rx="1.2" fill="#38bdf8"/>'
		+ '<rect x="7.8" y="5.4" width="2.8" height="14.6" rx="1.2" fill="#a855f7"/>'
		+ '<rect x="12.2" y="8.4" width="2.8" height="11.6" rx="1.2" fill="#ec4899"/>'
		+ '<rect x="16.6" y="4" width="2.8" height="16" rx="1.2" fill="#facc15"/>',

	// Мэшапы: две наложенные пластинки
	'meshapy': '<circle cx="9.2" cy="12" r="6.4" fill="#3b82f6" stroke="#93c5fd" stroke-width="1.2"/>'
		+ '<circle cx="14.8" cy="12" r="6.4" fill="#ec4899" fill-opacity="0.82" stroke="#fbcfe8" stroke-width="1.2"/>'
		+ '<circle cx="9.2" cy="12" r="1.6" fill="#0f172a"/><circle cx="14.8" cy="12" r="1.6" fill="#0f172a"/>',

	// Покемоны: красно-белый покебол
	'pokemony': '<circle cx="12" cy="12" r="9" fill="#f8fafc" stroke="#1e293b" stroke-width="1.5"/>'
		+ '<path d="M3 12a9 9 0 0 1 18 0z" fill="#ef4444" stroke="#1e293b" stroke-width="1.4"/>'
		+ '<path d="M3 12h18" stroke="#1e293b" stroke-width="2"/>'
		+ '<circle cx="12" cy="12" r="3" fill="#ffffff" stroke="#1e293b" stroke-width="1.8"/>',

	// Рок: гитарный медиатор с молнией
	'rok': '<path d="M12 20.6C7 17.6 4.4 13.4 4.4 8.6 4.4 5.2 7.6 3.4 12 3.4s7.6 1.8 7.6 5.2c0 4.8-2.6 9-7.6 12z" fill="#7c3aed" stroke="#c4b5fd" stroke-width="1.3"/>'
		+ '<path d="M13 6.2l-3.8 5.4h2.8l-1 5.2 3.8-5.6h-2.8z" fill="#fde047"/>',

	// Русская поп-музыка: розовый микрофон с сердечком
	'russkaya pop muzyka': '<rect x="8.8" y="3.4" width="6.4" height="9.6" rx="3.2" fill="#f43f5e" stroke="#fda4af" stroke-width="1.2"/>'
		+ '<path d="M12 13v7.6M8.8 20.6h6.4" stroke="#f472b6" stroke-width="1.9" stroke-linecap="round"/>'
		+ '<circle cx="18.2" cy="6.4" r="1.6" fill="#fbbf24"/><circle cx="5.8" cy="8.4" r="1.2" fill="#38bdf8"/>',

	// Русский язык: стилизованная буква Я / перо
	'russkii yazyk': '<rect x="3.2" y="3.2" width="17.6" height="17.6" rx="3.4" fill="#2563eb" stroke="#93c5fd" stroke-width="1.3"/>'
		+ '<path d="M14.8 17.4V6.6H11a2.8 2.8 0 0 0 0 5.6h3.8M11.6 12.2l-3.2 5.2" fill="none" stroke="#ffffff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>',

	// Словесные игры: плитки скрабла / кроссворда
	'slovesnye igry': '<rect x="3.4" y="4.2" width="8.6" height="8.6" rx="1.6" fill="#fef08a" stroke="#ca8a04" stroke-width="1.2"/>'
		+ '<rect x="12" y="11.2" width="8.6" height="8.6" rx="1.6" fill="#fde047" stroke="#ca8a04" stroke-width="1.2"/>'
		+ '<path d="M6.2 10.6L7.7 6.4l1.5 4.2M6.7 9.4h2" fill="none" stroke="#713f12" stroke-width="1.4" stroke-linecap="round"/>'
		+ '<path d="M14.8 13.6v4.2h2.2a1.2 1.2 0 0 0 0-2.4h-2.2" fill="none" stroke="#713f12" stroke-width="1.4" stroke-linecap="round"/>',

	// Телевидение: ретро-телевизор с антеннами
	'televidenie': '<path d="M8.6 3.4L12 7l3.4-3.6" fill="none" stroke="#94a3b8" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>'
		+ '<rect x="3.2" y="7" width="17.6" height="13" rx="2.4" fill="#475569" stroke="#cbd5e1" stroke-width="1.3"/>'
		+ '<rect x="5.2" y="9" width="10.4" height="9" rx="1.2" fill="#38bdf8"/>'
		+ '<circle cx="18" cy="11.4" r="1.1" fill="#fbbf24"/><circle cx="18" cy="14.8" r="1.1" fill="#ef4444"/>',

	// Уличный боец: красная повязка и кулак
	'ulichnyi boec': '<circle cx="12" cy="12" r="8.6" fill="#dc2626" stroke="#fca5a5" stroke-width="1.3"/>'
		+ '<path d="M8 10.2h8v5.2a2.6 2.6 0 0 1-2.6 2.6h-2.8A2.6 2.6 0 0 1 8 15.4z" fill="#fde047"/>'
		+ '<path d="M8 10.2V8.4M10.6 10.2V7.8M13.4 10.2V7.8M16 10.2V8.4" stroke="#fef08a" stroke-width="1.8" stroke-linecap="round"/>',

	// Флаги: развевающийся флаг ООН — флаг всех стран сразу, а не одной из них
	'flagi': '<path d="M4.8 3.2v17.8" stroke="#cbd5e1" stroke-width="1.9" stroke-linecap="round"/>'
		+ '<path d="M5.6 4.4c3.4-1.2 6.8 1.2 10.2 0 1.4-.4 2.4-.2 3.2.2v9.4c-.8-.4-1.8-.6-3.2-.2-3.4 1.2-6.8-1.2-10.2 0z" fill="#4b92db" stroke="#93c5fd" stroke-width="1.1"/>'
		// Эмблема ООН: глобус в кругах и две ветви по бокам
		+ '<circle cx="12.3" cy="9.1" r="2.2" fill="none" stroke="#f8fafc" stroke-width=".7"/>'
		+ '<path d="M10.1 9.1h4.4M12.3 6.9v4.4" stroke="#f8fafc" stroke-width=".5"/>'
		+ '<path d="M9.4 7.2c-.9 1.2-.9 2.8.2 4M15.2 7.2c.9 1.2.9 2.8-.2 4" fill="none" stroke="#f8fafc" stroke-width=".7" stroke-linecap="round"/>',

	// Шахматы: шахматный конь
	'shahmaty': '<path d="M6.4 20.2h11.2v-2.4H6.4z" fill="#cbd5e1"/>'
		+ '<path d="M8.4 17.8c.4-3.4 1.8-5.4 1.8-7.4-1.4.4-2.8.8-3.6.2l-.4-2.2 4-3.4L11 3.6c3.8.6 6.8 3.6 6.8 8.4 0 2.2-.8 4.2-1.8 5.8z" fill="#f8fafc" stroke="#475569" stroke-width="1.3" stroke-linejoin="round"/>'
		+ '<circle cx="10.8" cy="7.6" r="0.9" fill="#0f172a"/>',

	// Юмор: смайлик со слезами смеха
	'yumor': '<circle cx="12" cy="12" r="8.8" fill="#fbbf24" stroke="#d97706" stroke-width="1.2"/>'
		+ '<path d="M7.6 10.4l2.2-1.4-2.2-1.4M16.4 10.4l-2.2-1.4 2.2-1.4" fill="none" stroke="#1e293b" stroke-width="1.5" stroke-linecap="round"/>'
		+ '<path d="M8 13.6a4.4 4.4 0 0 0 8 0z" fill="#7c2d12"/>'
		+ '<ellipse cx="5.4" cy="12.2" rx="1.4" ry="2.2" transform="rotate(24 5.4 12.2)" fill="#38bdf8"/>'
		+ '<ellipse cx="18.6" cy="12.2" rx="1.4" ry="2.2" transform="rotate(-24 18.6 12.2)" fill="#38bdf8"/>',

	// Brawl Stars: жёлтый боевой череп
	'brawl stars': '<circle cx="12" cy="11.4" r="8" fill="#facc15" stroke="#1e293b" stroke-width="1.8"/>'
		+ '<rect x="7.8" y="16.4" width="8.4" height="4" rx="1.2" fill="#facc15" stroke="#1e293b" stroke-width="1.6"/>'
		+ '<path d="M7.8 9.8l3.2 2-3.2 1.2zM16.2 9.8l-3.2 2 3.2 1.2z" fill="#1e293b"/>'
		+ '<path d="M12 13.4l-1.2 1.6h2.4z" fill="#1e293b"/>',

	// Five Nights at Freddy's: цилиндр и уши Фредди
	'five nights at freddy s': '<circle cx="6.8" cy="10.2" r="2.6" fill="#92400e"/><circle cx="17.2" cy="10.2" r="2.6" fill="#92400e"/>'
		+ '<circle cx="12" cy="14.2" r="6.4" fill="#b45309" stroke="#78350f" stroke-width="1.2"/>'
		+ '<rect x="8.8" y="3.2" width="6.4" height="4.8" rx="0.8" fill="#18181b"/><path d="M7.2 8h9.6" stroke="#18181b" stroke-width="2" stroke-linecap="round"/>'
		+ '<circle cx="9.8" cy="13.2" r="1.2" fill="#fef08a"/><circle cx="14.2" cy="13.2" r="1.2" fill="#fef08a"/>'
		+ '<ellipse cx="12" cy="16.2" rx="2.4" ry="1.6" fill="#d97706"/>',

	// Hearts of Iron IV: стальной шлем и шестерня стратегии
	'hearts of iron': '<path d="M12 3.2l2.2 2.4 3.2-.6.6 3.2 2.8 1.6-1.4 3 1.4 3-2.8 1.6-.6 3.2-3.2-.6L12 22l-2.2-2.4-3.2.6-.6-3.2-2.8-1.6 1.4-3-1.4-3L6 7.8l.6-3.2 3.2.6z" fill="#475569" stroke="#94a3b8" stroke-width="1"/>'
		+ '<path d="M12 16.4l-4.2-4a2.8 2.8 0 0 1 4.2-3.6 2.8 2.8 0 0 1 4.2 3.6z" fill="#dc2626"/>',

	// Hunt: Showdown: охотничья шляпа и кровавая луна
	'hunt': '<circle cx="12" cy="9.4" r="6" fill="#991b1b"/>'
		+ '<path d="M5 15.8h14l-2-5.4H7z" fill="#1c1917" stroke="#f59e0b" stroke-width="1.2"/>'
		+ '<path d="M2.8 16.2h18.4" stroke="#d97706" stroke-width="2.2" stroke-linecap="round"/>',

	// Kitchen: скрещённые вилка и нож
	'kitchen': '<path d="M7 4v5.5a2.2 2.2 0 0 0 4.4 0V4M9.2 4v16.4" fill="none" stroke="#f97316" stroke-width="1.8" stroke-linecap="round"/>'
		+ '<path d="M16.2 4c2 1.2 2.6 4.2 2.6 7.8H16.2v8.6" fill="none" stroke="#fbbf24" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',

	// Made in Abyss: белый свисток исследователя Бездны
	'made in abyss': '<circle cx="12" cy="11.2" r="5.6" fill="#f8fafc" stroke="#38bdf8" stroke-width="1.5"/>'
		+ '<path d="M12 16.8v4.2M9.2 19.6h5.6" stroke="#e2e8f0" stroke-width="2" stroke-linecap="round"/>'
		+ '<circle cx="12" cy="11.2" r="2.2" fill="#0ea5e9"/>'
		+ '<path d="M8.2 6.8L12 3l3.8 3.8" fill="none" stroke="#fbbf24" stroke-width="1.6" stroke-linecap="round"/>',

	// Mobile Legends: Bang Bang: золотой меч на синем щите
	'mobile legends': '<path d="M12 2.8l7.4 3.4v6c0 4.6-3.2 8-7.4 9.4-4.2-1.4-7.4-4.8-7.4-9.4v-6z" fill="#1e40af" stroke="#fbbf24" stroke-width="1.5"/>'
		+ '<path d="M12 5.4v12M8.8 9.6h6.4" stroke="#fde047" stroke-width="2.1" stroke-linecap="round"/>',

	// Perfect World: сияющие крылья сидов
	'perfect world': '<path d="M12 15.6C8.8 14 5.4 10.6 3.2 6.2c3.2.6 6.2 2.2 8.8 5.2 2.6-3 5.6-4.6 8.8-5.2-2.2 4.4-5.6 7.8-8.8 9.4z" fill="#fbbf24" stroke="#fef08a" stroke-width="1.1"/>'
		+ '<circle cx="12" cy="16.8" r="2.6" fill="#38bdf8"/>',

	// Resident Evil: красно-белый зонт корпорации Umbrella
	'resident evil': '<polygon points="12,2.6 18.6,5.4 21.4,12 18.6,18.6 12,21.4 5.4,18.6 2.6,12 5.4,5.4" fill="#f8fafc" stroke="#1e293b" stroke-width="1.2"/>'
		+ '<polygon points="12,12 12,2.6 18.6,5.4" fill="#dc2626"/>'
		+ '<polygon points="12,12 21.4,12 18.6,18.6" fill="#dc2626"/>'
		+ '<polygon points="12,12 12,21.4 5.4,18.6" fill="#dc2626"/>'
		+ '<polygon points="12,12 2.6,12 5.4,5.4" fill="#dc2626"/>',

	// Russian rap: золотая цепь и звёздный медальон
	'russian rap': '<path d="M6.2 3.8C6.2 9.4 8.6 12.6 12 12.6s5.8-3.2 5.8-8.8" fill="none" stroke="#eab308" stroke-width="2.2" stroke-linecap="round"/>'
		+ '<circle cx="12" cy="16.4" r="4.4" fill="#facc15" stroke="#b45309" stroke-width="1.3"/>'
		+ '<path d="M10.4 18V14.8h2a1 1 0 0 1 0 2h-2" fill="none" stroke="#713f12" stroke-width="1.5" stroke-linecap="round"/>',

	// SCP Foundation: эмблема с тремя стрелками внутрь
	'scp foundation': '<circle cx="12" cy="12" r="8.2" fill="none" stroke="#e2e8f0" stroke-width="2" stroke-dasharray="10 3.4"/>'
		+ '<circle cx="12" cy="12" r="4.2" fill="none" stroke="#ef4444" stroke-width="1.6"/>'
		+ '<path d="M12 3.2v4.6M4.4 16.4l4-2.3M19.6 16.4l-4-2.3" stroke="#f8fafc" stroke-width="1.8" stroke-linecap="round"/>',

	// War Thunder: крылатая эмблема с самолётом
	'war thunder': '<path d="M2.8 11.4l8-2.2 1.2-5.4 1.2 5.4 8 2.2-8 2-1.2 5.8-1.2-5.8z" fill="#f97316" stroke="#fed7aa" stroke-width="1.1" stroke-linejoin="round"/>',

	// World of Tanks: стальной щит с башней танка
	'world of tanks': '<path d="M12 2.6l7.8 3v6.8c0 4.2-3.4 7.8-7.8 9.2-4.4-1.4-7.8-5-7.8-9.2V5.6z" fill="#334155" stroke="#f97316" stroke-width="1.6"/>'
		+ '<rect x="7.8" y="10.4" width="8.4" height="4.8" rx="1.2" fill="#f97316"/>'
		+ '<path d="M12 6.6v3.8" stroke="#fbbf24" stroke-width="2.2" stroke-linecap="round"/>',

	// ————— Темы с одним паком (кириллические ключи, часть 1) —————

	// 1.Kla$: агрессивный красный череп в капюшоне / короне рэпа
	'1 kla': '<rect x="3.2" y="3.2" width="17.6" height="17.6" rx="3.4" fill="#991b1b" stroke="#f87171" stroke-width="1.3"/>'
		+ '<path d="M8.6 17.4V6.8l-2.4 2M13 6.8v10.6M13 12l4.4-5.2M13.8 11.4l3.8 6" fill="none" stroke="#fef08a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',

	// 9mice: минималистичный силуэт мыши и цифра 9
	'9mice': '<circle cx="12" cy="12" r="8.8" fill="#18181b" stroke="#a855f7" stroke-width="1.5"/>'
		+ '<circle cx="12" cy="9.4" r="3.2" fill="none" stroke="#e9d5ff" stroke-width="2"/>'
		+ '<path d="M15.2 9.4v3.4c0 2.8-1.8 4.8-5.2 4.8" fill="none" stroke="#e9d5ff" stroke-width="2" stroke-linecap="round"/>',

	// Аббревиатуры: три плитки А-Б-В
	'abbreviatury': '<rect x="2.6" y="7.6" width="5.6" height="8.8" rx="1.2" fill="#3b82f6"/>'
		+ '<rect x="9.2" y="7.6" width="5.6" height="8.8" rx="1.2" fill="#8b5cf6"/>'
		+ '<rect x="15.8" y="7.6" width="5.6" height="8.8" rx="1.2" fill="#ec4899"/>'
		+ '<circle cx="5.4" cy="12" r="1.2" fill="#ffffff"/><circle cx="12" cy="12" r="1.2" fill="#ffffff"/><circle cx="18.6" cy="12" r="1.2" fill="#ffffff"/>',

	// Аватар: Легенда об Аанге: синяя стрела воздушного мага
	'avatar': '<circle cx="12" cy="12" r="9" fill="#fed7aa" stroke="#f97316" stroke-width="1.3"/>'
		+ '<path d="M9.8 3.6h4.4v7.6h2.8L12 17.6 7 11.2h2.8z" fill="#0ea5e9" stroke="#0369a1" stroke-width="1"/>',

	// Авиация: реактивный пассажирский самолёт
	'aviaciya': '<path d="M12 2.6l1.8 6.8 7 3.4v2l-7-1.4-.6 4.4 2.4 1.6v1.6L12 19.6 8.4 21v-1.6l2.4-1.6-.6-4.4-7 1.4v-2l7-3.4z" fill="#38bdf8" stroke="#e0f2fe" stroke-width="1" stroke-linejoin="round"/>',

	// Автоспорт: гоночный шлем с визором
	'avtosport': '<path d="M4.2 13.2a7.8 7.8 0 0 1 15.6 0v3.2a2.8 2.8 0 0 1-2.8 2.8H7.8a3.6 3.6 0 0 1-3.6-3.6z" fill="#ef4444" stroke="#fca5a5" stroke-width="1.2"/>'
		+ '<path d="M11 10.2h8.6v4.2H12.4a1.4 1.4 0 0 1-1.4-1.4z" fill="#0f172a" stroke="#fbbf24" stroke-width="1.2"/>',

	// Агата Кристи: готическая роза и луна
	'agata kristi': '<path d="M17.2 14.8A7.2 7.2 0 0 1 9.2 5.2a7.4 7.4 0 1 0 9.6 9.6z" fill="#6366f1" stroke="#c7d2fe" stroke-width="1.1"/>'
		+ '<circle cx="16.2" cy="7.6" r="2.6" fill="#e11d48"/><circle cx="16.2" cy="7.6" r="1" fill="#fda4af"/>',

	// АК-47: золотой силуэт винтовки с рожком
	'ak 47': '<path d="M2.8 11.4l4-1.2h9.2l4.8 1.2v1.6h-5.6l-1.4 4.8-2.2-.4 1-4.4H8.2L6.6 16l-2-.4 1-2.6H2.8z" fill="#d97706" stroke="#fde68a" stroke-width="1" stroke-linejoin="round"/>',

	// Александр Невский: русский шлем-шишак и щит
	'aleksandr nevskii': '<path d="M12 2.4c-.6 2.6-1.4 3.8-4.2 5.2-1.8 1-2.6 2.6-2.6 4.8v4.2h13.6v-4.2c0-2.2-.8-3.8-2.6-4.8-2.8-1.4-3.6-2.6-4.2-5.2z" fill="#94a3b8" stroke="#f59e0b" stroke-width="1.4"/>'
		+ '<path d="M12 10v9.6M7.6 13.4h8.8" stroke="#fbbf24" stroke-width="1.6" stroke-linecap="round"/>',

	// Алиса Селезнёва: миелофон (хрустальный кристалл будущего)
	'alisa selezneva': '<polygon points="12,2.8 19.2,8.4 16.8,19.4 7.2,19.4 4.8,8.4" fill="#38bdf8" stroke="#e0f2fe" stroke-width="1.3"/>'
		+ '<polygon points="12,5.6 16,9.4 14.4,16.4 9.6,16.4 8,9.4" fill="#818cf8" fill-opacity="0.7"/>'
		+ '<circle cx="12" cy="11.4" r="1.8" fill="#fef08a"/>',

	// Алфавитная солянка: куб А-Я
	'alfavitnaya solyanka': '<rect x="3.2" y="3.2" width="17.6" height="17.6" rx="3.2" fill="#10b981" stroke="#a7f3d0" stroke-width="1.3"/>'
		+ '<path d="M6.4 16L8.4 8l2 8M7 13.6h2.8M17.2 16V8h-2.4a2 2 0 0 0 0 4h2.4M15.4 12l-2 4" fill="none" stroke="#ffffff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',

	// Альтернативная музыка: звуковая волна в пурпурном круге
	'alternativnaya muzyka': '<circle cx="12" cy="12" r="9" fill="#4c1d95" stroke="#c084fc" stroke-width="1.4"/>'
		+ '<path d="M5 12h2l1.6-4.8L11 16.8l2.4-9.6L15.6 14l1.4-2h2" fill="none" stroke="#f472b6" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>',

	// Американский футбол: овальный коричневый мяч со шнуровкой
	'amerikanskii futbol': '<ellipse cx="12" cy="12" rx="9.4" ry="5.6" transform="rotate(-32 12 12)" fill="#92400e" stroke="#f59e0b" stroke-width="1.4"/>'
		+ '<path d="M8.8 14l6.4-4M10 11.4l1.4 2.2M12.6 9.8L14 12" stroke="#ffffff" stroke-width="1.4" stroke-linecap="round"/>',

	// Анаграммы: переставленные буквы со стрелками обмена
	'anagrammy': '<path d="M5 9.2h14l-2.8-2.8M19 14.8H5l2.8 2.8" fill="none" stroke="#f59e0b" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
		+ '<circle cx="7.4" cy="12" r="1.4" fill="#38bdf8"/><circle cx="12" cy="12" r="1.4" fill="#a855f7"/><circle cx="16.6" cy="12" r="1.4" fill="#ec4899"/>',

	// Аниме-персонажи: сияющий аниме-глаз
	'anime personazhi': '<path d="M3 12c2.8-4.4 5.8-6 9-6s6.2 1.6 9 6c-2.8 4.4-5.8 6-9 6s-6.2-1.6-9-6z" fill="#f8fafc" stroke="#ec4899" stroke-width="1.6"/>'
		+ '<circle cx="12" cy="12" r="4.2" fill="#ec4899"/>'
		+ '<circle cx="12" cy="12.4" r="2" fill="#1e293b"/>'
		+ '<circle cx="10.4" cy="10.2" r="1.2" fill="#ffffff"/>',

	// Архитектура: классический фасад с треугольным фронтоном
	'arhitektura': '<polygon points="12,3 20.6,8.2 3.4,8.2" fill="#f59e0b" stroke="#fef08a" stroke-width="1.1"/>'
		+ '<rect x="5" y="8.2" width="2.4" height="9.4" fill="#cbd5e1"/><rect x="10.8" y="8.2" width="2.4" height="9.4" fill="#cbd5e1"/><rect x="16.6" y="8.2" width="2.4" height="9.4" fill="#cbd5e1"/>'
		+ '<rect x="3.2" y="17.6" width="17.6" height="2.8" rx="0.8" fill="#94a3b8"/>',

	// Бакуган: раскрывающаяся боевая сфера
	'bakugan': '<circle cx="12" cy="12" r="8.6" fill="#dc2626" stroke="#fbbf24" stroke-width="1.5"/>'
		+ '<path d="M4.2 10.6L12 13l7.8-2.4M12 3.4v17.2" stroke="#18181b" stroke-width="1.7"/>'
		+ '<polygon points="12,8.4 15.2,12 12,15.6 8.8,12" fill="#facc15"/>',

	// Баскетбол Куроко: синий баскетбольный мяч в кольце-ореоле
	'basketbol kuroko': '<circle cx="12" cy="12" r="8.8" fill="#0ea5e9" stroke="#bae6fd" stroke-width="1.4"/>'
		+ '<path d="M3.4 12h17.2M12 3.4v17.2M6.2 6.2c3 3 3 8.6 0 11.6M17.8 6.2c-3 3-3 8.6 0 11.6" fill="none" stroke="#0369a1" stroke-width="1.3"/>',

	// БАУ (Бездна Анального Угнетения): рогатый металл-щит с молнией
	'bau': '<path d="M5.4 4.2l2.4 5.4h8.4l2.4-5.4-1.2 9.4L12 20.6l-5.4-7z" fill="#7f1d1d" stroke="#f97316" stroke-width="1.4" stroke-linejoin="round"/>'
		+ '<path d="M12.6 8.4l-2.6 4.4h2.4l-1 4.2 3-4.6h-2.4z" fill="#facc15"/>',

	// Берсерк: Клеймо Жертвы
	'berserk': '<path d="M12 2.4v19.2M12 2.4L6.4 8l5.6 4.6L17.6 8zM6.8 14.4L12 19.6l5.2-5.2L12 10.4z" fill="none" stroke="#dc2626" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',

	// Биографии: раскрытая книга с портретом
	'biografii': '<rect x="4" y="3.4" width="16" height="17.2" rx="2" fill="#4f46e5" stroke="#a5b4fc" stroke-width="1.3"/>'
		+ '<circle cx="12" cy="9.2" r="2.6" fill="#fef08a"/>'
		+ '<path d="M7.6 16.4a4.4 4.4 0 0 1 8.8 0" fill="#fde047"/>',

	// Биология: двойная спираль ДНК
	'biologiya': '<path d="M7.2 3.2c0 4.6 9.6 4.6 9.6 9s-9.6 4.4-9.6 8.6" fill="none" stroke="#22c55e" stroke-width="2.1" stroke-linecap="round"/>'
		+ '<path d="M16.8 3.2c0 4.6-9.6 4.6-9.6 9s9.6 4.4 9.6 8.6" fill="none" stroke="#06b6d4" stroke-width="2.1" stroke-linecap="round"/>'
		+ '<path d="M8.6 6.2h6.8M8.6 17.8h6.8" stroke="#a7f3d0" stroke-width="1.4" stroke-linecap="round"/>',

	// Валентин Стрыкало: жёлтая укулеле на бирюзовом фоне
	'valentin strykalo': '<circle cx="12" cy="12" r="9" fill="#06b6d4"/>'
		+ '<circle cx="9.6" cy="14.6" r="3.6" fill="#facc15"/><circle cx="12.2" cy="11.8" r="2.4" fill="#facc15"/>'
		+ '<path d="M14 10l3.6-3.6" stroke="#78350f" stroke-width="2.2" stroke-linecap="round"/><circle cx="9.6" cy="14.6" r="1.2" fill="#0f172a"/>',

	// Виртуальные стримеры: наушники с кошачьими ушками
	'virtualnye strimery': '<path d="M5.4 13.6a6.6 6.6 0 0 1 13.2 0" fill="none" stroke="#a855f7" stroke-width="2.2"/>'
		+ '<polygon points="6.2,9.2 4.8,4 9.6,6.8" fill="#f472b6"/><polygon points="17.8,9.2 19.2,4 14.4,6.8" fill="#f472b6"/>'
		+ '<rect x="3.6" y="12.6" width="3.2" height="6.2" rx="1.4" fill="#c084fc"/><rect x="17.2" y="12.6" width="3.2" height="6.2" rx="1.4" fill="#c084fc"/>',

	// Всадники Перна: силуэт крылатого дракона
	'vsadniki perna': '<path d="M3.4 9.4C6.6 6.2 10 6.8 12 10.6c2-3.8 5.4-4.4 8.6-1.2-1.8 2.8-4.2 4.4-6.8 5.2l-1.8 6-1.8-6c-2.6-.8-5-2.4-6.8-5.2z" fill="#eab308" stroke="#fef08a" stroke-width="1.1" stroke-linejoin="round"/>'
		+ '<circle cx="12" cy="6.6" r="2" fill="#f59e0b"/>',

	// Все ради игры: рыжая лисья лапа / клюшка экси
	'vse radi igry': '<path d="M5.4 19.6L16.2 4.8" stroke="#f97316" stroke-width="2.4" stroke-linecap="round"/>'
		+ '<ellipse cx="16.6" cy="6.8" rx="3.4" ry="4.4" transform="rotate(34 16.6 6.8)" fill="none" stroke="#fb923c" stroke-width="1.8"/>'
		+ '<circle cx="16.6" cy="6.8" r="1.4" fill="#fef08a"/>',

	// Гвинт: золотая карта с короной
	'gvint': '<rect x="5.2" y="2.8" width="13.6" height="18.4" rx="2" fill="#1e293b" stroke="#eab308" stroke-width="1.6"/>'
		+ '<path d="M8 15l1.2-5.4 2.8 2.4 2.8-2.4L16 15z" fill="#facc15"/>'
		+ '<circle cx="8.6" cy="6.4" r="1.1" fill="#38bdf8"/>',

	// Географические термины: роза ветров / компас
	'geograficheskie terminy': '<circle cx="12" cy="12" r="8.8" fill="#1e293b" stroke="#38bdf8" stroke-width="1.5"/>'
		+ '<polygon points="12,4.4 14.4,12 12,19.6 9.6,12" fill="#ef4444"/>'
		+ '<polygon points="12,12 14.4,12 12,19.6 9.6,12" fill="#f8fafc"/>'
		+ '<circle cx="12" cy="12" r="1.4" fill="#0f172a"/>',

	// География России: берёзовый лист на карте-щите
	'geografiya rossii': '<path d="M12 3.2C7.4 6.2 5.4 10.6 5.4 14c0 3.2 2.8 5.2 6.6 5.2s6.6-2 6.6-5.2c0-3.4-2-7.8-6.6-10.8z" fill="#22c55e" stroke="#86efac" stroke-width="1.2"/>'
		+ '<path d="M12 5.4v15.8M12 10.4l-3.2-2.2M12 13.8l3.2-2.2" stroke="#14532d" stroke-width="1.5" stroke-linecap="round"/>',

	// Губка Боб Квадратные Штаны: жёлтая губка с галстуком
	'gubka bob kvadratnye shtany': '<rect x="4.2" y="3.4" width="15.6" height="12.4" rx="2.4" fill="#facc15" stroke="#ca8a04" stroke-width="1.3"/>'
		+ '<rect x="4.2" y="15.8" width="15.6" height="4.8" rx="1" fill="#92400e"/>'
		+ '<circle cx="9.2" cy="9.2" r="2.2" fill="#ffffff"/><circle cx="14.8" cy="9.2" r="2.2" fill="#ffffff"/>'
		+ '<circle cx="9.4" cy="9.2" r="1" fill="#0ea5e9"/><circle cx="14.6" cy="9.2" r="1" fill="#0ea5e9"/>'
		+ '<polygon points="12,15.8 10.6,18.4 12,20 13.4,18.4" fill="#dc2626"/>',

	// Дайте Танк (!): скобка и восклицательный знак (!)
	'daite tank': '<circle cx="12" cy="12" r="9" fill="#0f172a" stroke="#facc15" stroke-width="1.5"/>'
		+ '<path d="M8.8 6.8c-2 2.4-2 8 0 10.4M15.2 6.8c2 2.4 2 8 0 10.4" fill="none" stroke="#facc15" stroke-width="1.9" stroke-linecap="round"/>'
		+ '<path d="M12 7.2v6" stroke="#ef4444" stroke-width="2.2" stroke-linecap="round"/><circle cx="12" cy="16.4" r="1.3" fill="#ef4444"/>',

	// Джеймс Бонд: классическая бабочка 007 и силуэт дула
	'dzheims bond': '<circle cx="12" cy="12" r="9" fill="#18181b" stroke="#cbd5e1" stroke-width="1.5" stroke-dasharray="4.2 1.8"/>'
		+ '<polygon points="6.4,9 12,12 6.4,15" fill="#f8fafc"/><polygon points="17.6,9 12,12 17.6,15" fill="#f8fafc"/>'
		+ '<circle cx="12" cy="12" r="1.6" fill="#dc2626"/>',

	// Добро пожаловать в класс превосходства: золотые весы и корона класса A
	'dobro pozhalovat v klass prevoshodstva': '<path d="M12 3.8v16.4M6 20.2h12M5.2 8.2h13.6" stroke="#f59e0b" stroke-width="1.8" stroke-linecap="round"/>'
		+ '<path d="M5.2 8.2l-2.2 5.2h4.4zM18.8 8.2l-2.2 5.2h4.4z" fill="#ef4444" stroke="#fca5a5" stroke-width="1"/>',

	// Доктор Стоун: зелёная колба возрождения
	'doktor stoun': '<path d="M9.6 3.6h4.8v5.2l4.8 8.6a2.2 2.2 0 0 1-1.9 3.2H6.7a2.2 2.2 0 0 1-1.9-3.2l4.8-8.6z" fill="#1e293b" stroke="#cbd5e1" stroke-width="1.4"/>'
		+ '<path d="M6.4 16l2.4-4h6.4l2.4 4a1.2 1.2 0 0 1-1 1.8H7.4a1.2 1.2 0 0 1-1-1.8z" fill="#4ade80"/>'
		+ '<circle cx="10.8" cy="15.2" r="1" fill="#ffffff"/><circle cx="13.6" cy="14" r="0.8" fill="#ffffff"/>',

	// Дом-2: красный домик с сердечком
	'dom': '<path d="M3.2 11.4L12 3.8l8.8 7.6V20H3.2z" fill="#e11d48" stroke="#fda4af" stroke-width="1.2" stroke-linejoin="round"/>'
		+ '<path d="M12 17l-2.8-2.6a1.8 1.8 0 0 1 2.8-2.3 1.8 1.8 0 0 1 2.8 2.3z" fill="#ffffff"/>',

	// Дорамы: цветок гибискуса / корейский веер
	'doramy': '<path d="M12 17.6L3.4 9.8A11.4 11.4 0 0 1 20.6 9.8z" fill="#f472b6" stroke="#fbcfe8" stroke-width="1.2"/>'
		+ '<path d="M12 17.6L7.6 6.8M12 17.6v-12M12 17.6l4.4-10.8" stroke="#be185d" stroke-width="1.1"/>'
		+ '<circle cx="12" cy="18" r="1.6" fill="#fbbf24"/>',

	// Древний ужас: знак Старцев / щупальца Ктулху
	'drevnii uzhas': '<circle cx="12" cy="10.2" r="6.4" fill="#115e59" stroke="#2dd4bf" stroke-width="1.3"/>'
		+ '<circle cx="9.6" cy="9.6" r="1.3" fill="#fde047"/><circle cx="14.4" cy="9.6" r="1.3" fill="#fde047"/>'
		+ '<path d="M8 15.2c-1 2.6-2 4-1.6 5.4M10.8 16c-.2 2.4-.4 4 0 5.2M13.2 16c.2 2.4.4 4 0 5.2M16 15.2c1 2.6 2 4 1.6 5.4" fill="none" stroke="#14b8a6" stroke-width="1.8" stroke-linecap="round"/>',

	// Древняя Греция: коринфский шлем гоплита
	'drevnyaya greciya': '<path d="M6.4 8.2C7.8 4 11 2.6 15 3.6c2.6.8 4.4 3 4.8 6.4H17c-.6-2.4-2.2-3.8-4.8-3.8z" fill="#dc2626"/>'
		+ '<path d="M6.6 10.6a5.4 5.4 0 0 1 10.8 0v8.6l-3.6-1.8v-4.2h-3.6v4.2l-3.6 1.8z" fill="#eab308" stroke="#fef08a" stroke-width="1.2"/>',

	// Друзья (сериал): оранжевый диван / кофейная кружка Central Perk
	'druzya': '<path d="M5 9.2h10.8v6.2a4.6 4.6 0 0 1-4.6 4.6H9.6A4.6 4.6 0 0 1 5 15.4z" fill="#f97316" stroke="#fed7aa" stroke-width="1.3"/>'
		+ '<path d="M15.8 10.6h2.2a2.2 2.2 0 0 1 0 4.4h-2.2" fill="none" stroke="#fb923c" stroke-width="1.8"/>'
		+ '<path d="M8.4 6.6c0-1.4 1.2-1.4 1.2-2.8M12 6.6c0-1.4 1.2-1.4 1.2-2.8" fill="none" stroke="#cbd5e1" stroke-width="1.4" stroke-linecap="round"/>',

	// Евангелион: рог Евы-01 фиолетово-лаймовый
	'evangelion': '<polygon points="12,2.4 15.4,9.8 19.6,7.4 17.2,17.2 12,21.2 6.8,17.2 4.4,7.4 8.6,9.8" fill="#7c3aed" stroke="#a3e635" stroke-width="1.4" stroke-linejoin="round"/>'
		+ '<path d="M8.6 13.6l2.4 1M15.4 13.6l-2.4 1" stroke="#fef08a" stroke-width="1.9" stroke-linecap="round"/>',

	// Егор Крид: чёрное сердце с золотой короной
	'egor krid': '<path d="M8.2 6.8L9.6 3.6 12 5.4l2.4-1.8 1.4 3.2z" fill="#facc15"/>'
		+ '<path d="M12 20.6C7.6 17.4 4.6 14.4 4.6 10.8A3.8 3.8 0 0 1 12 8.6a3.8 3.8 0 0 1 7.4 2.2c0 3.6-3 6.6-7.4 9.8z" fill="#27272a" stroke="#facc15" stroke-width="1.5"/>',

	// Закрытая школа: готический замок и ключ
	'zakrytaya shkola': '<rect x="5.4" y="10.2" width="13.2" height="10.4" rx="1.8" fill="#334155" stroke="#94a3b8" stroke-width="1.4"/>'
		+ '<path d="M8.2 10.2V7.4a3.8 3.8 0 0 1 7.6 0v2.8" fill="none" stroke="#cbd5e1" stroke-width="2"/>'
		+ '<circle cx="12" cy="14.6" r="1.6" fill="#fbbf24"/><path d="M12 16.2v2.2" stroke="#fbbf24" stroke-width="1.6" stroke-linecap="round"/>',

	// Замай: ироничный рупор/мегафон
	'zamai': '<path d="M4 10.6h4.4l9.6-4.8v12.4l-9.6-4.8H4z" fill="#8b5cf6" stroke="#ddd6fe" stroke-width="1.2" stroke-linejoin="round"/>'
		+ '<path d="M6.4 13.4l1.4 5.4h2.4l-1.2-5.4" fill="#64748b"/>',

	// Западный рэп: магнитола-бумбокс
	'zapadnyi rep': '<rect x="2.8" y="7.4" width="18.4" height="12.2" rx="2" fill="#334155" stroke="#fbbf24" stroke-width="1.3"/>'
		+ '<path d="M7.2 7.4V4.8h9.6v2.6" fill="none" stroke="#94a3b8" stroke-width="1.7"/>'
		+ '<circle cx="7.4" cy="13.6" r="3" fill="#0f172a" stroke="#fbbf24" stroke-width="1.3"/>'
		+ '<circle cx="16.6" cy="13.6" r="3" fill="#0f172a" stroke="#fbbf24" stroke-width="1.3"/>',

	// Зарубежные песни: земной шар с двумя нотами
	'zarubezhnye pesni': '<circle cx="10.2" cy="12.4" r="7.4" fill="#0284c7" stroke="#7dd3fc" stroke-width="1.3"/>'
		+ '<path d="M3 12.4h14.4M10.2 5a10 10 0 0 0 0 14.8M10.2 5a10 10 0 0 1 0 14.8" fill="none" stroke="#bae6fd" stroke-width="1"/>'
		+ '<path d="M17.2 14V5.6l4-1v6.2" fill="none" stroke="#facc15" stroke-width="1.9" stroke-linecap="round"/>'
		+ '<circle cx="15.8" cy="14.2" r="1.7" fill="#facc15"/>',

	// Зарубежный рок: электрогитара Flying V
	'zarubezhnyi rok': '<path d="M18.6 3.4l2 2-6.2 6.2 4.8 7.8-3.6 1.2-4.4-5.4-5.4-4.4 1.2-3.6 7.8 4.8z" fill="#f43f5e" stroke="#fecdd3" stroke-width="1.1" stroke-linejoin="round"/>',

	// Зарубежный хип-хоп: диджейский пульт-вертушка
	'zarubezhnyi hip hop': '<rect x="3" y="4.8" width="18" height="14.4" rx="2.2" fill="#1e293b" stroke="#38bdf8" stroke-width="1.3"/>'
		+ '<circle cx="10" cy="12" r="4.8" fill="#0f172a" stroke="#94a3b8" stroke-width="1.2"/>'
		+ '<circle cx="10" cy="12" r="1.4" fill="#f43f5e"/>'
		+ '<path d="M17.4 7.8v6.2l-2.4 2" fill="none" stroke="#fbbf24" stroke-width="1.6" stroke-linecap="round"/>',

	// Инди-музыка: тёплая аудиокассета с бирюзовой этикеткой
	'indi muzyka': '<rect x="2.8" y="5.6" width="18.4" height="12.8" rx="2" fill="#14b8a6" stroke="#99f6e4" stroke-width="1.3"/>'
		+ '<rect x="5.4" y="8.2" width="13.2" height="5.4" rx="1" fill="#f8fafc"/>'
		+ '<circle cx="9" cy="10.9" r="1.6" fill="#0f172a"/><circle cx="15" cy="10.9" r="1.6" fill="#0f172a"/>'
		+ '<path d="M7.2 18.4l1.4-2.4h6.8l1.4 2.4" fill="#0f172a"/>',

	// Инстасамка: розовые бриллиантовые губы / кристалл
	'instasamka': '<polygon points="12,3.4 20.4,9.8 12,20.6 3.6,9.8" fill="#ec4899" stroke="#fbcfe8" stroke-width="1.3" stroke-linejoin="round"/>'
		+ '<path d="M3.6 9.8h16.8M8.4 9.8L12 3.4l3.6 6.4L12 20.6z" fill="none" stroke="#fdf2f8" stroke-width="1.1"/>',

	// Информатика: двоичный экран 01
	'informatika': '<rect x="3" y="4" width="18" height="13.2" rx="2" fill="#0f172a" stroke="#22c55e" stroke-width="1.5"/>'
		+ '<path d="M8.6 20h6.8M12 17.2V20" stroke="#94a3b8" stroke-width="1.8" stroke-linecap="round"/>'
		+ '<rect x="6.4" y="7.6" width="3.8" height="5.8" rx="1.6" fill="none" stroke="#4ade80" stroke-width="1.6"/>'
		+ '<path d="M14.8 7.6v5.8M13.6 8.8l1.2-1.2" stroke="#4ade80" stroke-width="1.6" stroke-linecap="round"/>',

	// Информатика и IT: микросхема с узлами сети
	'informatika i it': '<circle cx="12" cy="12" r="3.4" fill="#38bdf8"/>'
		+ '<circle cx="5.2" cy="6.2" r="2.2" fill="#818cf8"/><circle cx="18.8" cy="6.2" r="2.2" fill="#818cf8"/>'
		+ '<circle cx="5.2" cy="17.8" r="2.2" fill="#34d399"/><circle cx="18.8" cy="17.8" r="2.2" fill="#34d399"/>'
		+ '<path d="M7 7.6l2.6 2.2M17 7.6l-2.6 2.2M7 16.4l2.6-2.2M17 16.4l-2.6-2.2" stroke="#94a3b8" stroke-width="1.5"/>',

	// К-ОН!: чашка чая и клубничный тортик
	'k on': '<path d="M4.2 14.4h15.6v5.4H4.2z" fill="#fef3c7" stroke="#f59e0b" stroke-width="1.2"/>'
		+ '<path d="M4.2 14.4l9.6-6.2 6 6.2z" fill="#fbcfe8" stroke="#ec4899" stroke-width="1.2"/>'
		+ '<circle cx="13.2" cy="7.2" r="2.4" fill="#ef4444"/><path d="M12.4 5l1.6-1.6" stroke="#22c55e" stroke-width="1.4" stroke-linecap="round"/>',

	// Караоке-хиты: золотая звезда с микрофоном
	'karaoke hity': '<rect x="5.4" y="4.2" width="6.2" height="9.4" rx="3.1" fill="#ec4899"/>'
		+ '<path d="M8.5 13.6v6.8M6 20.4h5" stroke="#f9a8d4" stroke-width="1.7" stroke-linecap="round"/>'
		+ '<path d="M16.8 5.2l1.2 2.8 3 .4-2.2 2 .6 3-2.6-1.5-2.6 1.5.6-3-2.2-2 3-.4z" fill="#facc15"/>',

	// Киноактеры: золотой Оскар
	'kinoaktery': '<circle cx="12" cy="5.4" r="2.2" fill="#facc15"/>'
		+ '<path d="M9.4 9h5.2l-1 8.4h-3.2z" fill="#eab308"/>'
		+ '<rect x="7.4" y="17.6" width="9.2" height="3.2" rx="0.8" fill="#92400e" stroke="#fbbf24" stroke-width="1.1"/>',

	// Кинорежиссеры: режиссёрское кресло / мегафон и камера
	'kinorezhissery': '<circle cx="7.4" cy="7.2" r="3" fill="#64748b" stroke="#cbd5e1" stroke-width="1.2"/>'
		+ '<circle cx="13.6" cy="7.2" r="2.6" fill="#64748b" stroke="#cbd5e1" stroke-width="1.2"/>'
		+ '<rect x="4.4" y="10.4" width="11.6" height="8.2" rx="1.6" fill="#334155" stroke="#38bdf8" stroke-width="1.3"/>'
		+ '<polygon points="16,12.4 20.8,10.2 20.8,18.8 16,16.6" fill="#38bdf8"/>',

	// кис-кис: дерзкая розовая кошачья мордочка
	'kis kis': '<path d="M4.8 10.6L4.2 4.6l5 3.4h5.6l5-3.4-.6 6a7.2 7.2 0 0 1-14.4 0z" fill="#f43f5e" stroke="#fda4af" stroke-width="1.2"/>'
		+ '<circle cx="9.2" cy="12" r="1.3" fill="#fef08a"/><circle cx="14.8" cy="12" r="1.3" fill="#fef08a"/>'
		+ '<polygon points="12,13.6 10.8,15 13.2,15" fill="#18181b"/>',

	// Клуб Романтики: алая роза с бриллиантом
	'klub romantiki': '<circle cx="12" cy="9.2" r="5.6" fill="#e11d48" stroke="#fda4af" stroke-width="1.2"/>'
		+ '<path d="M9.6 8.4a2.6 2.6 0 0 1 4.8 0c0 2-2.4 3.4-2.4 3.4S9.6 10.4 9.6 8.4z" fill="#fecdd3"/>'
		+ '<path d="M12 14.8v6.4M12 18.2l3.4-2M12 19.4l-3.4-2" stroke="#22c55e" stroke-width="1.7" stroke-linecap="round"/>',

	// Когда плачут чайки: золотая бабочка Беатриче
	'kogda plachut chaiki': '<path d="M12 12C9.2 6.8 3.4 4.8 3.4 9.6c0 3 3.2 4.4 5.4 4.2-2.2 1.6-3.2 4.4-.6 6 2 1.2 3.8-1.4 3.8-4.2" fill="#facc15" stroke="#ca8a04" stroke-width="1.1"/>'
		+ '<path d="M12 12c2.8-5.2 8.6-7.2 8.6-2.4 0 3-3.2 4.4-5.4 4.2 2.2 1.6 3.2 4.4.6 6-2 1.2-3.8-1.4-3.8-4.2" fill="#fbbf24" stroke="#ca8a04" stroke-width="1.1"/>'
		+ '<path d="M12 6.2v12.2" stroke="#713f12" stroke-width="1.6" stroke-linecap="round"/>',

	// Кооператив Ништяк: тёмный анархистский вихрь
	'kooperativ nishtyak': '<circle cx="12" cy="12" r="8.8" fill="#18181b" stroke="#f43f5e" stroke-width="1.6"/>'
		+ '<path d="M7.2 18L12 5.4 16.8 18M5.8 14.2h12.4" fill="none" stroke="#f43f5e" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>',

	// космос: ракета, летящая вверх
	'kosmos': '<path d="M12 2.6c3.4 2.4 5 6.4 5 11.4H7c0-5 1.6-9 5-11.4z" fill="#e2e8f0" stroke="#64748b" stroke-width="1.2"/>'
		+ '<path d="M7 11.4l-3 3.8v2.6l3-1.4M17 11.4l3 3.8v2.6l-3-1.4" fill="#ef4444"/>'
		+ '<circle cx="12" cy="9.2" r="2" fill="#38bdf8"/>'
		+ '<path d="M9.6 15.6L12 21.4l2.4-5.8z" fill="#f97316"/>',

	// Кроссворд: сетка 3×3 с чёрными клетками
	'krossvord': '<rect x="3.4" y="3.4" width="17.2" height="17.2" rx="2" fill="#f8fafc" stroke="#64748b" stroke-width="1.4"/>'
		+ '<rect x="3.4" y="3.4" width="5.7" height="5.7" fill="#1e293b"/><rect x="14.9" y="14.9" width="5.7" height="5.7" fill="#1e293b"/>'
		+ '<rect x="14.9" y="3.4" width="5.7" height="5.7" fill="#38bdf8"/>'
		+ '<path d="M9.1 3.4v17.2M14.9 3.4v17.2M3.4 9.1h17.2M3.4 14.9h17.2" stroke="#64748b" stroke-width="1.1"/>',

	// Кулинария: дымящаяся кастрюля
	'kulinariya': '<rect x="4.2" y="10.4" width="15.6" height="9.4" rx="2.4" fill="#ea580c" stroke="#fed7aa" stroke-width="1.3"/>'
		+ '<path d="M2.6 12.6h1.6M19.8 12.6h1.6M3.4 10.4h17.2" stroke="#cbd5e1" stroke-width="1.8" stroke-linecap="round"/>'
		+ '<path d="M9 7.4c0-1.4 1.2-1.4 1.2-2.8M13.8 7.4c0-1.4 1.2-1.4 1.2-2.8" fill="none" stroke="#fde047" stroke-width="1.6" stroke-linecap="round"/>',

	// Лингвистика: два речевых облака с разными знаками
	'lingvistika': '<rect x="2.8" y="3.8" width="12.2" height="9.4" rx="2.6" fill="#0ea5e9" stroke="#bae6fd" stroke-width="1.1"/>'
		+ '<rect x="9" y="10.8" width="12.2" height="9.4" rx="2.6" fill="#10b981" stroke="#a7f3d0" stroke-width="1.1"/>'
		+ '<path d="M6.4 9.8l1.6-3.6 1.6 3.6M12.6 15.6h5M15.1 13.6v4" fill="none" stroke="#ffffff" stroke-width="1.5" stroke-linecap="round"/>',

	// Личности Украины: золотой трезубец на сине-жёлтом щите
	'lichnosti ukrainy': '<path d="M12 2.8l7.4 2.6v6.4c0 4.6-3.2 8-7.4 9.6-4.2-1.6-7.4-5-7.4-9.6V5.4z" fill="#2563eb" stroke="#facc15" stroke-width="1.5"/>'
		+ '<path d="M12 6.6v10.2M8.2 7.8v5.2c0 2 1.6 3 3.8 3s3.8-1 3.8-3V7.8" fill="none" stroke="#facc15" stroke-width="1.8" stroke-linecap="round"/>',

	// Логотипы: цветные перекрывающиеся фигуры (бренд-знак)
	'logotipy': '<circle cx="9.2" cy="9.6" r="5.2" fill="#ef4444" fill-opacity="0.85"/>'
		+ '<circle cx="14.8" cy="9.6" r="5.2" fill="#3b82f6" fill-opacity="0.85"/>'
		+ '<circle cx="12" cy="14.8" r="5.2" fill="#facc15" fill-opacity="0.85"/>',

	// Мастер и Маргарита: чёрный кот Бегемот с жёлтыми глазами
	'master i margarita': '<path d="M5.2 11.4L4.6 4.4l4.8 3.6h5.2l4.8-3.6-.6 7c0 4.6-3 8.4-6.8 8.4s-6.8-3.8-6.8-8.4z" fill="#18181b" stroke="#a855f7" stroke-width="1.4"/>'
		+ '<ellipse cx="9.4" cy="12.4" rx="1.6" ry="1.2" fill="#facc15"/><ellipse cx="14.6" cy="12.4" rx="1.6" ry="1.2" fill="#facc15"/>'
		+ '<path d="M9.4 11.4v2M14.6 11.4v2" stroke="#18181b" stroke-width="0.9"/>',

	// Мемы и музыка: смеющаяся нота в очках
	'memy i muzyka': '<path d="M10.4 16.4V5.6l8.6-2v10.6" fill="none" stroke="#facc15" stroke-width="2" stroke-linecap="round"/>'
		+ '<circle cx="7.8" cy="16.8" r="3" fill="#facc15"/><circle cx="16.4" cy="14.6" r="3" fill="#ec4899"/>'
		+ '<path d="M6.4 16.4h2.8M15 14.2h2.8" stroke="#18181b" stroke-width="1.3"/>',

	// Металлика: острая металлическая буква M
	'metallika': '<path d="M3.4 19.6L6.4 4.4l5.6 8.2 5.6-8.2 3 15.2-3.4-3.2-.6-5.2-4.6 6.2-4.6-6.2-.6 5.2z" fill="#cbd5e1" stroke="#38bdf8" stroke-width="1.2" stroke-linejoin="round"/>',

	// Метро 2033: противогаз сталкера
	'metro': '<path d="M6.6 10.6a5.4 5.4 0 0 1 10.8 0v4.8c0 2.6-2.4 5.2-5.4 5.2s-5.4-2.6-5.4-5.2z" fill="#475569" stroke="#94a3b8" stroke-width="1.3"/>'
		+ '<circle cx="9.4" cy="10.8" r="2.2" fill="#38bdf8" stroke="#1e293b" stroke-width="1.2"/>'
		+ '<circle cx="14.6" cy="10.8" r="2.2" fill="#38bdf8" stroke="#1e293b" stroke-width="1.2"/>'
		+ '<circle cx="12" cy="16.8" r="2.4" fill="#1e293b" stroke="#f97316" stroke-width="1.3"/>',

	// Метрополитен: красная буква М метро
	'metropoliten': '<circle cx="12" cy="12" r="9" fill="#1e293b" stroke="#ef4444" stroke-width="1.5"/>'
		+ '<path d="M5.6 16.8L8.4 7.4L12 13.4l3.6-6 2.8 9.4h-2.4l-1.2-4.4L12 17l-2.8-4.6-1.2 4.4z" fill="#ef4444"/>',

	// ММА: октагон с перчаткой
	'mma': '<polygon points="8.2,3 15.8,3 21,8.2 21,15.8 15.8,21 8.2,21 3,15.8 3,8.2" fill="#1e293b" stroke="#ef4444" stroke-width="1.7"/>'
		+ '<rect x="8.2" y="8" width="7.6" height="6.8" rx="2.4" fill="#ef4444"/>'
		+ '<rect x="9.4" y="14.8" width="5.2" height="2.4" rx="0.8" fill="#cbd5e1"/>',

	// Мобильные игры: смартфон с джойстиком
	'mobilnye igry': '<rect x="6" y="2.8" width="12" height="18.4" rx="2.4" fill="#1e293b" stroke="#38bdf8" stroke-width="1.5"/>'
		+ '<rect x="7.8" y="5.4" width="8.4" height="12" rx="1" fill="#0ea5e9"/>'
		+ '<path d="M10.4 9.6v3.6M8.6 11.4h3.6" stroke="#ffffff" stroke-width="1.5" stroke-linecap="round"/>'
		+ '<circle cx="14.2" cy="11.4" r="1.1" fill="#fde047"/>',

	// Мор (Pathologic): маска чумного доктора
	'mor': '<path d="M4.6 11.4c0-4.2 3.2-7.4 7.4-7.4 3.4 0 6 2 6.8 5.2L21 15l-4.6 1.4c-1.4 2.4-4 3.6-6.6 3.2-3.2-.4-5.2-3.6-5.2-8.2z" fill="#e2e8f0" stroke="#64748b" stroke-width="1.3"/>'
		+ '<circle cx="10.4" cy="10.6" r="2.2" fill="#0f172a" stroke="#f59e0b" stroke-width="1.2"/>',

	// Москва: Спасская башня с рубиновой звездой
	'moskva': '<path d="M12 2.4l.9 2 2.1.3-1.5 1.4.4 2.1-1.9-1-1.9 1 .4-2.1L9 4.7l2.1-.3z" fill="#ef4444"/>'
		+ '<polygon points="12,7.8 15.6,13.2 8.4,13.2" fill="#15803d"/>'
		+ '<rect x="7.6" y="13.2" width="8.8" height="7.8" fill="#b91c1c" stroke="#fca5a5" stroke-width="1"/>'
		+ '<circle cx="12" cy="16.4" r="2.2" fill="#0f172a" stroke="#fbbf24" stroke-width="1.2"/>',

	// Музыка 2020-х: неоновые наушники
	'muzyka 2020 h': '<path d="M4.6 13.6a7.4 7.4 0 0 1 14.8 0" fill="none" stroke="#06b6d4" stroke-width="2.2"/>'
		+ '<rect x="3.2" y="12.6" width="3.8" height="6.8" rx="1.6" fill="#ec4899"/>'
		+ '<rect x="17" y="12.6" width="3.8" height="6.8" rx="1.6" fill="#ec4899"/>'
		+ '<path d="M9.4 15.2l1.2-3 1.4 4.2 1.4-3.4 1.2 2.2" fill="none" stroke="#a855f7" stroke-width="1.6" stroke-linecap="round"/>',

	// Музыкальные каверы: две переплетённые ноты разных цветов
	'muzykalnye kavery': '<path d="M7.4 16.4V5.6l5-1.4" fill="none" stroke="#38bdf8" stroke-width="2.1" stroke-linecap="round"/>'
		+ '<circle cx="5.8" cy="16.8" r="2.4" fill="#38bdf8"/>'
		+ '<path d="M16.4 18.4V7.6l4.6-1.4" fill="none" stroke="#f97316" stroke-width="2.1" stroke-linecap="round"/>'
		+ '<circle cx="14.8" cy="18.8" r="2.4" fill="#f97316"/>',

	// Музыкальные клипы: хлопушка с нотой
	'muzykalnye klipy': '<rect x="3.4" y="8.8" width="17.2" height="11.4" rx="1.8" fill="#1e293b" stroke="#f472b6" stroke-width="1.4"/>'
		+ '<path d="M3.4 8.8l16.4-4.2.8 3.2-16.4 4.2z" fill="#ec4899"/>'
		+ '<circle cx="10.4" cy="15.8" r="1.8" fill="#fde047"/><path d="M12.2 15.8v-4.6l3.4-.8" fill="none" stroke="#fde047" stroke-width="1.6" stroke-linecap="round"/>',

	// Невероятное приключение ДжоДжо: каменная маска вампира
	'neveroyatnoe priklyuchenie dzhodzho': '<path d="M6.4 4.4h11.2l1 9.6-6.6 6.8L5.4 14z" fill="#94a3b8" stroke="#e2e8f0" stroke-width="1.3" stroke-linejoin="round"/>'
		+ '<path d="M7.8 9.8l3.2 1.2-2.6 1zM16.2 9.8L13 11l2.6 1z" fill="#ef4444"/>'
		+ '<path d="M9.6 15.4h4.8M10.4 15.4v2M13.6 15.4v2" stroke="#1e293b" stroke-width="1.3"/>',

	// Нет игры — нет жизни: красная шахматная корона
	'net igry': '<path d="M4.2 17.6L6 7.4l4 4.2L12 4.6l2 7 4-4.2 1.8 10.2z" fill="#ef4444" stroke="#fde047" stroke-width="1.4" stroke-linejoin="round"/>'
		+ '<circle cx="12" cy="4.2" r="1.5" fill="#facc15"/><circle cx="5.8" cy="6.8" r="1.2" fill="#38bdf8"/><circle cx="18.2" cy="6.8" r="1.2" fill="#38bdf8"/>',

	// Ножи: тактический клинок-керамбит/кинжал
	'nozhi': '<path d="M19.8 3.6c-1.8 5.2-5 8.8-9.2 11.4l-2.8-2.8C10.6 8.2 14.4 5 19.8 3.6z" fill="#cbd5e1" stroke="#64748b" stroke-width="1.2"/>'
		+ '<path d="M7.8 12.2l2.8 2.8-4.4 4.4-2.8-2.8z" fill="#f97316"/>'
		+ '<circle cx="4.8" cy="19.2" r="1.6" fill="none" stroke="#fb923c" stroke-width="1.5"/>',

	// Олдскул рэп: золотой микрофон-бочонок и корона
	'oldskul rep': '<path d="M7.6 6.2L9.4 3l2.6 2 2.6-2 1.8 3.2z" fill="#facc15"/>'
		+ '<rect x="8.2" y="7.4" width="7.6" height="8.4" rx="3.4" fill="#cbd5e1" stroke="#64748b" stroke-width="1.2"/>'
		+ '<path d="M12 15.8v5M8.8 20.8h6.4" stroke="#eab308" stroke-width="1.8" stroke-linecap="round"/>',

	// Остаться в живых (Lost): пальма на тропическом острове и знак Dharma
	'ostatsya v zhivyh': '<polygon points="8.6,3.4 15.4,3.4 20.6,8.6 20.6,15.4 15.4,20.6 8.6,20.6 3.4,15.4 3.4,8.6" fill="#1e293b" stroke="#f8fafc" stroke-width="1.5"/>'
		+ '<path d="M12 17.2v-6.4M12 10.8c-2.6-2-5-1.2-5.4.6M12 10.8c2.6-2 5-1.2 5.4.6M12 10.8c-1.4-3 1.4-4.2 3.2-2.6" fill="none" stroke="#22c55e" stroke-width="1.6" stroke-linecap="round"/>',

	// Персонажи: силуэт героя с плащом
	'personazhi': '<circle cx="12" cy="6.6" r="3" fill="#38bdf8"/>'
		+ '<path d="M7.4 19.6l1.4-9h6.4l1.4 9" fill="#0284c7"/>'
		+ '<path d="M8.8 10.8L4.4 18.2l3.8-1M15.2 10.8l4.4 7.4-3.8-1" fill="#ef4444"/>',

	// Персонажи произведений: книжный силуэт со шляпой
	'personazhi proizvedenii': '<rect x="5" y="4.2" width="14" height="15.6" rx="2" fill="#92400e" stroke="#fbbf24" stroke-width="1.3"/>'
		+ '<circle cx="12" cy="10" r="2.8" fill="#fef08a"/>'
		+ '<path d="M8.2 17.2a3.8 3.8 0 0 1 7.6 0z" fill="#fde047"/>',

	// Пикник: мистический египетский глаз-пирамида
	'piknik': '<polygon points="12,3.4 20.6,19.4 3.4,19.4" fill="#4c1d95" stroke="#fbbf24" stroke-width="1.5" stroke-linejoin="round"/>'
		+ '<ellipse cx="12" cy="14" rx="4" ry="2.2" fill="#fef08a"/>'
		+ '<circle cx="12" cy="14" r="1.2" fill="#1e293b"/>',

	// Подземелья и Драконы: двадцатигранник D20
	'podzemelya i drakony': '<polygon points="12,2.4 20.4,7.4 20.4,16.6 12,21.6 3.6,16.6 3.6,7.4" fill="#dc2626" stroke="#fca5a5" stroke-width="1.3" stroke-linejoin="round"/>'
		+ '<polygon points="12,6.4 17.6,15.6 6.4,15.6" fill="none" stroke="#fef08a" stroke-width="1.3"/>'
		+ '<path d="M12 2.4v4M3.6 7.4l2.8 8.2M20.4 7.4l-2.8 8.2" stroke="#fca5a5" stroke-width="1"/>',

	// поп-музыка и рок: молния и нота рядом
	'pop muzyka i rok': '<path d="M9.6 3.6L4.6 12h3.6l-1 8.4L12.6 11H9z" fill="#ef4444"/>'
		+ '<path d="M15.6 16.4V6.4l4.6-1.2v8.8" fill="none" stroke="#ec4899" stroke-width="1.9" stroke-linecap="round"/>'
		+ '<circle cx="14.2" cy="16.8" r="2.1" fill="#ec4899"/>',

	// Порноактрисы: розовый силуэт губ 18+
	'pornoaktrisy': '<path d="M3.2 12.2c2.6-3.4 5.4-4.2 8.8-2 3.4-2.2 6.2-1.4 8.8 2-2.6 3.8-5.4 5.4-8.8 5.4s-6.2-1.6-8.8-5.4z" fill="#e11d48" stroke="#fda4af" stroke-width="1.2"/>'
		+ '<path d="M5.2 12.2c3.2 1 10.4 1 13.6 0" fill="none" stroke="#881337" stroke-width="1.3"/>',

	// Порнография: красный знак 18+
	'pornografiya': '<circle cx="12" cy="12" r="9" fill="#991b1b" stroke="#f87171" stroke-width="1.5"/>'
		+ '<path d="M7.6 15.6V8.6l-1.6 1.2M13 11.8a1.7 1.7 0 1 0 0-3.4 1.7 1.7 0 0 0 0 3.4zm0 3.8a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM17.8 9.8v3.6M16 11.6h3.6" fill="none" stroke="#ffffff" stroke-width="1.5" stroke-linecap="round"/>',

	// Последний Серафим: зелёная катана и крыло ангела
	'poslednii serafim': '<path d="M5.4 18.8L18.8 5.4" stroke="#22c55e" stroke-width="2.4" stroke-linecap="round"/>'
		+ '<path d="M7.2 14.2l2.6 2.6" stroke="#facc15" stroke-width="2.2" stroke-linecap="round"/>'
		+ '<path d="M4.2 8.6c3.4-3.4 7.4-4 10-2.4-2.4 1.4-4.2 3.4-5.2 6-1.8-1-3.4-2-4.8-3.6z" fill="#f8fafc" stroke="#94a3b8" stroke-width="1"/>',

	// Правила дорожного движения: светофор с тремя огнями
	'pravila dorozhnogo dvizheniya': '<rect x="7.4" y="2.6" width="9.2" height="18.8" rx="2.4" fill="#334155" stroke="#94a3b8" stroke-width="1.3"/>'
		+ '<circle cx="12" cy="6.6" r="2" fill="#ef4444"/><circle cx="12" cy="12" r="2" fill="#facc15"/><circle cx="12" cy="17.4" r="2" fill="#22c55e"/>',

	// Психология: символ Пси (Ψ)
	'psihologiya': '<circle cx="12" cy="12" r="9" fill="#312e81" stroke="#a5b4fc" stroke-width="1.3"/>'
		+ '<path d="M12 5.4v13.2M7.4 7.4v2.8a4.6 4.6 0 0 0 9.2 0V7.4M9.4 18.6h5.2" fill="none" stroke="#c084fc" stroke-width="2" stroke-linecap="round"/>',

	// Пытки: цепи и шипастое колесо
	'pytki': '<circle cx="12" cy="12" r="6.4" fill="none" stroke="#94a3b8" stroke-width="2.2"/>'
		+ '<path d="M12 2.4v3.2M12 18.4v3.2M2.4 12h3.2M18.4 12h3.2M5.2 5.2l2.2 2.2M16.6 16.6l2.2 2.2M18.8 5.2l-2.2 2.2M7.4 16.6l-2.2 2.2" stroke="#ef4444" stroke-width="2" stroke-linecap="round"/>',

	// Радиохед: модифицированный медвежонок Radiohead
	'radiohed': '<path d="M5.6 10.6L4.6 5.2l4.2 3.2h6.4l4.2-3.2-1 5.4a6.4 6.4 0 0 1-12.8 0z" fill="#f8fafc" stroke="#334155" stroke-width="1.4"/>'
		+ '<path d="M8.6 11.4l2 1.2-2 1M15.4 11.4l-2 1.2 2 1" stroke="#0f172a" stroke-width="1.4" stroke-linecap="round"/>'
		+ '<path d="M7.6 15.2h8.8M9.4 14.4v2M12 14.4v2M14.6 14.4v2" stroke="#dc2626" stroke-width="1.3"/>',

	// Растения: зелёный росток с двумя листьями
	'rasteniya': '<path d="M12 20.6V10" stroke="#15803d" stroke-width="2" stroke-linecap="round"/>'
		+ '<path d="M12 13.6C7 13.6 4.2 10.2 4.2 5.6 9 5.6 12 8.6 12 13.6z" fill="#4ade80" stroke="#15803d" stroke-width="1"/>'
		+ '<path d="M12 10.8c0-4.4 3-7.2 7.6-7.2 0 4.4-2.8 7.2-7.6 7.2z" fill="#22c55e" stroke="#15803d" stroke-width="1"/>',

	// Реклама: громкоговоритель со вспышкой
	'reklama': '<path d="M3.6 10.2h4.2l9.2-4.6v12.8l-9.2-4.6H3.6z" fill="#f59e0b" stroke="#fef08a" stroke-width="1.2" stroke-linejoin="round"/>'
		+ '<path d="M19.2 9.4l2-1.4M19.4 12h2.2M19.2 14.6l2 1.4" stroke="#38bdf8" stroke-width="1.8" stroke-linecap="round"/>',

	// Религия и мифология: золотой храм с сиянием
	'religiya i mifologiya': '<circle cx="12" cy="10.4" r="6.8" fill="none" stroke="#fbbf24" stroke-width="1.6"/>'
		+ '<path d="M12 2.4v2.6M4 10.4H1.8M22.2 10.4H20M6.4 4.8l1.6 1.6M17.6 4.8L16 6.4" stroke="#fde047" stroke-width="1.5" stroke-linecap="round"/>'
		+ '<path d="M12 6.8l3.6 6.8H8.4z" fill="#f59e0b"/><rect x="5.4" y="18.2" width="13.2" height="2.4" rx="1" fill="#eab308"/>',

	// Роберт Де Ниро: силуэт кинозвезды и ирокез Таксиста
	'robert de niro': '<circle cx="12" cy="13" r="7.2" fill="#334155" stroke="#fbbf24" stroke-width="1.4"/>'
		+ '<path d="M10.4 5.8L12 2.4l1.6 3.4" fill="#ef4444"/>'
		+ '<rect x="7.4" y="10.4" width="3.8" height="2.6" rx="0.8" fill="#0f172a"/><rect x="12.8" y="10.4" width="3.8" height="2.6" rx="0.8" fill="#0f172a"/>'
		+ '<path d="M11.2 11.6h1.6M9.6 16.4h4.8" stroke="#f8fafc" stroke-width="1.4" stroke-linecap="round"/>',

	// рок и метал: скрещённые стальные шипы и молния
	'rok i metall': '<path d="M4.2 19.6L19.8 4.4M19.8 19.6L4.2 4.4" stroke="#94a3b8" stroke-width="2.4" stroke-linecap="round"/>'
		+ '<path d="M12.6 3.2L8.4 12h3.4l-1.2 8.8L16 11h-3.4z" fill="#ef4444" stroke="#fef08a" stroke-width="0.9"/>',

	// Русский рэп и поп: микрофон и сердце
	'russkii rep i pop': '<rect x="5" y="4.2" width="6.2" height="9.4" rx="3.1" fill="#3b82f6" stroke="#93c5fd" stroke-width="1.2"/>'
		+ '<path d="M8.1 13.6v6.6M5.8 20.2h4.6" stroke="#93c5fd" stroke-width="1.7" stroke-linecap="round"/>'
		+ '<path d="M16.8 17.6l-3.4-3.2a2.2 2.2 0 0 1 3.4-2.8 2.2 2.2 0 0 1 3.4 2.8z" fill="#ec4899"/>',

	// Саундклауд-рэп: оранжевое облако со звуковыми волнами
	'saundklaud rep': '<path d="M6.4 17.8h11.8a3.8 3.8 0 0 0 .4-7.6 5.2 5.2 0 0 0-9.8-1.4A4 4 0 0 0 6.4 17.8z" fill="#f97316" stroke="#fed7aa" stroke-width="1.2"/>'
		+ '<path d="M8.4 15.2v-3.2M11 15.2V10M13.6 15.2v-4.2M16.2 15.2v-2.4" stroke="#ffffff" stroke-width="1.6" stroke-linecap="round"/>',

	// Сверхъестественное: пентаграмма защиты в круге
	'sverhestestvennoe': '<circle cx="12" cy="12" r="9" fill="#1e293b" stroke="#f59e0b" stroke-width="1.6"/>'
		+ '<path d="M12 4.2l4.8 13.8L5 9.6h14L7.2 18z" fill="none" stroke="#fbbf24" stroke-width="1.5" stroke-linejoin="round"/>',

	// Скандинавская мифология: молот Тора Мьёльнир
	'skandinavskaya mifologiya': '<rect x="4.4" y="4.6" width="15.2" height="7.6" rx="1.6" fill="#64748b" stroke="#38bdf8" stroke-width="1.4"/>'
		+ '<rect x="10.2" y="12.2" width="3.6" height="8.6" rx="1" fill="#92400e" stroke="#fbbf24" stroke-width="1.1"/>'
		+ '<path d="M12 6.6v3.6M10.2 8.4h3.6" stroke="#38bdf8" stroke-width="1.4" stroke-linecap="round"/>',

	// Славянская мифология: золотой коловрат-солнце
	'slavyanskaya mifologiya': '<circle cx="12" cy="12" r="5" fill="none" stroke="#f59e0b" stroke-width="2"/>'
		+ '<path d="M12 7V3.2h3.4M17 12h3.8v3.4M12 17v3.8H8.6M7 12H3.2V8.6" fill="none" stroke="#ef4444" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>',

	// Слово в слове: две вложенные рамки-скобки
	'slovo v slove': '<rect x="2.8" y="4.6" width="18.4" height="14.8" rx="2.4" fill="#1e293b" stroke="#38bdf8" stroke-width="1.5"/>'
		+ '<rect x="6.8" y="8" width="10.4" height="8" rx="1.6" fill="#38bdf8"/>'
		+ '<path d="M9.6 12h4.8" stroke="#0f172a" stroke-width="2" stroke-linecap="round"/>',

	// Смешанные единоборства: красная боксёрская перчатка
	'smeshannye edinoborstva': '<path d="M6.4 9.6a5.4 5.4 0 0 1 10.8 0v4.8a3.2 3.2 0 0 1-3.2 3.2H9.6a3.2 3.2 0 0 1-3.2-3.2z" fill="#dc2626" stroke="#fca5a5" stroke-width="1.3"/>'
		+ '<path d="M6.4 11.4H4.6a1.4 1.4 0 0 0 0 2.8h1.8" fill="#dc2626" stroke="#fca5a5" stroke-width="1.2"/>'
		+ '<rect x="7.8" y="17.6" width="8" height="3" rx="0.8" fill="#f8fafc"/>',

	// Современная музыка: блестящая нота-волна
	'sovremennaya muzyka': '<circle cx="12" cy="12" r="9" fill="#6366f1"/>'
		+ '<path d="M10.2 15.8V7.2l6.2-1.6v7.8" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round"/>'
		+ '<circle cx="8.6" cy="16" r="2" fill="#38bdf8"/><circle cx="14.8" cy="13.8" r="2" fill="#f472b6"/>',

	// Сорвиголова: рогатая красная маска DD
	'sorvigolova': '<path d="M5.6 11.4a6.4 6.4 0 0 1 12.8 0v4.8c0 2.6-2.6 5-6.4 5s-6.4-2.4-6.4-5z" fill="#b91c1c" stroke="#fca5a5" stroke-width="1.2"/>'
		+ '<polygon points="7.4,6.4 6,2.8 9.4,5.4" fill="#ef4444"/><polygon points="16.6,6.4 18,2.8 14.6,5.4" fill="#ef4444"/>'
		+ '<path d="M7.6 11.8l3.2 1-2.6 1.2zM16.4 11.8l-3.2 1 2.6 1.2z" fill="#fef08a"/>',

	// СтопГейм: красный знак STOP с геймпадом
	'stopgeim': '<polygon points="8,3 16,3 21,8 21,16 16,21 8,21 3,16 3,8" fill="#dc2626" stroke="#fecaca" stroke-width="1.3"/>'
		+ '<path d="M8.6 12h6.8M12 8.6v6.8" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round"/>',

	// Студенчество: академическая шапочка-конфедератка
	'studenchestvo': '<polygon points="12,4.4 21.4,9.2 12,14 2.6,9.2" fill="#3b82f6" stroke="#93c5fd" stroke-width="1.2" stroke-linejoin="round"/>'
		+ '<path d="M6.4 11.6v4.6c0 1.6 2.6 3 5.6 3s5.6-1.4 5.6-3v-4.6" fill="#1d4ed8" stroke="#93c5fd" stroke-width="1.1"/>'
		+ '<path d="M19.8 10v6.2" stroke="#facc15" stroke-width="1.7" stroke-linecap="round"/><circle cx="19.8" cy="17.2" r="1.2" fill="#facc15"/>',

	// Сумерки: алое яблоко в лунном свете
	'sumerki': '<path d="M12 6.8c-3.8-1.4-7.2 1.4-7.2 5.4 0 4.4 3 8.4 7.2 8.4s7.2-4 7.2-8.4c0-4-3.4-6.8-7.2-5.4z" fill="#dc2626" stroke="#fca5a5" stroke-width="1.2"/>'
		+ '<path d="M12 6.6c.2-2.2 1.4-3.4 2.8-3.8" fill="none" stroke="#78350f" stroke-width="1.8" stroke-linecap="round"/>'
		+ '<ellipse cx="14.8" cy="5.4" rx="2.2" ry="1.1" transform="rotate(-24 14.8 5.4)" fill="#22c55e"/>',

	// Сэйю: студийный микрофон с японским флажком-кругом
	'seiyu': '<circle cx="12" cy="12" r="9" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.3"/>'
		+ '<circle cx="12" cy="10.2" r="4.2" fill="#dc2626"/>'
		+ '<path d="M9.6 15.8h4.8M12 14.4v4.4" stroke="#1e293b" stroke-width="1.8" stroke-linecap="round"/>',

	// Теория большого взрыва: модель атома с орбитами
	'teoriya bolshogo vzryva': '<ellipse cx="12" cy="12" rx="9.4" ry="3.8" fill="none" stroke="#38bdf8" stroke-width="1.4"/>'
		+ '<ellipse cx="12" cy="12" rx="9.4" ry="3.8" transform="rotate(60 12 12)" fill="none" stroke="#f59e0b" stroke-width="1.4"/>'
		+ '<ellipse cx="12" cy="12" rx="9.4" ry="3.8" transform="rotate(120 12 12)" fill="none" stroke="#ec4899" stroke-width="1.4"/>'
		+ '<circle cx="12" cy="12" r="2.2" fill="#ef4444"/>',

	// Терминатор: металлический череп T-800 с алым глазом
	'terminator': '<path d="M6 10.6a6 6 0 0 1 12 0v4.4l-2 5.4H8l-2-5.4z" fill="#94a3b8" stroke="#e2e8f0" stroke-width="1.3"/>'
		+ '<circle cx="9.2" cy="11.2" r="1.8" fill="#0f172a"/><circle cx="14.8" cy="11.2" r="1.8" fill="#ef4444"/>'
		+ '<path d="M9 17.4h6M10.8 16.4v2M13.2 16.4v2" stroke="#1e293b" stroke-width="1.2"/>',

	// Тетрис: разноцветные блоки тетромино
	'tetris': '<rect x="4" y="4" width="5.2" height="5.2" rx="0.8" fill="#38bdf8" stroke="#0284c7" stroke-width="0.9"/>'
		+ '<rect x="9.4" y="4" width="5.2" height="5.2" rx="0.8" fill="#38bdf8" stroke="#0284c7" stroke-width="0.9"/>'
		+ '<rect x="9.4" y="9.4" width="5.2" height="5.2" rx="0.8" fill="#a855f7" stroke="#6b21a8" stroke-width="0.9"/>'
		+ '<rect x="4" y="14.8" width="5.2" height="5.2" rx="0.8" fill="#facc15" stroke="#a16207" stroke-width="0.9"/>'
		+ '<rect x="9.4" y="14.8" width="5.2" height="5.2" rx="0.8" fill="#facc15" stroke="#a16207" stroke-width="0.9"/>'
		+ '<rect x="14.8" y="14.8" width="5.2" height="5.2" rx="0.8" fill="#ef4444" stroke="#991b1b" stroke-width="0.9"/>',

	// Техника: гаечный ключ и шестерёнка
	'tehnika': '<path d="M14.8 4.4a4.6 4.6 0 0 0-5.4 6.2L4.2 15.8a2.1 2.1 0 1 0 3 3l5.2-5.2a4.6 4.6 0 0 0 6.2-5.4l-2.6 2.6-2.4-2.4z" fill="#64748b" stroke="#cbd5e1" stroke-width="1.2" stroke-linejoin="round"/>',

	// Техника и IT: ноутбук с шестерёнкой
	'tehnika i it': '<rect x="4.2" y="4.8" width="15.6" height="10.8" rx="1.6" fill="#1e293b" stroke="#38bdf8" stroke-width="1.4"/>'
		+ '<path d="M2.4 17.6h19.2l-1.2 2H3.6z" fill="#94a3b8"/>'
		+ '<circle cx="12" cy="10.2" r="2.4" fill="none" stroke="#38bdf8" stroke-width="1.6"/>',

	// Ужасы: призрак в ночи
	'uzhasy': '<path d="M5.4 19.6V10a6.6 6.6 0 0 1 13.2 0v9.6l-2.2-2-2.2 2-2.2-2-2.2 2-2.2-2z" fill="#e2e8f0" stroke="#94a3b8" stroke-width="1.2" stroke-linejoin="round"/>'
		+ '<circle cx="9.6" cy="10.2" r="1.4" fill="#0f172a"/><circle cx="14.4" cy="10.2" r="1.4" fill="#0f172a"/>'
		+ '<ellipse cx="12" cy="14" rx="1.4" ry="1.8" fill="#0f172a"/>',

	// Уральские пельмени: весёлый пельмень
	'uralskie pelmeni': '<path d="M3.6 15.2C3.6 9.4 7.4 5.4 12 5.4s8.4 4 8.4 9.8c0 2.4-2.2 3.6-8.4 3.6s-8.4-1.2-8.4-3.6z" fill="#fde68a" stroke="#d97706" stroke-width="1.4"/>'
		+ '<path d="M5.2 13.4c2.4-2.4 11.2-2.4 13.6 0" fill="none" stroke="#f59e0b" stroke-width="1.4" stroke-dasharray="2.2 1.6"/>',

	// Утиные истории: золотая монета Скруджа Макдака
	'utinye istorii': '<circle cx="12" cy="12" r="8.8" fill="#facc15" stroke="#b45309" stroke-width="1.6"/>'
		+ '<circle cx="12" cy="12" r="6.2" fill="none" stroke="#fef08a" stroke-width="1.1"/>'
		+ '<path d="M12 6.8v10.4M14.4 9c0-1.1-1.1-1.6-2.4-1.6s-2.4.6-2.4 1.6c0 1.2 1.2 1.6 2.4 2s2.4.8 2.4 2c0 1.1-1.1 1.8-2.4 1.8s-2.4-.7-2.4-1.8" fill="none" stroke="#92400e" stroke-width="1.6" stroke-linecap="round"/>',

	// Физика: магнит с искрами поля
	'fizika': '<path d="M6.4 4.8v8.4a5.6 5.6 0 0 0 11.2 0V4.8h-3.4v8.4a2.2 2.2 0 0 1-4.4 0V4.8z" fill="#ef4444" stroke="#fca5a5" stroke-width="1.1"/>'
		+ '<rect x="6.4" y="4.8" width="3.4" height="3" fill="#cbd5e1"/><rect x="14.2" y="4.8" width="3.4" height="3" fill="#cbd5e1"/>',

	// Философия: мудрая сова
	'filosofiya': '<ellipse cx="12" cy="13.2" rx="7.2" ry="7.6" fill="#92400e" stroke="#f59e0b" stroke-width="1.3"/>'
		+ '<circle cx="9.2" cy="10.4" r="2.6" fill="#fef08a"/><circle cx="14.8" cy="10.4" r="2.6" fill="#fef08a"/>'
		+ '<circle cx="9.2" cy="10.4" r="1.1" fill="#0f172a"/><circle cx="14.8" cy="10.4" r="1.1" fill="#0f172a"/>'
		+ '<polygon points="12,12 10.6,14.6 13.4,14.6" fill="#f97316"/>',

	// Фильмы для взрослых: плёнка с клубничкой
	'filmy dlya vzroslyh': '<path d="M12 20.6C7.8 18 5.2 13.4 6.2 9.4 7 6.8 9.4 6 12 6s5 .8 5.8 3.4c1 4-1.6 8.6-5.8 11.2z" fill="#e11d48" stroke="#fda4af" stroke-width="1.2"/>'
		+ '<path d="M8.6 6.4L12 3.2l3.4 3.2-3.4 1.6z" fill="#22c55e"/>'
		+ '<circle cx="9.8" cy="11.2" r="0.8" fill="#fef08a"/><circle cx="14.2" cy="11.2" r="0.8" fill="#fef08a"/><circle cx="12" cy="15" r="0.8" fill="#fef08a"/>',

	// Форсаж: спидометр на красной зоне
	'forsazh': '<path d="M3.6 16.8a8.8 8.8 0 1 1 16.8 0" fill="none" stroke="#94a3b8" stroke-width="2.2" stroke-linecap="round"/>'
		+ '<path d="M17.2 8.2a8.8 8.8 0 0 1 3.2 8.6" fill="none" stroke="#ef4444" stroke-width="2.4" stroke-linecap="round"/>'
		+ '<path d="M12 15.2l5.4-4.8" stroke="#f97316" stroke-width="2.2" stroke-linecap="round"/>'
		+ '<circle cx="12" cy="15.2" r="2" fill="#f8fafc"/>',

	// Ходячие мертвецы: зелёная рука зомби из земли
	'hodyachie mertvecy': '<path d="M3.6 19.8h16.8" stroke="#78350f" stroke-width="2.2" stroke-linecap="round"/>'
		+ '<path d="M9.6 19.6v-6.4l-2.6-2.8 1.2-1.4 2.2 2V5.4h1.8v5.2h1.4V4.6h1.8v6.2l1.6-2 1.4 1.2-2.6 4.4v5.2z" fill="#4ade80" stroke="#166534" stroke-width="1"/>',

	// Хорроры: хоккейная маска Джейсона
	'horrory': '<ellipse cx="12" cy="12" rx="7.2" ry="9" fill="#f1f5f9" stroke="#64748b" stroke-width="1.3"/>'
		+ '<circle cx="9.2" cy="10.4" r="1.7" fill="#0f172a"/><circle cx="14.8" cy="10.4" r="1.7" fill="#0f172a"/>'
		+ '<polygon points="12,4.4 10.6,7.6 13.4,7.6" fill="#dc2626"/>'
		+ '<circle cx="10" cy="15.4" r="0.8" fill="#0f172a"/><circle cx="12" cy="16.4" r="0.8" fill="#0f172a"/><circle cx="14" cy="15.4" r="0.8" fill="#0f172a"/>',

	// Цивилизация: шестиугольник карты с короной/городом
	'civilizaciya': '<polygon points="12,2.6 20,7.2 20,16.8 12,21.4 4,16.8 4,7.2" fill="#b45309" stroke="#fde047" stroke-width="1.5"/>'
		+ '<path d="M7.6 15.6V10l2.2 1.8L12 8.2l2.2 3.6L16.4 10v5.6z" fill="#fef08a"/>',

	// ЦСКА: красно-синий футбольный щит со звездой
	'cska': '<path d="M12 2.8l7.4 2.6v6.4c0 4.6-3.2 8-7.4 9.6-4.2-1.6-7.4-5-7.4-9.6V5.4z" fill="#2563eb" stroke="#fbbf24" stroke-width="1.4"/>'
		+ '<path d="M12 2.8l7.4 2.6v6.4c0 4.6-3.2 8-7.4 9.6z" fill="#dc2626"/>'
		+ '<path d="M12 6.8l1.2 2.6 2.8.4-2 2 .5 2.8-2.5-1.4-2.5 1.4.5-2.8-2-2 2.8-.4z" fill="#facc15"/>',

	// Человек-паук: красная маска с белыми линзами
	'chelovek pauk': '<ellipse cx="12" cy="12" rx="7.6" ry="9" fill="#dc2626" stroke="#991b1b" stroke-width="1.3"/>'
		+ '<path d="M6.4 10.6c1.6-1.6 3.8-.4 4.6 1.8-2.2 1.4-4 .8-4.6-1.8zM17.6 10.6c-1.6-1.6-3.8-.4-4.6 1.8 2.2 1.4 4 .8 4.6-1.8z" fill="#ffffff" stroke="#0f172a" stroke-width="1.1"/>',

	// Черепашки-ниндзя: зелёный панцирь с синей/красной повязкой
	'cherepashki nindzya': '<circle cx="12" cy="12" r="8.6" fill="#22c55e" stroke="#15803d" stroke-width="1.4"/>'
		+ '<rect x="3.6" y="8.8" width="16.8" height="4.4" rx="1" fill="#2563eb"/>'
		+ '<ellipse cx="9" cy="11" rx="1.8" ry="1.1" fill="#ffffff"/><ellipse cx="15" cy="11" rx="1.8" ry="1.1" fill="#ffffff"/>',

	// Шрек: зелёная голова огра с рожками-ушами
	'shrek': '<circle cx="12" cy="13" r="7.2" fill="#84cc16" stroke="#4d7c0f" stroke-width="1.3"/>'
		+ '<path d="M6.2 8.2L3.4 4.8l3.6 1.4M17.8 8.2l2.8-3.4-3.6 1.4" stroke="#84cc16" stroke-width="2.4" stroke-linecap="round"/>'
		+ '<circle cx="9.6" cy="12" r="1.2" fill="#1e293b"/><circle cx="14.4" cy="12" r="1.2" fill="#1e293b"/>'
		+ '<path d="M9.4 15.8c1.4 1.2 3.8 1.2 5.2 0" fill="none" stroke="#365314" stroke-width="1.4" stroke-linecap="round"/>',

	// Экологическое право: зелёный лист и молоток судьи
	'ekologicheskoe pravo': '<path d="M4.6 17.8C4.6 10.2 9.4 5.2 18.8 4.6c-.4 8.2-4.6 13.2-14.2 13.2z" fill="#16a34a" stroke="#86efac" stroke-width="1.2"/>'
		+ '<path d="M6.2 17.6l9.6-9.6" stroke="#fef08a" stroke-width="1.6" stroke-linecap="round"/>'
		+ '<rect x="13.8" y="13.8" width="6.2" height="3.2" rx="0.8" transform="rotate(-45 16.9 15.4)" fill="#d97706"/>',

	// Экология: зелёный знак переработки из трёх стрелок
	'ekologiya': '<circle cx="12" cy="12" r="8.6" fill="#064e3b" stroke="#34d399" stroke-width="1.4"/>'
		+ '<path d="M12 6.2l3.8 6.4H8.2z" fill="none" stroke="#4ade80" stroke-width="2" stroke-linejoin="round"/>'
		+ '<circle cx="12" cy="6.2" r="1.4" fill="#a7f3d0"/><circle cx="15.8" cy="12.6" r="1.4" fill="#a7f3d0"/><circle cx="8.2" cy="12.6" r="1.4" fill="#a7f3d0"/>',

	// Экономика США: зелёный знак доллара на графике роста
	'ekonomika ssha': '<rect x="3" y="4.2" width="18" height="15.6" rx="2.4" fill="#14532d" stroke="#4ade80" stroke-width="1.4"/>'
		+ '<path d="M12 6.6v10.8M14.4 9.2c0-1.2-1.1-1.8-2.4-1.8s-2.4.6-2.4 1.6c0 1.4 1.6 1.6 2.4 2s2.4.8 2.4 2.2c0 1.2-1.1 1.8-2.4 1.8s-2.4-.7-2.4-1.8" fill="none" stroke="#86efac" stroke-width="1.8" stroke-linecap="round"/>',

	// Электронная музыка: клавиши синтезатора с неоновой волной
	'elektronnaya muzyka': '<rect x="3" y="6.4" width="18" height="11.6" rx="1.8" fill="#f8fafc" stroke="#06b6d4" stroke-width="1.5"/>'
		+ '<rect x="6.4" y="6.4" width="2.4" height="6.8" fill="#0f172a"/>'
		+ '<rect x="10.8" y="6.4" width="2.4" height="6.8" fill="#0f172a"/>'
		+ '<rect x="15.2" y="6.4" width="2.4" height="6.8" fill="#0f172a"/>',

	// Энергетика: жёлтая молния в турбине
	'energetika': '<circle cx="12" cy="12" r="8.8" fill="#1e3a8a" stroke="#facc15" stroke-width="1.5"/>'
		+ '<path d="M13 4.8L7.4 13h4.2l-1 6.2L16.6 11h-4.2z" fill="#facc15"/>',

	// Энергетики: банка энергетического напитка с молнией
	'energetiki': '<rect x="6.8" y="3.8" width="10.4" height="16.4" rx="2" fill="#16a34a" stroke="#86efac" stroke-width="1.3"/>'
		+ '<path d="M8.6 3.8h6.8M8.6 20.2h6.8" stroke="#cbd5e1" stroke-width="2" stroke-linecap="round"/>'
		+ '<path d="M12.8 7.2l-3.2 5.2h2.4l-.8 4.4 3.4-5.2h-2.4z" fill="#fde047"/>',

	// Эстрадная музыка: ретро-микрофон со звёздным сиянием
	'estradnaya muzyka': '<ellipse cx="12" cy="8.4" rx="4.4" ry="5.4" fill="#fbbf24" stroke="#fef08a" stroke-width="1.3"/>'
		+ '<path d="M8.2 7.4h7.6M8 9.8h8M12 13.8v6.8M8.4 20.6h7.2" stroke="#b45309" stroke-width="1.6" stroke-linecap="round"/>',

	// эхопрокуренныхподъездов: дымящаяся сигарета / окно хрущёвки
	'ehoprokurennyhpodezdov': '<rect x="5" y="4.2" width="14" height="16.4" rx="1.4" fill="#334155" stroke="#94a3b8" stroke-width="1.3"/>'
		+ '<rect x="7.4" y="6.6" width="3.8" height="4.4" fill="#fbbf24"/><rect x="12.8" y="6.6" width="3.8" height="4.4" fill="#475569"/>'
		+ '<rect x="7.4" y="12.6" width="3.8" height="4.4" fill="#475569"/><rect x="12.8" y="12.6" width="3.8" height="4.4" fill="#38bdf8"/>',

	// Южный Парк: шапка-ушанка Кайла / помпон Картмана
	'yuzhnyi park': '<circle cx="12" cy="4.8" r="2.2" fill="#facc15"/>'
		+ '<path d="M4.2 15.2a7.8 7.8 0 0 1 15.6 0z" fill="#06b6d4" stroke="#67e8f9" stroke-width="1.2"/>'
		+ '<rect x="3.6" y="14.6" width="16.8" height="3.6" rx="1.6" fill="#facc15"/>',

	// ————— Темы с одним паком (латинские ключи) —————

	// Among Us: красный член экипажа с голубым визором
	'among us': '<path d="M7.6 19.8V9.4a4.8 4.8 0 0 1 9.6 0v10.4h-3v-3.2h-3.6v3.2z" fill="#ef4444" stroke="#991b1b" stroke-width="1.2" stroke-linejoin="round"/>'
		+ '<rect x="4.8" y="9.8" width="2.8" height="6.6" rx="1.2" fill="#dc2626"/>'
		+ '<rect x="11.2" y="7.6" width="6.8" height="4.4" rx="2.2" fill="#7dd3fc" stroke="#0369a1" stroke-width="1.1"/>',

	// Auto Chess: золотая шахматная ладья в шестиугольнике
	'auto chess': '<polygon points="12,2.6 20,7.2 20,16.8 12,21.4 4,16.8 4,7.2" fill="#1e3a8a" stroke="#facc15" stroke-width="1.4"/>'
		+ '<path d="M8 7.4h2v2h1.2v-2h1.6v2H14v-2h2v3.6l-1.2 1.2v4.6H9.2v-4.6L8 11z" fill="#facc15"/>',

	// Black Desert: Чёрный дух с красными глазами
	'black desert': '<path d="M12 3.2c4.4 0 7.6 3.6 7.6 8.2 0 4.4-2.4 7.6-5 9.2-.8-1.4-1.4-2-2.6-2s-1.8.6-2.6 2c-2.6-1.6-5-4.8-5-9.2 0-4.6 3.2-8.2 7.6-8.2z" fill="#18181b" stroke="#64748b" stroke-width="1.3"/>'
		+ '<ellipse cx="9.2" cy="10.4" rx="1.6" ry="1.1" fill="#ef4444"/><ellipse cx="14.8" cy="10.4" rx="1.6" ry="1.1" fill="#ef4444"/>'
		+ '<path d="M8.6 14.4c1.8 1.6 5 1.6 6.8 0" fill="none" stroke="#f8fafc" stroke-width="1.4" stroke-linecap="round"/>',

	// Blue Archive: голубой нимб-прицел Ароны
	'blue archive': '<ellipse cx="12" cy="12" rx="8.8" ry="5.4" transform="rotate(-18 12 12)" fill="none" stroke="#38bdf8" stroke-width="2.2"/>'
		+ '<circle cx="12" cy="12" r="3" fill="none" stroke="#0ea5e9" stroke-width="1.8"/>'
		+ '<path d="M12 4.6v2.8M12 16.6v2.8M4.6 12h2.8M16.6 12h2.8" stroke="#7dd3fc" stroke-width="1.6" stroke-linecap="round"/>',

	// Carly Rae Jepsen: розовая телефонная трубка (Call Me Maybe)
	'carly rae jepsen': '<path d="M6.4 4.2h3.4l1.4 4-2 1.8a11 11 0 0 0 4.8 4.8l1.8-2 4 1.4v3.4a2 2 0 0 1-2.2 2A14.8 14.8 0 0 1 4.4 6.4a2 2 0 0 1 2-2.2z" fill="#ec4899" stroke="#fbcfe8" stroke-width="1.2" stroke-linejoin="round"/>'
		+ '<path d="M14.4 5.2l1.2 2.2 2.4.4-1.8 1.6.4 2.4-2.2-1.2-2.2 1.2.4-2.4-1.8-1.6 2.4-.4z" fill="#fde047"/>',

	// Chess: ферзь с короной
	'chess': '<path d="M6.2 20.2h11.6v-2.4H6.2z" fill="#f59e0b"/>'
		+ '<path d="M7.6 17.8L5.4 8.8l3.6 3.4L12 6.8l3 5.4 3.6-3.4-2.2 9z" fill="#eab308" stroke="#fef08a" stroke-width="1.1" stroke-linejoin="round"/>'
		+ '<circle cx="5.2" cy="7.2" r="1.3" fill="#fef08a"/><circle cx="12" cy="5" r="1.4" fill="#fef08a"/><circle cx="18.8" cy="7.2" r="1.3" fill="#fef08a"/>',

	// Cyberpunk 2077: неоновые жёлто-бирюзовые киберочки
	'cyberpunk': '<path d="M2.8 9.2h18.4l-1.4 5.6-5.2.8-2.6-2.4-2.6 2.4-5.2-.8z" fill="#facc15" stroke="#06b6d4" stroke-width="1.4" stroke-linejoin="round"/>'
		+ '<path d="M5.4 11.4h4.6M14 11.4h4.6" stroke="#0f172a" stroke-width="1.8" stroke-linecap="round"/>',

	// Danganronpa: чёрно-белый Монокума с красным глазом
	'danganronpa': '<circle cx="12" cy="12" r="8.6" fill="#f8fafc" stroke="#475569" stroke-width="1.3"/>'
		+ '<path d="M12 3.4a8.6 8.6 0 0 1 0 17.2z" fill="#18181b"/>'
		+ '<circle cx="8.6" cy="10.8" r="1.4" fill="#0f172a"/>'
		+ '<path d="M13.8 10.6l3.4-1-1 2.4z" fill="#ef4444"/>'
		+ '<path d="M9.6 15.2h4.8" stroke="#dc2626" stroke-width="1.5" stroke-linecap="round"/>',

	// Deadlock: оккультная печать со звездой и ключом
	'deadlock': '<circle cx="12" cy="12" r="8.8" fill="#1e293b" stroke="#f59e0b" stroke-width="1.5"/>'
		+ '<circle cx="12" cy="9.6" r="2.8" fill="none" stroke="#fde047" stroke-width="1.8"/>'
		+ '<path d="M12 12.4v6.2M12 15.4h2.6M12 17.4h2" stroke="#fde047" stroke-width="1.8" stroke-linecap="round"/>',

	// Disco Elysium: яркий галстук и цветные мазки мыслей
	'disco elysium': '<polygon points="10.2,3.4 13.8,3.4 12.8,7.4 15.4,16.8 12,21 8.6,16.8 11.2,7.4" fill="#f97316" stroke="#fde047" stroke-width="1.2" stroke-linejoin="round"/>'
		+ '<path d="M9.6 13.2l4.8-1.8M9.2 16.4l5.6-1.8" stroke="#38bdf8" stroke-width="1.7"/>',

	// Disney: силуэт ушей Микки
	'disney': '<circle cx="6.2" cy="7.2" r="3.8" fill="#3b82f6" stroke="#93c5fd" stroke-width="1.1"/>'
		+ '<circle cx="17.8" cy="7.2" r="3.8" fill="#3b82f6" stroke="#93c5fd" stroke-width="1.1"/>'
		+ '<circle cx="12" cy="14.4" r="6.4" fill="#2563eb" stroke="#93c5fd" stroke-width="1.2"/>',

	// Dragon Age: красный дракон-герб Инквизиции
	'dragon age': '<path d="M12 2.4l7.6 3.2v6.6c0 4.6-3.2 8-7.6 9.4-4.4-1.4-7.6-4.8-7.6-9.4V5.6z" fill="#7f1d1d" stroke="#f87171" stroke-width="1.4"/>'
		+ '<path d="M12 6l4.6 6.4-2.2 1.2L16 17l-4-2.6L8 17l1.6-3.4-2.2-1.2z" fill="#f8fafc"/>',

	// Dragonica: золотой меч-крыло фэнтези
	'dragonica': '<path d="M12 3l2.6 5.4L20 9.6l-4.2 3.8 1 5.8-4.8-2.8-4.8 2.8 1-5.8L4 9.6l5.4-1.2z" fill="#38bdf8" stroke="#e0f2fe" stroke-width="1.2"/>'
		+ '<path d="M12 6.8v9.4" stroke="#facc15" stroke-width="2" stroke-linecap="round"/>',

	// Dungeons & Dragons: огненный дракон-амперсанд (&)
	'dungeons dragons': '<circle cx="12" cy="12" r="9" fill="#991b1b" stroke="#fbbf24" stroke-width="1.4"/>'
		+ '<path d="M15.8 17.6L8.8 9.2a2.6 2.6 0 1 1 4.2-2.8c.4 1-.4 2.4-2 3.4l-2.2 1.4a3 3 0 1 0 4.8 3.6l3-3.6" fill="none" stroke="#fef08a" stroke-width="2" stroke-linecap="round"/>',

	// Elden Ring: переплетённые золотые кольца Кольца Элден
	'elden ring': '<path d="M12 2.8v18.4" stroke="#facc15" stroke-width="1.6" stroke-linecap="round"/>'
		+ '<circle cx="12" cy="9.2" r="4.4" fill="none" stroke="#fde047" stroke-width="1.5"/>'
		+ '<circle cx="8.6" cy="14" r="4.4" fill="none" stroke="#f59e0b" stroke-width="1.5"/>'
		+ '<circle cx="15.4" cy="14" r="4.4" fill="none" stroke="#f59e0b" stroke-width="1.5"/>'
		+ '<path d="M5.4 6.6c4.2 2 9 2 13.2 0" fill="none" stroke="#fef08a" stroke-width="1.5" stroke-linecap="round"/>',

	// Europa Universalis IV: золотой глобус-королевская держава
	'europa universalis': '<path d="M12 2.4v4M10.2 4.2h3.6" stroke="#facc15" stroke-width="1.8" stroke-linecap="round"/>'
		+ '<circle cx="12" cy="13.6" r="7.4" fill="#1d4ed8" stroke="#facc15" stroke-width="1.6"/>'
		+ '<path d="M4.8 13.6h14.4M12 6.2v14.8" stroke="#fde047" stroke-width="1.3"/>',

	// Fallout: радиационный трилистник в жёлто-синем круге
	'fallout': '<circle cx="12" cy="12" r="9" fill="#facc15" stroke="#1d4ed8" stroke-width="1.8"/>'
		+ '<path d="M12 12L8.4 5.8a7.2 7.2 0 0 1 7.2 0zM12 12h7.2a7.2 7.2 0 0 1-3.6 6.2zM12 12l-3.6 6.2A7.2 7.2 0 0 1 4.8 12z" fill="#1e293b"/>'
		+ '<circle cx="12" cy="12" r="2.2" fill="#facc15" stroke="#1e293b" stroke-width="1.2"/>',

	// Films with Ъ: кинорамка с твёрдым знаком Ъ
	'films with ': '<rect x="3" y="4.2" width="18" height="15.6" rx="2.4" fill="#1e293b" stroke="#f59e0b" stroke-width="1.5"/>'
		+ '<path d="M6.8 7.8h3.4v8.6h4a2.4 2.4 0 0 0 0-4.8h-4" fill="none" stroke="#fef08a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',

	// Geometry Dash: легендарный неоновый кубик с лицом
	'geometry dash': '<rect x="3.4" y="3.4" width="17.2" height="17.2" rx="2.2" fill="#22c55e" stroke="#facc15" stroke-width="1.8"/>'
		+ '<rect x="6.4" y="7" width="3.8" height="3.8" rx="0.5" fill="#06b6d4"/>'
		+ '<rect x="13.8" y="7" width="3.8" height="3.8" rx="0.5" fill="#06b6d4"/>'
		+ '<rect x="6.4" y="13.6" width="11.2" height="3" rx="0.6" fill="#06b6d4"/>',

	// Heroes of Might and Magic: золотой замок с башнями
	'heroes of might and magic': '<path d="M4.2 20.4V9.2h2.4v2.4h2.4V6.4h2.2v2h1.6v-2H15v5.2h2.4V9.2h2.4v11.2z" fill="#eab308" stroke="#fef08a" stroke-width="1.1" stroke-linejoin="round"/>'
		+ '<path d="M10.2 20.4v-4.2a1.8 1.8 0 0 1 3.6 0v4.2z" fill="#1e293b"/>',

	// Hollow Knight: белая рогатая маска Рыцаря
	'hollow knight': '<path d="M7.2 10.6C5.6 7.4 5.8 4.4 8.2 3c-.6 2.2.2 4 2 5h3.6c1.8-1 2.6-2.8 2-5 2.4 1.4 2.6 4.4 1 7.6 1 2 1 5.2-.4 7.2-1.2 1.8-2.8 2.8-4.4 2.8s-3.2-1-4.4-2.8c-1.4-2-1.4-5.2-.4-7.2z" fill="#f8fafc" stroke="#94a3b8" stroke-width="1.2"/>'
		+ '<ellipse cx="9.4" cy="14.2" rx="1.6" ry="2.2" fill="#0f172a"/><ellipse cx="14.6" cy="14.2" rx="1.6" ry="2.2" fill="#0f172a"/>',

	// Hololive: фирменный голубой треугольник-призма
	'hololive': '<polygon points="12,3 21,19.4 3,19.4" fill="#38bdf8" stroke="#e0f2fe" stroke-width="1.3" stroke-linejoin="round"/>'
		+ '<polygon points="12,9.2 16.4,17.2 7.6,17.2" fill="#0284c7"/>'
		+ '<circle cx="12" cy="14.6" r="1.4" fill="#ffffff"/>',

	// Hotline Miami: неоновая маска петуха Ричарда
	'hotline miami': '<path d="M8.2 6.8L9.6 3l2.2 2.4L14 3.4l.8 3.6a6 6 0 0 1 4 5.8v5.2H5.2v-5.2a6 6 0 0 1 3-6z" fill="#f472b6" stroke="#38bdf8" stroke-width="1.3"/>'
		+ '<polygon points="12,12.2 17.6,14.2 12,16.4" fill="#facc15"/>'
		+ '<circle cx="9.6" cy="11.2" r="1.2" fill="#0f172a"/>',

	// Hunter x Hunter: эмблема ассоциации Охотников (крест в ромбе)
	'hunter x hunter': '<rect x="3" y="4.6" width="18" height="14.8" rx="2" fill="#18181b" stroke="#ef4444" stroke-width="1.5"/>'
		+ '<path d="M5.6 7.4l12.8 9.2M18.4 7.4L5.6 16.6" stroke="#ef4444" stroke-width="2.2" stroke-linecap="round"/>'
		+ '<circle cx="12" cy="12" r="2.2" fill="#f8fafc"/>',

	// KoRn: перевёрнутая царапаная буква R
	'korn': '<rect x="3.2" y="3.2" width="17.6" height="17.6" rx="2.6" fill="#27272a" stroke="#dc2626" stroke-width="1.5"/>'
		+ '<path d="M15.4 17.6V6.4h-4.6a2.8 2.8 0 0 0 0 5.6h4.6M11.4 12l-3.4 5.6" fill="none" stroke="#f8fafc" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>',

	// Lacrimosa: готический арлекин с чёрно-белой слезой
	'lacrimosa': '<path d="M12 2.8C8.4 8 6 11.4 6 14.6a6 6 0 0 0 12 0c0-3.2-2.4-6.6-6-11.8z" fill="#18181b" stroke="#e2e8f0" stroke-width="1.5"/>'
		+ '<path d="M12 2.8c3.6 5.2 6 8.6 6 11.8a6 6 0 0 1-6 6z" fill="#e2e8f0"/>',

	// Leo Moracchioli: метал-банджо/гитара с рогами
	'leo moracchioli': '<circle cx="12" cy="14" r="6.4" fill="#ea580c" stroke="#fed7aa" stroke-width="1.3"/>'
		+ '<path d="M7.6 9L5.4 4.2 10 7.4M16.4 9l2.2-4.8-4.6 3.2" fill="#f97316"/>'
		+ '<path d="M9.6 14h4.8M12 11.6v4.8" stroke="#fef08a" stroke-width="1.8" stroke-linecap="round"/>',

	// Lida: неоново-розовый молниеносный рейв-смайл
	'lida': '<circle cx="12" cy="12" r="8.8" fill="#d946ef" stroke="#f5d0fe" stroke-width="1.4"/>'
		+ '<path d="M7.4 9.6l2.6 1.8-2.6 1.2M16.6 9.6L14 11.4l2.6 1.2" fill="none" stroke="#fef08a" stroke-width="1.7" stroke-linecap="round"/>'
		+ '<path d="M8.6 15.8c1.8 1.6 5 1.6 6.8 0" fill="none" stroke="#ffffff" stroke-width="1.6" stroke-linecap="round"/>',

	// Lil Peep: сломанное розовое эмо-сердце
	'lil peep': '<path d="M12 20.4C7 17 3.8 13.8 3.8 9.8A4.4 4.4 0 0 1 12 7.4a4.4 4.4 0 0 1 8.2 2.4c0 4-3.2 7.2-8.2 10.6z" fill="#f472b6" stroke="#fbcfe8" stroke-width="1.2"/>'
		+ '<path d="M12 7.4l-1.6 3.6 2.8 1.8-1.8 4.4" fill="none" stroke="#18181b" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',

	// Limbus Company: огненный циферблат Данте
	'limbus company': '<circle cx="12" cy="12" r="7.8" fill="#18181b" stroke="#ef4444" stroke-width="2"/>'
		+ '<path d="M12 4.2V2M12 22v-2.2M4.2 12H2M22 12h-2.2M6.4 6.4L4.8 4.8M19.2 19.2l-1.6-1.6M17.6 6.4l1.6-1.6M4.8 19.2l1.6-1.6" stroke="#f97316" stroke-width="1.8" stroke-linecap="round"/>'
		+ '<path d="M12 7.8V12l3.2 2" fill="none" stroke="#facc15" stroke-width="1.8" stroke-linecap="round"/>',

	// Little Kitty, Big City: милый чёрный котёнок с зелёными глазами
	'little kitty big city': '<path d="M5.4 11.4L4.6 4.8l5 3.4h4.8l5-3.4-.8 6.6a6.6 6.6 0 0 1-13.2 0z" fill="#1e293b" stroke="#94a3b8" stroke-width="1.3"/>'
		+ '<circle cx="9.4" cy="12.2" r="1.5" fill="#4ade80"/><circle cx="14.6" cy="12.2" r="1.5" fill="#4ade80"/>'
		+ '<path d="M11 14.6h2l-1 1.2z" fill="#f472b6"/>',

	// Miside: розовый бантик и глючный экран Миты
	'miside': '<rect x="4" y="4" width="16" height="16" rx="3" fill="#ec4899" stroke="#38bdf8" stroke-width="1.5"/>'
		+ '<path d="M7.4 9.6h9.2M7.4 14.4h5.6" stroke="#ffffff" stroke-width="2" stroke-linecap="round"/>'
		+ '<circle cx="15.8" cy="14.4" r="1.4" fill="#38bdf8"/>',

	// Monster Girl Quest: фиолетово-золотой магический кристалл
	'monster girl quest': '<polygon points="12,2.4 18.4,9.6 12,21.6 5.6,9.6" fill="#a855f7" stroke="#f0abfc" stroke-width="1.3" stroke-linejoin="round"/>'
		+ '<polygon points="12,5.6 15.6,9.6 12,17.4 8.4,9.6" fill="#e879f9"/>',

	// My Little Pony: Дружба — это чудо: розовый крылатый кристалл-знак отличия
	'my little pony': '<path d="M12 2.8l2 5.4 5.6 1.2-4.6 3.6 1.2 5.8-4.2-3.2-4.2 3.2 1.2-5.8L4.4 9.4 10 8.2z" fill="#f472b6" stroke="#fde047" stroke-width="1.3" stroke-linejoin="round"/>'
		+ '<circle cx="12" cy="11.6" r="2.2" fill="#38bdf8"/>',

	// Nautilus Pompilius: спиральная раковина наутилуса
	'nautilus pompilius': '<path d="M12 12a1.8 1.8 0 1 1-1.8-1.8 3.6 3.6 0 0 1 3.6 3.6 5.6 5.6 0 0 1-5.6 5.6C4.8 19.4 3 16.4 3 12.6 3 7.2 7.2 3.2 12.4 3.2c4.8 0 8.4 3.6 8.4 8.2" fill="none" stroke="#38bdf8" stroke-width="2.1" stroke-linecap="round"/>',

	// Need for Speed: Carbon: синий спидометр с пламенем нитро
	'need for speed': '<circle cx="12" cy="12" r="8.8" fill="#0f172a" stroke="#38bdf8" stroke-width="1.6"/>'
		+ '<path d="M6.4 15.6a6.4 6.4 0 1 1 11.2 0" fill="none" stroke="#06b6d4" stroke-width="1.8" stroke-linecap="round"/>'
		+ '<path d="M12 13.4l4.8-5.4" stroke="#f97316" stroke-width="2.2" stroke-linecap="round"/>'
		+ '<circle cx="12" cy="13.4" r="1.8" fill="#f8fafc"/>',

	// Optimus Gang: оранжевые солнцезащитные очки
	'optimus gang': '<rect x="3" y="8.8" width="7.8" height="6.4" rx="1.6" fill="#f97316" stroke="#fed7aa" stroke-width="1.3"/>'
		+ '<rect x="13.2" y="8.8" width="7.8" height="6.4" rx="1.6" fill="#f97316" stroke="#fed7aa" stroke-width="1.3"/>'
		+ '<path d="M10.8 11.2h2.4M5 10.6l2.4 2.4M15.2 10.6l2.4 2.4" stroke="#ffffff" stroke-width="1.4" stroke-linecap="round"/>',

	// Otto Dix: тёмный кибер-крест анкх
	'otto dix': '<circle cx="12" cy="7.4" r="3.6" fill="none" stroke="#a855f7" stroke-width="2.1"/>'
		+ '<path d="M12 11v10.2M7.2 14.4h9.6" stroke="#c084fc" stroke-width="2.1" stroke-linecap="round"/>',

	// Paladins: голубой кристалл паладина в золотой оправе
	'paladins': '<polygon points="12,2.6 19,12 12,21.4 5,12" fill="#0ea5e9" stroke="#facc15" stroke-width="1.6" stroke-linejoin="round"/>'
		+ '<polygon points="12,6.4 15.6,12 12,17.6 8.4,12" fill="#bae6fd"/>',

	// Path of Exile: сфера Хаоса с лицами
	'path of exile': '<circle cx="12" cy="12" r="8.6" fill="#d97706" stroke="#fde68a" stroke-width="1.5"/>'
		+ '<circle cx="9.2" cy="10.2" r="1.4" fill="#451a03"/><circle cx="14.8" cy="10.2" r="1.4" fill="#451a03"/>'
		+ '<path d="M8.6 15c1.8 1.6 5 1.6 6.8 0M12 6.4v2.4" fill="none" stroke="#451a03" stroke-width="1.5" stroke-linecap="round"/>',

	// Payday 2: клоунская маска Далласа со звёздами
	'payday': '<path d="M5.6 9.6C5.6 5.8 8.4 3.4 12 3.4s6.4 2.4 6.4 6.2v4.8c0 3.8-2.8 6.4-6.4 6.4s-6.4-2.6-6.4-6.4z" fill="#f8fafc" stroke="#94a3b8" stroke-width="1.2"/>'
		+ '<path d="M5.6 9.6C5.6 5.8 8.4 3.4 12 3.4v6.2z" fill="#2563eb"/>'
		+ '<path d="M6.4 13.2h11.2M7.2 16h9.6" stroke="#dc2626" stroke-width="1.7"/>'
		+ '<circle cx="9.2" cy="10.4" r="1.4" fill="#0f172a"/><circle cx="14.8" cy="10.4" r="1.4" fill="#0f172a"/>',

	// Persona: белая маска Призрачного Похитителя на красном
	'persona': '<circle cx="12" cy="12" r="9" fill="#dc2626"/>'
		+ '<path d="M4.6 10.6c2.6-2.4 5.2-2.4 7.4.4 2.2-2.8 4.8-2.8 7.4-.4-1.4 4.2-4.2 5.4-7.4 3.2-3.2 2.2-6 1-7.4-3.2z" fill="#f8fafc"/>'
		+ '<circle cx="8.6" cy="11.4" r="1.3" fill="#0f172a"/><circle cx="15.4" cy="11.4" r="1.3" fill="#0f172a"/>',

	// PHARAOH: египетская маска фараона
	'pharaoh': '<path d="M5 18.8L7 6.8A5.2 5.2 0 0 1 12 3.4a5.2 5.2 0 0 1 5 3.4l2 12-4-1.4V20H9v-2.6z" fill="#eab308" stroke="#fef08a" stroke-width="1.2" stroke-linejoin="round"/>'
		+ '<path d="M6.4 11.2h11.2M5.8 14.4h12.4" stroke="#1e3a8a" stroke-width="1.6"/>'
		+ '<circle cx="12" cy="7.6" r="1.6" fill="#0f172a"/>',

	// Popee the Performer: красно-белый полосатый колпак зайца-клоуна
	'popee the performer': '<path d="M7.6 11.4L6.2 3.6l3.8 5.2h4l3.8-5.2-1.4 7.8a6 6 0 0 1-8.8 0z" fill="#ef4444" stroke="#ffffff" stroke-width="1.3"/>'
		+ '<circle cx="12" cy="15.2" r="5.2" fill="#fef3c7" stroke="#f97316" stroke-width="1.2"/>'
		+ '<circle cx="10.2" cy="14.6" r="1" fill="#0f172a"/><circle cx="13.8" cy="14.6" r="1" fill="#0f172a"/>',

	// Project Zomboid: пожарный топор выжившего
	'project zomboid': '<path d="M5.4 19.6L16.4 8.6" stroke="#d97706" stroke-width="2.4" stroke-linecap="round"/>'
		+ '<path d="M12.4 5.2c3.2-1.4 6.4.4 7.4 3.6l-4.2 3.4-3.8-3.8z" fill="#ef4444" stroke="#fca5a5" stroke-width="1.1" stroke-linejoin="round"/>',

	// Python: две переплетённые змейки (синяя и жёлтая)
	'python': '<path d="M12 3.4c-3.2 0-4.4 1.4-4.4 3.6v2h4.4v1H6.2C4.2 10 3.2 11.6 3.2 14s1 4 3 4h1.6v-2.2c0-2 1.4-3.4 3.4-3.4h4.4c1.6 0 2.8-1.2 2.8-2.8V7c0-2.2-1.6-3.6-6.4-3.6z" fill="#3b82f6"/>'
		+ '<path d="M12 20.6c3.2 0 4.4-1.4 4.4-3.6v-2H12v-1h5.8c2 0 3-1.6 3-4s-1-4-3-4h-1.6v2.2c0 2-1.4 3.4-3.4 3.4H8.4c-1.6 0-2.8 1.2-2.8 2.8V17c0 2.2 1.6 3.6 6.4 3.6z" fill="#facc15"/>'
		+ '<circle cx="9.8" cy="6.2" r="0.9" fill="#ffffff"/><circle cx="14.2" cy="17.8" r="0.9" fill="#0f172a"/>',

	// Rock Music: барабанная установка / тарелка и палочки
	'rock music': '<ellipse cx="12" cy="15.2" rx="7.6" ry="4.4" fill="#ef4444" stroke="#fca5a5" stroke-width="1.3"/>'
		+ '<ellipse cx="12" cy="13.4" rx="7.6" ry="3.2" fill="#f8fafc" stroke="#94a3b8" stroke-width="1.2"/>'
		+ '<path d="M5.4 5.4l6.2 7M18.6 5.4l-6.2 7" stroke="#f59e0b" stroke-width="2" stroke-linecap="round"/>',

	// Rush Royale: башня защиты с синим кристаллом
	'rush royale': '<path d="M6.4 20.4l1.4-11.2h8.4l1.4 11.2z" fill="#4f46e5" stroke="#a5b4fc" stroke-width="1.2"/>'
		+ '<path d="M5.8 9.2V5.4h2.8v2h2v-2h2.8v2h2v-2h2.8v3.8z" fill="#facc15"/>'
		+ '<polygon points="12,11.2 14.4,14.6 12,18 9.6,14.6" fill="#38bdf8"/>',

	// Sabaton: стальной рыцарский шлем-забрало и буква S
	'sabaton': '<path d="M12 2.8l7.2 3v6.8c0 4.6-3 7.8-7.2 9-4.2-1.2-7.2-4.4-7.2-9V5.8z" fill="#64748b" stroke="#e2e8f0" stroke-width="1.4"/>'
		+ '<path d="M14.8 8.2c-.8-.8-2-1.2-3.4-1-1.4.2-2.2 1-2.2 2 0 1.4 1.4 1.8 2.8 2.2 1.6.4 2.8 1 2.8 2.4 0 1.2-1 2.2-2.8 2.4-1.4.2-2.6-.2-3.4-1" fill="none" stroke="#facc15" stroke-width="2" stroke-linecap="round"/>',

	// Sekiro: Shadows Die Twice: японская катана и алый лепесток
	'sekiro': '<path d="M4.2 19.6C8.8 14.6 13.8 9.4 19.8 4.4" fill="none" stroke="#e2e8f0" stroke-width="2.4" stroke-linecap="round"/>'
		+ '<path d="M6.8 13.6l3.4 3.4" stroke="#f59e0b" stroke-width="2.2" stroke-linecap="round"/>'
		+ '<circle cx="16.4" cy="15.4" r="3" fill="#dc2626"/>',

	// Silent Hill: пирамида Пирамидоголового в тумане
	'silent hill': '<polygon points="12,2.8 20.4,19.4 3.6,19.4" fill="#7f1d1d" stroke="#94a3b8" stroke-width="1.5" stroke-linejoin="round"/>'
		+ '<path d="M12 2.8v16.6" stroke="#b91c1c" stroke-width="1.4"/>'
		+ '<path d="M2.6 19.4h18.8" stroke="#cbd5e1" stroke-width="1.8" stroke-linecap="round"/>',

	// Smite: золотая молния Зевса
	'smite': '<circle cx="12" cy="12" r="9" fill="#0f172a" stroke="#eab308" stroke-width="1.5"/>'
		+ '<path d="M14 4.2L6.8 12.8h4.6l-1.4 7 7.2-8.6h-4.6z" fill="#facc15" stroke="#fef08a" stroke-width="0.9"/>',

	// Snowrunner: массивное внедорожное колесо в снегу
	'snowrunner': '<circle cx="12" cy="12" r="8.4" fill="#334155" stroke="#cbd5e1" stroke-width="2.2" stroke-dasharray="3 2"/>'
		+ '<circle cx="12" cy="12" r="4.2" fill="#38bdf8" stroke="#0f172a" stroke-width="1.3"/>'
		+ '<circle cx="12" cy="12" r="1.4" fill="#0f172a"/>',

	// SOMA: глубоководный скафандр с бирюзовым огнём
	'soma': '<circle cx="12" cy="12" r="8.4" fill="#1e293b" stroke="#06b6d4" stroke-width="1.6"/>'
		+ '<circle cx="12" cy="12" r="4.6" fill="#0891b2" stroke="#67e8f9" stroke-width="1.3"/>'
		+ '<path d="M12 7.4v9.2M7.4 12h9.2" stroke="#164e63" stroke-width="1.3"/>',

	// Sopor Aeternus: готический полумесяц и чёрная роза
	'sopor aeternus': '<path d="M16.8 16.4A7.6 7.6 0 0 1 8.4 4.6a8 8 0 1 0 10.6 10.6z" fill="#4c1d95" stroke="#c4b5fd" stroke-width="1.3"/>'
		+ '<path d="M15.4 6.2l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" fill="#f8fafc"/>',

	// ssshhhiiittt!: красный восклицательный знак и молния панка
	'ssshhhiiittt': '<rect x="3.4" y="3.4" width="17.2" height="17.2" rx="3.2" fill="#dc2626" stroke="#fecaca" stroke-width="1.3"/>'
		+ '<path d="M8.6 6.8v7.6M12 6.8v7.6M15.4 6.8v7.6" stroke="#ffffff" stroke-width="2" stroke-linecap="round"/>'
		+ '<circle cx="8.6" cy="17.4" r="1.1" fill="#ffffff"/><circle cx="12" cy="17.4" r="1.1" fill="#ffffff"/><circle cx="15.4" cy="17.4" r="1.1" fill="#ffffff"/>',

	// StarCraft: терранский/протосский синий кристалл минералов
	'starcraft': '<polygon points="12,2.4 16.4,8 14.8,20.4 9.2,20.4 7.6,8" fill="#38bdf8" stroke="#e0f2fe" stroke-width="1.2" stroke-linejoin="round"/>'
		+ '<polygon points="7.4,10.6 3.6,13.6 6.4,20.4 9.2,20.4" fill="#0284c7" stroke="#bae6fd" stroke-width="1"/>'
		+ '<polygon points="16.6,10.6 20.4,13.6 17.6,20.4 14.8,20.4" fill="#0284c7" stroke="#bae6fd" stroke-width="1"/>',

	// Stardew Valley: золотая курица / звёздный плод Стардроп
	'stardew valley': '<path d="M12 3.2l2.4 5.2 5.6.8-4.2 3.8 1.2 5.6L12 15.8l-5 2.8 1.2-5.6L4 9.2l5.6-.8z" fill="#a855f7" stroke="#e9d5ff" stroke-width="1.3" stroke-linejoin="round"/>'
		+ '<path d="M10.4 3.4L12 1.8l1.6 1.6" fill="none" stroke="#22c55e" stroke-width="2" stroke-linecap="round"/>',

	// Subnautica: батискаф Циклоп / пузыри океана
	'subnautica': '<ellipse cx="12" cy="13.2" rx="8.6" ry="5.4" fill="#facc15" stroke="#ca8a04" stroke-width="1.3"/>'
		+ '<circle cx="15.4" cy="13.2" r="2.8" fill="#38bdf8" stroke="#0369a1" stroke-width="1.3"/>'
		+ '<path d="M10 7.8V5.2h3.4" fill="none" stroke="#facc15" stroke-width="2" stroke-linecap="round"/>'
		+ '<circle cx="6.2" cy="6.2" r="1.3" fill="#7dd3fc"/>',

	// Sword Art Online: скрещённые мечи Кирито (чёрный и голубой)
	'sword art online': '<path d="M4.6 19.4L19.4 4.6" stroke="#38bdf8" stroke-width="2.4" stroke-linecap="round"/>'
		+ '<path d="M19.4 19.4L4.6 4.6" stroke="#94a3b8" stroke-width="2.4" stroke-linecap="round"/>'
		+ '<path d="M6.4 14.4l3.2 3.2M17.6 14.4l-3.2 3.2" stroke="#facc15" stroke-width="2" stroke-linecap="round"/>',

	// Taylor Swift: искрящаяся розовая гитара-звезда Eras
	'taylor swift': '<path d="M12 2.4l2.2 6.2 6.4 2.2-6.4 2.2-2.2 6.2-2.2-6.2-6.4-2.2 6.4-2.2z" fill="#f472b6" stroke="#fdf2f8" stroke-width="1.2" stroke-linejoin="round"/>'
		+ '<circle cx="17.8" cy="5.6" r="1.4" fill="#fde047"/><circle cx="6.2" cy="18.2" r="1.2" fill="#38bdf8"/>',

	// Tekken: огненный кулак железного турнира
	'tekken': '<path d="M5.4 13.8V8.4a1.6 1.6 0 0 1 3.2 0v2.4h.6V7a1.6 1.6 0 0 1 3.2 0v3.8h.6V7.6a1.6 1.6 0 0 1 3.2 0v3.2h.6V9.2a1.4 1.4 0 0 1 2.8 0v5.4c0 3.6-2.8 6.2-6.6 6.2h-1.6c-3.4 0-6-2.4-6-7z" fill="#f97316" stroke="#fef08a" stroke-width="1.2"/>',

	// The Cure: паутина и готическая роза
	'the cure': '<circle cx="12" cy="12" r="8.8" fill="#18181b" stroke="#94a3b8" stroke-width="1.3"/>'
		+ '<path d="M12 3.2v17.6M3.2 12h17.6M5.8 5.8l12.4 12.4M18.2 5.8L5.8 18.2" stroke="#64748b" stroke-width="1"/>'
		+ '<circle cx="12" cy="12" r="4.6" fill="none" stroke="#e2e8f0" stroke-width="1.2"/>'
		+ '<circle cx="12" cy="12" r="1.8" fill="#ef4444"/>',

	// The Prodigy: зелёный муравей-эмблема
	'the prodigy': '<circle cx="12" cy="7" r="2.6" fill="#22c55e"/><circle cx="12" cy="12.2" r="2.2" fill="#22c55e"/><ellipse cx="12" cy="17.6" rx="3" ry="3.4" fill="#16a34a"/>'
		+ '<path d="M9.6 11.4L4.4 8.6M14.4 11.4l5.2-2.8M9.6 13.2L4.2 14.4M14.4 13.2l5.4 1.2M9.6 16.4L5.4 20M14.4 16.4l4.2 3.6" stroke="#4ade80" stroke-width="1.5" stroke-linecap="round"/>',

	// This Is the Police: полицейский жетон со звездой
	'this is the police': '<path d="M12 2.4l7.6 2.8v6.2c0 4.8-3.2 8.4-7.6 10-4.4-1.6-7.6-5.2-7.6-10V5.2z" fill="#1e3a8a" stroke="#facc15" stroke-width="1.5"/>'
		+ '<path d="M12 6.8l1.3 2.8 3 .4-2.2 2.1.6 3-2.7-1.5-2.7 1.5.6-3-2.2-2.1 3-.4z" fill="#facc15"/>',

	// Twenty One Pilots: знак |- / в красном и синем
	'twenty one pilots': '<circle cx="12" cy="12" r="9" fill="#18181b" stroke="#f8fafc" stroke-width="1.4"/>'
		+ '<path d="M7.6 7v10" stroke="#38bdf8" stroke-width="2.2" stroke-linecap="round"/>'
		+ '<path d="M9.6 12h3.4" stroke="#f8fafc" stroke-width="2.2" stroke-linecap="round"/>'
		+ '<path d="M16.8 7l-3.2 10" stroke="#ef4444" stroke-width="2.2" stroke-linecap="round"/>',

	// TypeScript: синий квадрат TS
	'typescript': '<rect x="3" y="3" width="18" height="18" rx="2.6" fill="#2563eb" stroke="#93c5fd" stroke-width="1.2"/>'
		+ '<path d="M6.4 10.6h5.6M9.2 10.6v7M17.8 11.4c-.6-.6-1.4-.9-2.2-.8-1 .1-1.6.7-1.6 1.5 0 1 1 1.3 2 1.6 1.2.4 2 .9 2 2 0 1-.8 1.8-2.2 1.8-1 0-1.8-.3-2.4-.9" fill="none" stroke="#ffffff" stroke-width="1.8" stroke-linecap="round"/>',

	// Undertale: пиксельное красное сердце Решимости
	'undertale': '<path d="M6 6h4v2h4V6h4v2h2v5h-2v2h-2v2h-2v2h-4v-2H8v-2H6v-2H4V8h2z" fill="#ef4444" stroke="#fca5a5" stroke-width="0.9"/>',

	// War Selection: каменный топор и пушка (эпохи войны)
	'war selection': '<path d="M4.6 18.8L17.6 5.8" stroke="#d97706" stroke-width="2.4" stroke-linecap="round"/>'
		+ '<path d="M13 4.8l5.8 5.8-2.8 2.8-5.8-5.8z" fill="#94a3b8" stroke="#e2e8f0" stroke-width="1.1"/>'
		+ '<circle cx="16.8" cy="17.2" r="2.6" fill="#475569" stroke="#f97316" stroke-width="1.3"/>',

	// Warface: угловатый череп-эмблема бойца
	'warface': '<polygon points="12,2.6 19.6,7.6 17.6,17.2 12,21.2 6.4,17.2 4.4,7.6" fill="#18181b" stroke="#ef4444" stroke-width="1.6" stroke-linejoin="round"/>'
		+ '<path d="M7.6 10.6l3.4 1.6-3.4.8zM16.4 10.6L13 12.2l3.4.8z" fill="#ef4444"/>'
		+ '<path d="M9.6 16.4h4.8" stroke="#f8fafc" stroke-width="1.7" stroke-linecap="round"/>',

	// WWE: фирменный двойной знак W с красной чертой
	'wwe': '<path d="M3.6 5.6l3.4 11.4 3.4-8.4 3.4 8.4 3.4-11.4" fill="none" stroke="#f8fafc" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>'
		+ '<path d="M5.6 19.4h12.8" stroke="#dc2626" stroke-width="2.4" stroke-linecap="round"/>',

	// Yakuza: алый японский герб-дракон / цветок лотоса
	'yakuza': '<circle cx="12" cy="12" r="8.8" fill="#18181b" stroke="#dc2626" stroke-width="1.6"/>'
		+ '<path d="M12 5.4c2.8 2.2 4.2 4.8 4.2 7.6 0 2.6-1.8 4.8-4.2 5.6-2.4-.8-4.2-3-4.2-5.6 0-2.8 1.4-5.4 4.2-7.6z" fill="#ef4444"/>'
		+ '<path d="M7.4 11.4c1.6 1.6 3 2.4 4.6 2.4s3-.8 4.6-2.4" fill="none" stroke="#fef08a" stroke-width="1.5" stroke-linecap="round"/>',

	// Zenless Zone Zero: неоново-лаймовый Банбу / ZZZ
	'zenless zone zero': '<rect x="3" y="3" width="18" height="18" rx="3.4" fill="#18181b" stroke="#a3e635" stroke-width="1.6"/>'
		+ '<path d="M6.4 7.4h11.2L6.4 16.6h11.2" fill="none" stroke="#a3e635" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>',

	// Фёдор Достоевский: классическая книга и золотое перо
	'fedor dostoevskii': '<rect x="4.5" y="3.5" width="12.5" height="17" rx="1.8" fill="#7f1d1d" stroke="#fbbf24" stroke-width="1.3"/>'
		+ '<path d="M7.5 3.5v17M10 8h4.5M10 11.2h4" stroke="#fde68a" stroke-width="1.3" stroke-linecap="round"/>'
		+ '<path d="M13.5 18.5l6.5-10.5c-2.6-.2-4.8 1.3-6 4l-1.2 4.6z" fill="#fbbf24" stroke="#b45309" stroke-width="0.9"/>',
};

export const subjectIconId = key => 'si-' + String(key ?? '').trim().replace(/[^a-z0-9]+/g, '-');

/** Собрать SVG-спрайт /subject-icons.svg со всеми 339 <symbol viewBox="0 0 24 24">. */
export function buildSubjectIconsSprite() {
	const symbols = Object.entries(SUBJECT_ICONS)
		.map(([key, body]) => `<symbol id="${subjectIconId(key)}" viewBox="0 0 24 24">${body}</symbol>`)
		.join('');

	return `<svg xmlns="http://www.w3.org/2000/svg">${symbols}</svg>`;
}
