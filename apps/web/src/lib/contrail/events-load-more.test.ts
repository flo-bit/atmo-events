import { afterEach, describe, expect, it, vi } from 'vitest';
import * as v from 'valibot';
vi.mock('./index', () => ({ getServerClient: () => ({}) }));
vi.mock('#lib/contrail.js', () => ({
	listDiscoverableEventsFromContrail: vi.fn(async () => ({ records: [], cursor: 'next' })),
	listAuthoredEventsFromContrail: vi.fn(async () => ({ records: [], cursor: 'next' })),
	flattenEventRecords: (records: unknown[]) => records
}));
import {
	listDiscoverableEventsFromContrail,
	listAuthoredEventsFromContrail
} from '#lib/contrail.js';
import { decodeCursor, nextCursor } from './cursor';
import { listEventsInput, runLoadMoreEvents } from './events-load-more';
const discover = vi.mocked(listDiscoverableEventsFromContrail);
const authored = vi.mocked(listAuthoredEventsFromContrail);
const env = { DB: {} } as Cloudflare.Env;
afterEach(() => vi.clearAllMocks());

describe('load-more uses server-owned database queries', () => {
	it('resumes discovery with server-applied filters', async () => {
		const result = await runLoadMoreEvents(env, {
			cursor: nextCursor('events', 'key', { popular: true })!
		});
		expect(discover.mock.calls[0][1]).toMatchObject({
			startsAtMin: expect.any(String),
			rsvpsGoingCountMin: 3,
			sort: 'startsAt',
			order: 'asc',
			cursor: 'key'
		});
		expect(discover.mock.calls[0][1]).not.toHaveProperty('rsvpsCountMin');
		expect(decodeCursor(result.cursor)).toEqual({
			v: 1,
			q: 'events',
			args: { popular: true },
			raw: 'next'
		});
	});
	it('resumes All without a minimum', async () => {
		await runLoadMoreEvents(env, { cursor: nextCursor('events', 'all', { popular: false })! });
		expect(discover.mock.calls[0][1]).not.toHaveProperty('rsvpsGoingCountMin');
		expect(discover.mock.calls[0][1]).not.toHaveProperty('rsvpsCountMin');
	});
	it.each([
		['2026-07-01T10:00:00.000Z', '2026-07-04T00:00:00.000Z'],
		['2026-07-05T13:00:00.000Z', '2026-07-05T13:00:00.000Z']
	])('resumes this weekend with server-owned bounds at %s', async (now, start) => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(new Date(now));
			const weekend = `${Date.parse('2026-07-04T00:00Z')}:${Date.parse('2026-07-06T00:00Z')}`;
			const result = await runLoadMoreEvents(env, {
				cursor: nextCursor('weekend', 'key', { weekend })!
			});
			expect(discover.mock.calls[0][1]).toMatchObject({
				startsAtMin: start,
				startsAtMax: '2026-07-05T23:59:59.999Z',
				cursor: 'key',
				sort: 'startsAt',
				order: 'asc'
			});
			expect(decodeCursor(result.cursor)).toMatchObject({ q: 'weekend', args: { weekend } });
			vi.setSystemTime(new Date('2026-07-06T00:00Z'));
			expect(await runLoadMoreEvents(env, { cursor: result.cursor! })).toEqual({
				events: [],
				handles: {},
				cursor: null
			});
			expect(discover).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});
	it('keeps both live bounds and an explicit soonest-ending sort', async () => {
		await runLoadMoreEvents(env, { cursor: nextCursor('happening-now', 'key')!, q: 'jazz' });
		expect(discover.mock.calls[0][1]).toMatchObject({
			startsAtMax: expect.any(String),
			endsAtMin: expect.any(String),
			search: '"jazz"',
			sort: 'endsAt',
			order: 'asc'
		});
	});
	it.each(['hosting', 'past-events'] as const)('scopes %s to the envelope actor', async (q) => {
		await runLoadMoreEvents(env, { cursor: nextCursor(q, 'key', { actor: 'example.test' })! });
		expect(authored.mock.calls[0][1]).toMatchObject({ actor: 'example.test', cursor: 'key' });
	});
	it('continues free-text search without changing the term or backend', async () => {
		const result = await runLoadMoreEvents(env, {
			cursor: nextCursor('search-d1', 'key')!,
			q: 'jazz'
		});
		expect(discover.mock.calls[0][1]).toMatchObject({ search: '"jazz"', cursor: 'key', limit: 20 });
		expect(decodeCursor(result.cursor)?.q).toBe('search-d1');
	});
	it.each([
		undefined,
		'',
		'meili:20',
		btoa(JSON.stringify({ v: 1, q: 'search-meili', raw: '20' }))
	])('ends removed or invalid continuations without a read: %s', async (cursor) => {
		expect((await runLoadMoreEvents(env, { cursor })).cursor).toBeNull();
		expect(discover).not.toHaveBeenCalled();
		expect(authored).not.toHaveBeenCalled();
	});
	it('ends search when the term is lost', async () => {
		expect(
			(await runLoadMoreEvents(env, { cursor: nextCursor('search-d1', 'key')! })).events
		).toEqual([]);
		expect(discover).not.toHaveBeenCalled();
	});
	it('does not trust a client-supplied pipeline/filter bag', () => {
		expect(
			v.parse(listEventsInput, {
				cursor: 'k',
				q: 'jazz',
				pipeline: 'plain',
				actor: 'evil',
				conditions: ['1=1']
			})
		).toEqual({ cursor: 'k', q: 'jazz' });
	});
});
