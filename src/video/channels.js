// Справедливый отбор каналов для ежедневного обхода (YouTube, VK Видео, VK Live, Rutube):
// не даёт высокоприоритетной «голове» (паковые каналы / Twitch-мост) навсегда
// вытеснять хвост (rank 1/0 и менее отдачные каналы).
//
// Бюджет слотов делится так:
//   1. Новые каналы (last_checked_at = 0) — первыми, но не более 50% бюджета;
//   2. ~50% остатка — приоритетные каналы (отдача / ранг / Twitch-мост, старейшие внутри);
//   3. ~50% остатка — строго старейшие по last_checked_at среди всех остальных каналов.

/**
 * Выбрать до `limit` каналов без голодания хвоста.
 *
 * @template T
 * @param {T[]} list
 * @param {number} limit
 * @param {{
 *   getId?: (c: T) => string,
 *   getLastCheckedAt?: (c: T) => number,
 *   comparePriority: (a: T, b: T) => number,
 *   oldestShare?: number,
 * }} opts
 * @returns {T[]}
 */
export function pickChannelsFair(list, limit, {
	getId = c => c.channelId,
	getLastCheckedAt = c => Number(c.lastCheckedAt || 0),
	comparePriority,
	oldestShare = 0.5,
} = {}) {
	if (!Number.isFinite(limit) || list.length <= limit) return [...list];
	if (limit <= 0) return [];

	const picked = [];
	const pickedIds = new Set();
	const take = item => {
		const id = String(getId(item));
		if (pickedIds.has(id)) return false;
		pickedIds.add(id);
		picked.push(item);
		return true;
	};

	const never = list.filter(c => getLastCheckedAt(c) === 0);
	const neverCap = Math.max(1, Math.floor(limit * 0.5));
	for (const c of never) {
		if (picked.length >= neverCap || picked.length >= limit) break;
		take(c);
	}

	const rest = list.filter(c => !pickedIds.has(String(getId(c))));
	const remainingSlots = limit - picked.length;
	if (remainingSlots <= 0 || !rest.length) return picked;

	const oldestSlots = Math.round(remainingSlots * oldestShare);
	const prioritySlots = remainingSlots - oldestSlots;
	const byPriority = [...rest].sort(comparePriority);

	let pTaken = 0;
	for (const c of byPriority) {
		if (pTaken >= prioritySlots) break;
		if (take(c)) pTaken++;
	}

	const byOldest = rest
		.filter(c => !pickedIds.has(String(getId(c))))
		.sort((a, b) => getLastCheckedAt(a) - getLastCheckedAt(b) || comparePriority(a, b));
	for (const c of byOldest) {
		if (picked.length >= limit) break;
		take(c);
	}

	for (const c of byPriority) {
		if (picked.length >= limit) break;
		take(c);
	}
	return picked;
}
