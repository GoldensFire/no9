// Уведомления живого радара в Telegram Bot API (через исходящий relay или напрямую),
// контроль свободного места на диске и опциональная автовыгрузка записей через rclone.
//
// Только для Node (тянет node:fs и node:child_process).

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const RCLONE = process.env.RCLONE || 'rclone';

export function escapeTelegramHtml(text) {
	return String(text ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

/**
 * Прочитать настройки Telegram из переменных окружения.
 */
export function readTelegramConfig(overrides = {}) {
	const token = String(overrides.token ?? process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
	const chatId = String(overrides.chatId ?? process.env.TELEGRAM_CHAT_ID ?? '').trim();
	const relayUrl = String(
		overrides.relayUrl
		?? process.env.TELEGRAM_PROXY_URL
		?? process.env.OUTBOUND_PROXY_URL
		?? process.env.OUTBOUND_RELAY_URL
		?? '',
	).trim().replace(/\/+$/, '');
	const relaySecret = String(
		overrides.relaySecret
		?? process.env.TELEGRAM_PROXY_SECRET
		?? process.env.OUTBOUND_PROXY_SECRET
		?? process.env.OUTBOUND_RELAY_SECRET
		?? '',
	).trim();
	const direct = overrides.direct ?? process.env.TELEGRAM_DIRECT === '1';
	return {
		configured: Boolean(token && chatId),
		token,
		chatId,
		relayUrl,
		relaySecret,
		direct,
	};
}

/**
 * Отправить сообщение в Telegram (HTML-разметка, без превью ссылок).
 * По умолчанию на VPS идёт через OUTBOUND_PROXY_URL / OUTBOUND_RELAY_URL
 * (api.telegram.org заблокирован на РФ VPS), с повтором на случай холодного старта Render.
 */
export async function sendTelegramMessage(html, opts = {}) {
	const cfg = readTelegramConfig(opts);
	if (!cfg.configured) {
		return { ok: false, skipped: true, reason: 'not_configured' };
	}

	const apiUrl = `https://api.telegram.org/bot${cfg.token}/sendMessage`;
	const body = JSON.stringify({
		chat_id: cfg.chatId,
		text: String(html || '').slice(0, 4000),
		parse_mode: 'HTML',
		disable_web_page_preview: opts.preview !== true,
	});

	const useRelay = Boolean(cfg.relayUrl && cfg.relaySecret && !cfg.direct);
	const requestUrl = useRelay
		? `${cfg.relayUrl}/?url=${encodeURIComponent(apiUrl)}`
		: apiUrl;
	const headers = { 'Content-Type': 'application/json' };
	if (useRelay) {
		headers['X-Relay-Secret'] = cfg.relaySecret;
	}

	const maxAttempts = useRelay ? 3 : 2;
	let lastError = 'unknown';

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			const res = await fetch(requestUrl, {
				method: 'POST',
				headers,
				body,
				signal: AbortSignal.timeout(useRelay ? 40_000 : 12_000),
			});
			const text = await res.text().catch(() => '');
			if (res.ok) {
				let data = null;
				try { data = JSON.parse(text); } catch {}
				if (data?.ok === false) {
					return { ok: false, status: res.status, error: data.description || text.slice(0, 200) };
				}
				return { ok: true, via: useRelay ? 'relay' : 'direct', messageId: data?.result?.message_id ?? null };
			}
			// 403 Host not allowed от релея или 401/400 от Telegram — повторять бессмысленно
			if (res.status >= 400 && res.status < 500 && res.status !== 429) {
				return { ok: false, status: res.status, error: text.slice(0, 240) || `HTTP ${res.status}` };
			}
			lastError = `HTTP ${res.status}: ${text.slice(0, 160)}`;
		} catch (err) {
			lastError = err?.message || String(err);
		}
		if (attempt < maxAttempts) {
			await new Promise(r => setTimeout(r, 3000 * attempt));
		}
	}

	return { ok: false, error: lastError };
}

/**
 * Свободное место на файловой системе каталога в гигабайтах.
 */
export function getFreeDiskGB(targetDir) {
	try {
		const dir = fs.existsSync(targetDir) ? targetDir : path.dirname(targetDir);
		const st = fs.statfsSync(dir);
		return Number(((st.bavail * st.bsize) / 1024 ** 3).toFixed(2));
	} catch {
		return null;
	}
}

/**
 * Проверить, доступен ли rclone в системе.
 */
export async function isRcloneAvailable(bin = RCLONE) {
	try {
		await execFileAsync(bin, ['version'], { timeout: 5000, windowsHide: true });
		return true;
	} catch {
		return false;
	}
}

/**
 * Автовыгрузка готовой записи (.mp4/.ts + .json) через rclone на внешний диск.
 * После успешной заливки видеофайл удаляется с VPS (если keepLocal !== true),
 * а метаданные .json могут обновляться пометкой rcloneUploaded.
 */
export async function uploadRecordingWithRclone({
	videoPath,
	metaPath,
	remote,
	keepLocal = false,
	configPath = process.env.LIVE_RCLONE_CONFIG || process.env.RCLONE_CONFIG || '',
	log = s => console.log(s),
}) {
	const cleanRemote = String(remote || '').trim().replace(/\/+$/, '');
	if (!cleanRemote) {
		return { uploaded: false, skipped: true, reason: 'no_remote' };
	}
	if (!videoPath || !fs.existsSync(videoPath)) {
		return { uploaded: false, error: 'Файл видео не найден' };
	}

	const baseArgs = ['--stats-one-line', '--contimeout', '30s', '--retries', '3'];
	if (configPath && fs.existsSync(configPath)) {
		baseArgs.push('--config', configPath);
	}

	try {
		log(`☁ Выгрузка через rclone → ${cleanRemote}: ${path.basename(videoPath)}…`);
		await execFileAsync(RCLONE, ['copy', ...baseArgs, videoPath, cleanRemote], {
			timeout: 45 * 60_000,
			windowsHide: true,
		});

		if (metaPath && fs.existsSync(metaPath)) {
			try {
				await execFileAsync(RCLONE, ['copy', ...baseArgs, metaPath, cleanRemote], {
					timeout: 60_000,
					windowsHide: true,
				});
			} catch (err) {
				log(`⚠ Не удалось выгрузить метаданные .json в rclone: ${err.message}`);
			}
		}

		let localDeleted = false;
		if (!keepLocal) {
			try {
				fs.unlinkSync(videoPath);
				localDeleted = true;
			} catch (err) {
				log(`⚠ Не удалось удалить локальный файл после rclone: ${err.message}`);
			}
		}

		log(`✅ Выгружено в ${cleanRemote}${localDeleted ? ' (локальный видеофайл удалён)' : ''}`);
		return { uploaded: true, remote: cleanRemote, localDeleted };
	} catch (err) {
		const msg = String(err?.stderr || err?.message || err).trim().split(/\r?\n/).at(-1) || 'ошибка rclone';
		log(`❌ Ошибка выгрузки rclone (${path.basename(videoPath)}): ${msg}`);
		return { uploaded: false, error: msg };
	}
}

const STOP_REASON_RU = {
	stream_ended: 'эфир завершился',
	other_pack: 'перешли на другой пак',
	switched_to_own_pack: 'перешли на другой ваш пак',
	no_sigame: 'вышли из SIGame',
	max_hours: 'достигнут лимит длительности',
	stalled: 'поток остановился',
	low_disk: 'мало места на диске VPS',
	host_bot: 'большую часть пака вёл бот Леонардо да Винчи',
	unconfirmed_title: 'ложный старт (за 10 мин не нашлось тем пака)',
	shutdown: 'остановка сервиса',
	manual_stop: 'остановлено вручную',
};

export function describeStopReason(reason) {
	return STOP_REASON_RU[reason] || String(reason || 'неизвестно');
}

export function formatRadarDetectHtml({
	channel,
	channelName,
	viewers,
	streamTitle,
	packKey,
	packName,
	statusLine,
	reasonLine = '',
}) {
	const esc = escapeTelegramHtml;
	const url = `https://www.twitch.tv/${encodeURIComponent(channel)}`;
	const lines = [
		'🎯 <b>Прямо сейчас играют ваш пак!</b>',
		`Пак: <b>${esc(packName)}</b> (#${esc(packKey)})`,
		`Канал: <a href="${url}">${esc(channelName || channel)}</a> (${Number(viewers) || 0} зр.)`,
	];
	if (streamTitle) {
		lines.push(`Стрим: <i>${esc(String(streamTitle).slice(0, 120))}</i>`);
	}
	if (reasonLine) {
		lines.push(reasonLine);
	}
	lines.push(statusLine);
	return lines.join('\n');
}

export function formatRadarFinishedHtml(summary, { durationLabel, sizeLabel, rcloneResult } = {}) {
	const esc = escapeTelegramHtml;
	const url = `https://www.twitch.tv/${encodeURIComponent(summary.channel)}`;
	const chanLink = `<a href="${url}">${esc(summary.channelName || summary.channel)}</a>`;

	if (summary.discarded) {
		if (summary.stopReason === 'host_bot') {
			return [
				'🤖 <b>Запись отменена (бот-ведущий)</b>',
				`Пак: <b>${esc(summary.packName)}</b> (#${esc(summary.packKey)}) · ${chanLink}`,
				`Длительность: ${esc(durationLabel || '')} — большую часть пака вёл бот Леонардо да Винчи, файл удалён.`,
			].join('\n');
		}
		return [
			'🗑 <b>Запись отменена</b>',
			`Пак: <b>${esc(summary.packName)}</b> (#${esc(summary.packKey)}) · ${chanLink}`,
			`Причина: ${esc(describeStopReason(summary.stopReason))}`,
		].join('\n');
	}

	const hostLabel = summary.hostBot === 1
		? 'бот Леонардо да Винчи'
		: summary.hostBot === 0
			? 'человек'
			: 'не определён';
	const lines = [
		'✅ <b>Транзитная запись завершена</b>',
		`Пак: <b>${esc(summary.packName)}</b> (#${esc(summary.packKey)}) · ${chanLink}`,
		`Длительность: ${esc(durationLabel || '')} · Размер: ${esc(sizeLabel || '')} · Ведущий: ${esc(hostLabel)}`,
		`Стоп: ${esc(describeStopReason(summary.stopReason))}`,
	];
	if (rcloneResult?.uploaded) {
		lines.push(`☁️ Выгружено в <code>${esc(rcloneResult.remote)}</code>${rcloneResult.localDeleted ? ' (локальная копия удалена)' : ''}`);
	} else if (rcloneResult && !rcloneResult.skipped && rcloneResult.error) {
		lines.push(`⚠️ Ошибка rclone (${esc(rcloneResult.error)}) — файл сохранён в буфере VPS: <code>${esc(summary.file)}</code>`);
	} else {
		lines.push(`💾 Файл в буфере VPS: <code>${esc(summary.file)}</code>`);
	}
	return lines.join('\n');
}

export function writeRadarStateAtomic(stateFile, snapshot) {
	if (!stateFile) return;
	try {
		fs.mkdirSync(path.dirname(stateFile), { recursive: true });
		const tmp = `${stateFile}.tmp.${process.pid}`;
		fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), { mode: 0o644 });
		fs.renameSync(tmp, stateFile);
	} catch {
		// Не роняем радар из-за временной ошибки записи состояния
	}
}
