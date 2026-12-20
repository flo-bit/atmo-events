const HOUR = 3600000;
const DAY = 24 * HOUR;

/** Use the same calendar as the cards. Construct both local midnights separately:
 * the weekend when clocks change is not necessarily 48 hours long. Only send
 * the public date range, not a zone name, location or persistent preference. */
export function localWeekend(now = new Date()): string {
	const saturday = new Date(
		now.getFullYear(),
		now.getMonth(),
		now.getDate() + (now.getDay() === 0 ? -1 : 6 - now.getDay())
	);
	const monday = new Date(saturday.getFullYear(), saturday.getMonth(), saturday.getDate() + 2);
	return `${+saturday}:${+monday}`;
}

/** Validate both first requests and untrusted cursor scopes before using them as
 * cache keys or query bounds. Only quarter-hour boundaries near this Saturday
 * (UTC+14 to UTC-12) and a bounded clock change are possible. A continuation
 * after local Monday expires instead of joining next week's results. */
export function weekendBounds(window: string | undefined, now = Date.now()) {
	if (!window || !/^\d{13}:\d{13}$/.test(window)) return null;
	const [start, end] = window.split(':').map(Number);
	if (
		start % (HOUR / 4) ||
		end % (HOUR / 4) ||
		Math.abs(end - start - 2 * DAY) > 2 * HOUR ||
		end <= now ||
		end > now + 7 * DAY + 2 * HOUR
	)
		return null;
	// The first Saturday of the Unix epoch was January 3.
	const saturday = Date.UTC(1970, 0, 3);
	const phase = (start - saturday + 14 * HOUR) % (7 * DAY);
	const mondayPhase = phase + end - start - 2 * DAY;
	if (phase > 26 * HOUR || mondayPhase < 0 || mondayPhase > 26 * HOUR) return null;
	return {
		startsAtMin: new Date(Math.max(start, now)).toISOString(),
		startsAtMax: new Date(end - 1).toISOString()
	};
}
