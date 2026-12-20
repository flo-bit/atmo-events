import { describe, expect, it, vi } from 'vitest';
import { calendarSpaceUri } from '../calendar';

// Opening a calendar cold asks its group's host and writes several rows. Cloudflare's Free plan
// allows 50 database round trips a request, so one request opens only so many.
const mocks = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('./projection', async (importActual) => ({
	...(await importActual<typeof import('./projection')>()),
	groupIndex: () => ({}),
	readIndexedCalendar: mocks.read,
	unchangedSince: async () => true
}));
vi.mock('./group', () => ({
	lookUpGroup: async (did: string) => ({
		group: { did, handle: null, pds: 'https://groups.example' },
		failed: false
	})
}));
vi.mock('./groups', () => ({ groups: () => ({ allowedOrigin: (origin: string) => origin }) }));
vi.mock('./known-group', () => ({ groupHostName: async () => 'A group' }));

const { myGroupEvents, COLD_OPENS_PER_REQUEST } = await import('./your-group-events');
const { OpenDeferred } = await import('./projection');

const caller = { did: 'did:plc:me', scope: '', handle: vi.fn() };
const spaces = (n: number) =>
	Array.from({ length: n }, (_, i) =>
		calendarSpaceUri(`did:plc:g${String(i).padStart(2, '0')}${'a'.repeat(20)}`)
	);
/** Each calendar is cold: it spends one of the request's opens, as the real read does. */
const cold = async (...args: unknown[]) => {
	const opens = args[5] as { left: number } | undefined;
	if (opens && opens.left-- <= 0) throw new OpenDeferred();
	return null;
};

describe("a request's share of cold calendar opens", () => {
	it('is enough for a few groups, which are then read in full', async () => {
		mocks.read.mockReset().mockImplementation(cold);
		const result = await myGroupEvents(caller, spaces(COLD_OPENS_PER_REQUEST), Infinity);
		expect(mocks.read).toHaveBeenCalledTimes(COLD_OPENS_PER_REQUEST);
		expect(result.cutOff).toBe(false);
	});

	it('is shared by every group of one request, and the rest say the list is incomplete', async () => {
		mocks.read.mockReset().mockImplementation(cold);
		const result = await myGroupEvents(caller, spaces(25), Infinity);
		expect(mocks.read).toHaveBeenCalledTimes(25);
		const budgets = new Set(mocks.read.mock.calls.map((call) => call[5]));
		expect(budgets.size).toBe(1);
		expect(result.cutOff).toBe(true);
	});

	it('is not spent by a warm calendar', async () => {
		mocks.read.mockReset().mockImplementation(async () => null);
		const result = await myGroupEvents(caller, spaces(25), Infinity);
		expect(result.cutOff).toBe(false);
	});

	it('starts again with the next request', async () => {
		mocks.read.mockReset().mockImplementation(cold);
		await myGroupEvents(caller, spaces(25), Infinity);
		mocks.read.mockClear();
		const again = await myGroupEvents(caller, spaces(COLD_OPENS_PER_REQUEST), Infinity);
		expect(again.cutOff).toBe(false);
	});
});
