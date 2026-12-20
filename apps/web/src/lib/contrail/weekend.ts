/** Shared global discovery window, Saturday through Sunday UTC. On the weekend
 * only show the remaining starts. No viewer-specific dates in the edge cache. */
export function weekendBounds(now = new Date()) {
	const saturday = new Date(now);
	saturday.setUTCHours(0, 0, 0, 0);
	const day = now.getUTCDay();
	saturday.setUTCDate(now.getUTCDate() + (day === 0 ? -1 : 6 - day));
	return {
		startsAtMin: new Date(Math.max(+now, +saturday)).toISOString(),
		startsAtMax: new Date(+saturday + 2 * 86400000 - 1).toISOString()
	};
}
