// Общая сводка для сканеров внешних HLS-площадок (VK Видео Live, VK Видео, Rutube):
// markdown в $GITHUB_STEP_SUMMARY (или в консоль) и подробности JSON для --out.

import fs from 'node:fs';

const hm = t => `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}`;
const day = ms => (ms ? new Date(ms).toISOString().slice(0, 10) : '—');
const cell = s => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

/**
 * Собрать markdown-итог прогона внешней площадки.
 *
 * @param {{
 *   heading: string,
 *   videoUrl: (v: object, t?: number) => string,
 *   alive?: object|null,
 *   bridge?: object|null,
 *   discovery?: { summaryLine?: string, stats?: { errors?: string[] } } | null,
 *   results: Array<{ video: object, res: object, source: string }>,
 *   index?: object|null,
 *   took?: number,
 *   stoppedReason?: string|null,
 * }} opts
 */
export function markdown({ heading, videoUrl, alive, bridge, discovery, results, index, took, stoppedReason }) {
	const out = [`## ${heading}`, ''];

	if (alive) {
		out.push(alive.error
			? `- ❌ живость не проверилась: ${cell(alive.error)}`
			: `Живость: проверено ${alive.checked} записей, удалено ${alive.dead}.`, '');
	}
	if (bridge) {
		const note = bridge.integrityBlocked ? ' *(socialMedias закрыты Twitch Integrity с этого IP — использованы панели/описания)*' : '';
		const cached = bridge.skippedCached ? `, в кэше ${bridge.skippedCached}` : '';
		out.push(bridge.error
			? `- ⚠️ мост Twitch: ${cell(bridge.error)}`
			: `Мост Twitch: проверено ${bridge.checked} каналов, добавлено ${bridge.added} новых каналов${cached}.${note}`, '');
	}
	if (index) {
		out.push(`Словарь: ${index.packs.size} паков, ${index.themes.length} тем (${index.ms} мс).`, '');
	}
	if (discovery) {
		if (discovery.summaryLine) out.push(discovery.summaryLine, '');
		for (const e of discovery.stats?.errors || []) out.push(`- ❌ ${cell(e)}`);
		if (discovery.stats?.errors?.length) out.push('');
	}
	if (stoppedReason) {
		out.push(`> ⚠️ Запуск остановлен мягко: ${cell(stoppedReason)}`, '');
	}
	if (results.length) {
		const found = results.filter(r => r.res.packs?.length);
		const frames = results.reduce((a, r) => a + (r.res.frames || 0), 0);
		const parts = [`Просмотрено ${results.length} записей`, `${frames} кадров OCR`, `с паками ${found.length}`];
		if (took) parts.push(`${Math.max(1, Math.round(took / 60000))} мин`);
		out.push(`${parts.join(', ')}.`, '');
		out.push('| Запись | Канал | Дата | Длина | Просмотр | Итог |', '|---|---|---|---|---|---|');
		for (const { video: v, res: r, source } of results) {
			const link = `[${v.id}](${videoUrl(v)})`;
			let verdict;
			if (r.status !== 'done') {
				verdict = `${r.status}${r.error ? `: ${r.error}` : ''}`;
			} else {
				verdict = (r.packs || []).map(p => {
					const range = `[${hm(p.from)}–${hm(p.to)}](${videoUrl(v, p.from)})`;
					return `✅ ${range} «${p.pack.name}» #${p.pack.id}, ${p.themes} тем${p.hostBot === 1 ? ' [бот]' : ''}${p.name ? `, название на ${hm(p.name.at)}` : ''}`;
				}).join('<br>');
				const near = (r.near || []).filter(n => n.themes >= 1).slice(0, 2)
					.map(n => `«${n.pack.name}» #${n.pack.id} ×${n.themes}: ${n.names.slice(0, 3).join('; ')}`);
				if (near.length) verdict += `${verdict ? '<br>' : ''}<sub>не дотянули: ${near.join(' · ')}</sub>`;
				if (!verdict) verdict = r.signs > 0 ? 'SIGame, пака нет в базе' : '—';
				if (r.errors) verdict += `<br><sub>ошибок кадров ${r.errors}: ${r.lastError}</sub>`;
			}
			const sub = [r.mode || '', source || ''].filter(Boolean).join(' · ');
			const titleCell = `${link} ${cell((v.title || '').slice(0, 55))}${sub ? `<br><sub>${cell(sub)}</sub>` : ''}`;
			const usageCell = `${r.frames ?? 0} кадр. (SIGame: ${r.signs ?? 0})`;
			out.push(`| ${titleCell} | ${cell(v.channelTitle || v.channelId)} | ${day(v.publishedAt)} | ${hm(v.length || 0)} | ${usageCell} | ${cell(verdict)} |`);
		}
		out.push('');
	}
	return out.join('\n');
}

export function markdownToConsole(md) {
	return String(md)
		.replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1')
		.replace(/<br\s*\/?>\s*<sub>([\s\S]*?)<\/sub>/gi, ' ($1)')
		.replace(/<sub>([\s\S]*?)<\/sub>/gi, '$1')
		.replace(/<br\s*\/?>/gi, '; ')
		.replace(/<\/?[a-z][^>]*>/gi, '')
		.replace(/\\\|/g, '|')
		.replace(/\*\(([^)]+)\)\*/g, '($1)')
		.split('\n')
		.filter(line => !/^\|\s*[-:]+\s*(\|\s*[-:]+\s*)+\|?\s*$/.test(line))
		.map(line => {
			if (line.startsWith('| ') && line.endsWith(' |')) {
				return line.slice(2, -2).split(' | ').map(s => s.trim()).join(' | ');
			}
			return line.replace(/^##\s+/, '=== ').replace(/^>\s*/, '');
		})
		.join('\n');
}

export function writeSummary(md) {
	if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
	console.log('\n' + markdownToConsole(md));
}

export function details({ video, res, source }) {
	return {
		vodId: video.vodId,
		id: video.id,
		channelId: video.channelId,
		channelTitle: video.channelTitle,
		title: video.title,
		publishedAt: video.publishedAt,
		length: video.length,
		views: video.views,
		embedUrl: video.embedUrl || null,
		source,
		mode: res.mode || null,
		status: res.status,
		error: res.error || null,
		frames: res.frames || 0,
		signs: res.signs ?? null,
		planKey: res.planKey || null,
		packs: (res.packs || []).map(p => ({
			id: p.pack.id,
			name: p.pack.name,
			themes: p.themes,
			allThemes: p.allThemes,
			from: p.from,
			to: p.to,
			names: p.names,
			marks: p.marks || '',
			hostBot: p.hostBot ?? null,
		})),
		near: (res.near || []).map(n => ({ id: n.pack.id, name: n.pack.name, themes: n.themes, names: n.names })),
	};
}
