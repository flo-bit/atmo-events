import type { FlatEventRecord } from '@atmo-dev/kit/events-data';

export function coverDate({ startsAt, timezone }: Pick<FlatEventRecord, 'startsAt' | 'timezone'>) {
	const date = new Date(startsAt);
	if (!Number.isFinite(date.getTime())) return '';
	const options = { weekday: 'short', month: 'short', day: 'numeric' } as const;
	if (timezone) {
		try {
			return date.toLocaleDateString('en-US', { ...options, timeZone: timezone });
		} catch {
			// An unrecognized zone can still have a valid offset in startsAt.
		}
	}
	// Keep the calendar day at the recorded offset, independent of the viewer and SSR.
	return new Date(startsAt.slice(0, 10)).toLocaleDateString('en-US', {
		...options,
		timeZone: 'UTC'
	});
}
