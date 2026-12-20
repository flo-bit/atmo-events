import { afterEach, expect, it, vi } from 'vitest';
import { localWeekend, weekendBounds } from './weekend';

afterEach(() => vi.unstubAllEnvs());
it.each([
	[
		'America/Los_Angeles',
		'2026-03-06T22:00:00Z',
		'2026-03-07T08:00:00.000Z',
		'2026-03-09T06:59:59.999Z'
	],
	[
		'America/Los_Angeles',
		'2026-10-30T22:00:00Z',
		'2026-10-31T07:00:00.000Z',
		'2026-11-02T07:59:59.999Z'
	],
	[
		'Asia/Kathmandu',
		'2026-07-02T12:00:00Z',
		'2026-07-03T18:15:00.000Z',
		'2026-07-05T18:14:59.999Z'
	],
	[
		'Pacific/Kiritimati',
		'2026-07-02T12:00:00Z',
		'2026-07-03T10:00:00.000Z',
		'2026-07-05T09:59:59.999Z'
	],
	[
		'America/Los_Angeles',
		'2026-07-06T03:00:00Z',
		'2026-07-06T03:00:00.000Z',
		'2026-07-06T06:59:59.999Z'
	]
])('uses local calendar midnights in %s at %s', (zone, instant, startsAtMin, startsAtMax) => {
	vi.stubEnv('TZ', zone);
	const now = new Date(instant);
	expect(weekendBounds(localWeekend(now), +now)).toEqual({ startsAtMin, startsAtMax });
});

it('rejects arbitrary cache keys, weekday dates and out-of-range windows', () => {
	const now = Date.parse('2026-07-01T10:00Z');
	const saturday = Date.parse('2026-07-04T00:00Z');
	const day = 86400000;
	for (const start of [now, saturday + 1, saturday + day * 7, saturday - day * 7, saturday + day]) {
		expect(weekendBounds(`${start}:${start + day * 2}`, now)).toBeNull();
	}
	expect(weekendBounds(`${saturday}:${saturday + day * 5}`, now)).toBeNull();
	expect(weekendBounds('unexpected', now)).toBeNull();
});
