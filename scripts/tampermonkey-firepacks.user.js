// ==UserScript==
// @name         FirePacks Steam Workshop Moderation Helper
// @namespace    https://firepacks.net/
// @version      1.0.0
// @description  Показывает вердикт FirePacks по плагиату и дубликатам прямо на странице Мастерской Steam (SIGame) с 1-клик копированием причины и отметкой бана.
// @author       FirePacks
// @match        https://steamcommunity.com/sharedfiles/filedetails/*
// @match        https://steamcommunity.com/workshop/filedetails/*
// @connect      firepacks.net
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// ==/UserScript==

(function () {
	'use strict';

	const SIGAME_APP_ID = '3553500';
	const DEFAULT_ORIGIN = 'https://firepacks.net';
	const KEY_API = 'fp_admin_api_key';
	const KEY_ORIGIN = 'fp_origin';

	const params = new URLSearchParams(window.location.search);
	const steamId = (params.get('id') || '').trim();

	if (!/^\d{5,20}$/.test(steamId)) {
		return;
	}

	// Срабатываем только на элементах Мастерской SIGame (AppID 3553500)
	const isSigamePage = Boolean(
		document.querySelector(`a[href*="/app/${SIGAME_APP_ID}"]`)
		|| document.querySelector(`a[href*="appid=${SIGAME_APP_ID}"]`)
		|| document.body?.innerHTML?.includes(`appid=${SIGAME_APP_ID}`),
	);

	if (!isSigamePage) {
		return;
	}

	const getOrigin = () => (GM_getValue(KEY_ORIGIN, DEFAULT_ORIGIN) || DEFAULT_ORIGIN).replace(/\/+$/, '');
	const getApiKey = () => String(GM_getValue(KEY_API, '') || '').trim();

	function promptConfig() {
		const currentKey = getApiKey();
		const nextKey = window.prompt(
			'Введите API-ключ владельца FirePacks (fp_… из настроек профиля):',
			currentKey,
		);

		if (nextKey === null) {
			return false;
		}

		GM_setValue(KEY_API, nextKey.trim());
		return true;
	}

	if (typeof GM_registerMenuCommand === 'function') {
		GM_registerMenuCommand('FirePacks: задать API-ключ', () => {
			if (promptConfig()) {
				loadWidget();
			}
		});
		GM_registerMenuCommand('FirePacks: задать адрес сервера', () => {
			const next = window.prompt('Адрес FirePacks:', getOrigin());

			if (next && next.trim()) {
				GM_setValue(KEY_ORIGIN, next.trim().replace(/\/+$/, ''));
				loadWidget();
			}
		});
	}

	function apiRequest(method, path, body = null) {
		const apiKey = getApiKey();
		const url = `${getOrigin()}${path}`;
		const headers = {
			Authorization: `Bearer ${apiKey}`,
		};

		if (body !== null) {
			headers['Content-Type'] = 'application/json';
		}

		if (typeof GM_xmlhttpRequest === 'function') {
			return new Promise((resolve, reject) => {
				GM_xmlhttpRequest({
					method,
					url,
					headers,
					data: body !== null ? JSON.stringify(body) : undefined,
					onload: response => {
						try {
							const data = JSON.parse(response.responseText || '{}');

							if (response.status >= 400 || data.error) {
								reject(new Error(data.error || `HTTP ${response.status}`));
							} else {
								resolve(data);
							}
						} catch (error) {
							reject(new Error(`Некорректный ответ (${response.status}): ${error.message}`));
						}
					},
					onerror: () => reject(new Error('Сеть недоступна')),
				});
			});
		}

		return fetch(url, {
			method,
			headers,
			body: body !== null ? JSON.stringify(body) : undefined,
		}).then(async response => {
			const data = await response.json();

			if (!response.ok || data.error) {
				throw new Error(data.error || `HTTP ${response.status}`);
			}

			return data;
		});
	}

	function copyToClipboard(text) {
		if (typeof GM_setClipboard === 'function') {
			GM_setClipboard(text, 'text');
			return Promise.resolve(true);
		}

		if (navigator.clipboard?.writeText) {
			return navigator.clipboard.writeText(text).then(() => true).catch(() => false);
		}

		return Promise.resolve(false);
	}

	function el(tag, styles = {}, text = '') {
		const node = document.createElement(tag);
		Object.assign(node.style, styles);

		if (text) {
			node.textContent = text;
		}

		return node;
	}

	function formatDate(ts) {
		if (!ts) {
			return '';
		}

		const d = new Date(ts < 1e12 ? ts * 1000 : ts);
		return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('ru-RU');
	}

	function donorUrl(source, origin) {
		if (source.steamId) {
			return `https://steamcommunity.com/sharedfiles/filedetails/?id=${source.steamId}`;
		}

		if (source.vkTopic) {
			return source.vkComment ? `${source.vkTopic}?post=${source.vkComment}` : source.vkTopic;
		}

		return `${origin}/pack/${source.id}${source.slug ? `-${source.slug}` : ''}`;
	}

	function buildBanReason(data, origin) {
		if (data.plagiarism && Array.isArray(data.plagiarism.sources) && data.plagiarism.sources.length > 0) {
			const stolen = data.plagiarism.questions ?? 0;
			const total = data.questionCount || 0;
			const pct = total > 0
				? Math.round((stolen / total) * 100)
				: Math.round((data.plagiarism.share ?? 0) * 100);
			const donors = data.plagiarism.sources.slice(0, 5)
				.map(src => `«${src.name || `#${src.id}`}» — ${src.n} вопр. (${donorUrl(src, origin)})`)
				.join(', ');
			return `Плагиат вопросов (${stolen} из ${total || '?'} вопр., ${pct}%): ${donors}.`;
		}

		const group = Array.isArray(data.steamDupes) ? data.steamDupes[0] : null;

		if (group && Array.isArray(group.items) && group.items.length >= 2) {
			const keeper = group.items.find(item => item.keep) || group.items[0];
			const current = group.items.find(item => item.steamId === data.steamId) || group.items.find(item => !item.keep);
			const pct = current?.overlapShare != null ? Math.round(current.overlapShare * 100) : 100;
			return `Дубликат собственного пака «${keeper.name}» (совпадение ${pct}% вопросов). Обновляйте существующий пак вместо загрузки копий.`;
		}

		return '';
	}

	function ensureRoot() {
		let box = document.getElementById('fp-mod-widget');

		if (box) {
			return box;
		}

		box = el('div', {
			background: '#16202d',
			border: '1px solid #2a475e',
			borderRadius: '6px',
			padding: '12px 14px',
			margin: '0 0 14px 0',
			color: '#dce5f0',
			fontFamily: 'system-ui, -apple-system, sans-serif',
			fontSize: '13px',
			lineHeight: '1.45',
		});
		box.id = 'fp-mod-widget';

		const anchor = document.querySelector('.workshopItemDetailsHeader')
			|| document.getElementById('mainContents')
			|| document.body;

		if (anchor.parentNode && anchor !== document.body) {
			anchor.parentNode.insertBefore(box, anchor);
		} else {
			anchor.prepend(box);
		}

		return box;
	}

	function makeBtn(label, opts = {}) {
		const btn = el('button', {
			background: opts.bg || '#243447',
			color: opts.color || '#e6eef8',
			border: `1px solid ${opts.border || '#3b5873'}`,
			borderRadius: '4px',
			padding: '4px 9px',
			fontSize: '12px',
			cursor: 'pointer',
			fontWeight: '600',
		}, label);
		btn.type = 'button';
		return btn;
	}

	function renderData(box, data) {
		const origin = getOrigin();
		box.textContent = '';

		const head = el('div', {
			display: 'flex',
			flexWrap: 'wrap',
			alignItems: 'center',
			justifyContent: 'space-between',
			gap: '8px',
			marginBottom: '8px',
		});

		const titleRow = el('div', { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' });
		titleRow.append(el('strong', { color: '#66c0f4', fontSize: '14px' }, 'FirePacks Модерация'));

		if (data.modMark?.status) {
			const statusColors = {
				banned_steam: { bg: '#5a1f24', color: '#ff9ca3', text: '🚫 Забанил в Steam' },
				approved: { bg: '#1e462a', color: '#8ef0a8', text: '✓ Оправдан' },
				snoozed: { bg: '#373b44', color: '#cfd6e0', text: 'Отложено' },
			};
			const cfg = statusColors[data.modMark.status] || { bg: '#373b44', color: '#fff', text: data.modMark.status };
			const label = data.modMark.stale ? '⚠ Файл обновлён — перепроверить' : cfg.text;
			titleRow.append(el('span', {
				background: data.modMark.stale ? '#5c4114' : cfg.bg,
				color: data.modMark.stale ? '#ffd27a' : cfg.color,
				padding: '2px 7px',
				borderRadius: '4px',
				fontSize: '11px',
				fontWeight: '700',
			}, label));
		}

		const actions = el('div', { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' });

		if (data.found && data.packUrl) {
			const fpLink = el('a', {
				color: '#66c0f4',
				textDecoration: 'none',
				border: '1px solid #3b5873',
				borderRadius: '4px',
				padding: '4px 9px',
				fontSize: '12px',
				fontWeight: '600',
			}, 'Открыть на FirePacks ↗');
			fpLink.href = data.packUrl;
			fpLink.target = '_blank';
			fpLink.rel = 'noopener noreferrer';
			actions.append(fpLink);
		}

		const reason = buildBanReason(data, origin);

		if (reason) {
			const copyBtn = makeBtn('📋 Копировать причину');
			copyBtn.addEventListener('click', async () => {
				if (await copyToClipboard(reason)) {
					copyBtn.textContent = '✓ Скопировано';
					setTimeout(() => { copyBtn.textContent = '📋 Копировать причину'; }, 1800);
				}
			});
			actions.append(copyBtn);
		}

		if (data.found) {
			const banBtn = makeBtn('🚫 Забанил в Steam', { bg: '#5a1f24', border: '#a83c46', color: '#ffb8be' });
			banBtn.addEventListener('click', async () => {
				banBtn.disabled = true;

				try {
					await apiRequest('POST', '/api/admin/steam/mark', {
						steamId: data.steamId,
						packageId: data.packageId,
						status: 'banned_steam',
						reason: reason || 'Забанен в Мастерской Steam',
						hideOnSite: true,
					});
					loadWidget();
				} catch (error) {
					window.alert(`Ошибка: ${error.message}`);
					banBtn.disabled = false;
				}
			});
			actions.append(banBtn);

			const okBtn = makeBtn('✓ Оправдан', { bg: '#1e462a', border: '#3c8c53', color: '#a3f5ba' });
			okBtn.addEventListener('click', async () => {
				okBtn.disabled = true;

				try {
					await apiRequest('POST', '/api/admin/steam/mark', {
						steamId: data.steamId,
						packageId: data.packageId,
						status: 'approved',
						reason: '',
						hideOnSite: false,
					});
					loadWidget();
				} catch (error) {
					window.alert(`Ошибка: ${error.message}`);
					okBtn.disabled = false;
				}
			});
			actions.append(okBtn);
		}

		const cfgBtn = makeBtn('⚙', { bg: 'transparent' });
		cfgBtn.title = 'Задать API-ключ FirePacks';
		cfgBtn.addEventListener('click', () => {
			if (promptConfig()) {
				loadWidget();
			}
		});
		actions.append(cfgBtn);

		head.append(titleRow, actions);
		box.append(head);

		if (!data.found) {
			box.append(el('div', { color: '#9ab0c7' }, 'Элемент пока не проиндексирован в FirePacks.'));
			return;
		}

		// Портрет SteamID аккаунта
		if (data.creatorId) {
			const accRow = el('div', {
				display: 'flex',
				flexWrap: 'wrap',
				gap: '8px',
				alignItems: 'center',
				marginBottom: '8px',
				color: '#b8c8d8',
				fontSize: '12px',
			});
			const st = data.creatorStats;
			const statsStr = st
				? `${st.total} паков · ${st.plagiarized} плагиат (${st.severe} коп./сол.) · ${st.extraDupes} лишн. дублей · ${st.sumSubs} подп.`
				: '';
			accRow.append(el('span', {}, `SteamID: ${data.creatorId}${statsStr ? ` — ${statsStr}` : ''}`));

			const libLink = el('a', { color: '#66c0f4' }, 'Все паки на FirePacks ↗');
			libLink.href = `${origin}/?steamCreator=${encodeURIComponent(data.creatorId)}&showSteamOnly=1`;
			libLink.target = '_blank';
			libLink.rel = 'noopener noreferrer';
			accRow.append(libLink);
			box.append(accRow);
		}

		// Блок плагиата
		if (data.plagiarism && Array.isArray(data.plagiarism.sources) && data.plagiarism.sources.length > 0) {
			const plag = data.plagiarism;
			const severe = plag.kind === 'pack' || plag.kind === 'compiled';
			const pct = data.questionCount > 0
				? Math.round((plag.questions / data.questionCount) * 100)
				: Math.round((plag.share ?? 0) * 100);

			const pBox = el('div', {
				background: severe ? 'rgba(184, 52, 66, 0.16)' : 'rgba(214, 134, 42, 0.14)',
				border: `1px solid ${severe ? '#a83c46' : '#9c6b2d'}`,
				borderRadius: '4px',
				padding: '8px 10px',
				marginBottom: '8px',
			});

			const pHead = el('div', {
				display: 'flex',
				flexWrap: 'wrap',
				alignItems: 'center',
				justifyContent: 'space-between',
				gap: '6px',
				marginBottom: '5px',
			});
			pHead.append(el('span', { fontWeight: '700', color: severe ? '#ff9ca3' : '#ffd27a' },
				`⚠ Плагиат (${plag.kind}): взято ${plag.questions} из ${data.questionCount || '?'} вопр. (${pct}%) · ${plag.sources.length} доноров`));

			if (data.packUrl) {
				const inspectLink = el('a', {
					color: '#66c0f4',
					fontSize: '12px',
					fontWeight: '600',
					textDecoration: 'none',
					border: '1px solid rgba(102, 192, 244, 0.4)',
					borderRadius: '3px',
					padding: '2px 7px',
				}, '🔍 Подробный разбор ↗');
				inspectLink.href = `${data.packUrl}#plagiarism-inspect`;
				inspectLink.target = '_blank';
				inspectLink.rel = 'noopener noreferrer';
				pHead.append(inspectLink);
			}

			pBox.append(pHead);

			for (const src of plag.sources.slice(0, 6)) {
				const line = el('div', { fontSize: '12px', marginBottom: '3px' });
				const link = el('a', { color: '#e6eef8', fontWeight: '600' }, `«${src.name || `#${src.id}`}»`);
				link.href = `${origin}/pack/${src.id}${src.slug ? `-${src.slug}` : ''}`;
				link.target = '_blank';
				link.rel = 'noopener noreferrer';

				const meta = [];

				if (Array.isArray(src.authors) && src.authors.length > 0) {
					meta.push(src.authors.slice(0, 2).join(', '));
				}

				if (src.dateTs) {
					meta.push(formatDate(src.dateTs));
				}

				line.append(
					document.createTextNode('• '),
					link,
					document.createTextNode(`${meta.length ? ` (${meta.join(' · ')})` : ''} — ${src.n} вопр. `),
				);

				if (src.steamId) {
					const st = el('a', { color: '#66c0f4', marginLeft: '4px' }, '[Steam ↗]');
					st.href = `https://steamcommunity.com/sharedfiles/filedetails/?id=${src.steamId}`;
					st.target = '_blank';
					line.append(st);
				}

				if (src.vkTopic) {
					const vk = el('a', { color: '#66c0f4', marginLeft: '4px' }, '[ВК ↗]');
					vk.href = src.vkComment ? `${src.vkTopic}?post=${src.vkComment}` : src.vkTopic;
					vk.target = '_blank';
					line.append(vk);
				}

				pBox.append(line);
			}

			box.append(pBox);
		} else {
			box.append(el('div', { color: '#8ef0a8', fontSize: '12px', marginBottom: '6px' }, '✓ Плагиат не обнаружен.'));
		}

		// Блок дубликатов 1 аккаунта
		if (Array.isArray(data.steamDupes) && data.steamDupes.length > 0) {
			for (const group of data.steamDupes) {
				const dBox = el('div', {
					background: 'rgba(102, 192, 244, 0.1)',
					border: '1px solid #3b6f94',
					borderRadius: '4px',
					padding: '8px 10px',
					marginTop: '6px',
				});
				dBox.append(el('div', { fontWeight: '700', marginBottom: '5px', color: '#8fd2ff' },
					`❐ Дубликаты этого аккаунта (${group.items.length} живых · ${group.kind})`));

				for (const item of group.items) {
					const isHere = item.steamId === data.steamId;
					const line = el('div', { fontSize: '12px', marginBottom: '3px', fontWeight: isHere ? '700' : '400' });
					const tag = item.keep
						? '★ ОСТАВИТЬ'
						: `✕ ДУБЛЬ${item.overlapShare != null ? ` ${Math.round(item.overlapShare * 100)}%` : ''}`;
					const stLink = el('a', { color: '#66c0f4' }, `«${item.name}»`);
					stLink.href = `https://steamcommunity.com/sharedfiles/filedetails/?id=${item.steamId}`;
					stLink.target = '_blank';

					line.append(
						el('span', { color: item.keep ? '#8ef0a8' : '#ff9ca3', marginRight: '6px' }, tag),
						stLink,
						document.createTextNode(` · ${item.questionCount || '?'} вопр. · ${item.subs ?? 0} подп.${isHere ? ' (эта страница)' : ''}`),
					);
					dBox.append(line);
				}

				box.append(dBox);
			}
		}
	}

	async function loadWidget() {
		const box = ensureRoot();

		if (!getApiKey()) {
			box.textContent = '';
			const row = el('div', { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' });
			row.append(el('span', {}, 'FirePacks Модерация: задайте API-ключ владельца сайта для показа вердиктов.'));
			const btn = makeBtn('Задать API-ключ');
			btn.addEventListener('click', () => {
				if (promptConfig()) {
					loadWidget();
				}
			});
			row.append(btn);
			box.append(row);
			return;
		}

		box.textContent = 'FirePacks: загружаю данные по элементу…';

		try {
			const data = await apiRequest('GET', `/api/admin/steam-lookup?id=${encodeURIComponent(steamId)}`);
			renderData(box, data);
		} catch (error) {
			box.textContent = '';
			const row = el('div', { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' });
			row.append(el('span', { color: '#ff9ca3' }, `FirePacks: ${error.message}`));
			const btn = makeBtn('⚙ API-ключ');
			btn.addEventListener('click', () => {
				if (promptConfig()) {
					loadWidget();
				}
			});
			row.append(btn);
			box.append(row);
		}
	}

	loadWidget();
})();
