import { afterEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
	getServingSourcePosition: vi.fn(async () => ({ updatedAt: Date.now() - 1500 })),
	ingest: vi.fn(async () => {}),
	retryBackfill: vi.fn(async () => {}),
	processBotMentions: vi.fn(async () => {}),
	syncEventStarterPacks: vi.fn(async () => {}),
	refreshTopicCounts: vi.fn(async () => {}),
	refreshCitySnapshot: vi.fn(async () => {}),
	refreshEventDuplicates: vi.fn(async () => {}),
	ensureEventIndexes: vi.fn(async () => {}),
	pruneOAuthSessions: vi.fn(async () => null),
	storeNextEvents: vi.fn(async () => {}),
	catchUpDeclarations: vi.fn(async () => {})
}));
vi.mock('@atmo-dev/contrail', () => ({ getServingSourcePosition: mocks.getServingSourcePosition }));
vi.mock('#lib/atproto/server/prune.js', () => ({ pruneOAuthSessions: mocks.pruneOAuthSessions }));
vi.mock('#lib/contrail/index.js', () => ({ ensureInit: vi.fn(async () => mocks) }));
vi.mock('#lib/bot/process-mentions.js', () => ({ processBotMentions: mocks.processBotMentions }));
vi.mock('#lib/starter-packs/runtime.js', () => ({
	syncEventStarterPacks: mocks.syncEventStarterPacks
}));
vi.mock('#lib/server/topic-counts.js', () => ({ refreshTopicCounts: mocks.refreshTopicCounts }));
vi.mock('#lib/server/cities.js', () => ({ refreshCitySnapshot: mocks.refreshCitySnapshot }));
vi.mock('#lib/server/event-indexes.js', () => ({ ensureEventIndexes: mocks.ensureEventIndexes }));
vi.mock('#lib/server/event-duplicates.js', () => ({
	refreshEventDuplicates: mocks.refreshEventDuplicates
}));
vi.mock('#lib/groups/server/declared.js', () => ({
	storeNextEvents: mocks.storeNextEvents
}));
vi.mock('#lib/groups/server/declaration-catchup.js', () => ({
	catchUpDeclarations: mocks.catchUpDeclarations
}));
import { env, waitUntil } from 'cloudflare:workers';
import { POST } from './+server';
const DB = {};
const OAUTH_DB = {};
function event(secret = 'secret', groupHost = '') {
	Object.assign(env, { DB, OAUTH_DB, CRON_SECRET: 'secret', GROUP_HOST_URL: groupHost });
	return {
		request: new Request('https://atmo.rsvp/api/cron', {
			method: 'POST',
			headers: { 'X-Cron-Secret': secret }
		})
	} as Parameters<typeof POST>[0];
}
afterEach(() => {
	vi.clearAllMocks();
	vi.restoreAllMocks();
});
describe('scheduled ingestion', () => {
	it('rejects unauthenticated ticks without doing work', async () => {
		expect((await POST(event('bad'))).status).toBe(401);
		expect(mocks.ingest).not.toHaveBeenCalled();
		expect(mocks.syncEventStarterPacks).not.toHaveBeenCalled();
		expect(mocks.refreshTopicCounts).not.toHaveBeenCalled();
		expect(mocks.refreshCitySnapshot).not.toHaveBeenCalled();
		expect(mocks.refreshEventDuplicates).not.toHaveBeenCalled();
	});
	it('uses bounded ingestion and due backfill retries, without external search work', async () => {
		expect((await POST(event())).status).toBe(200);
		expect(mocks.ingest).toHaveBeenCalledWith({ maxDrainMs: 20_000, maxCandidates: 2000 }, DB);
		expect(mocks.retryBackfill).toHaveBeenCalledWith({ maxAccounts: 5 }, DB);
		expect(mocks.processBotMentions).toHaveBeenCalledTimes(1);
		expect(mocks.syncEventStarterPacks).toHaveBeenCalledExactlyOnceWith(env, DB);
		expect(mocks.refreshTopicCounts).toHaveBeenCalledTimes(1);
		expect(mocks.refreshCitySnapshot).toHaveBeenCalledExactlyOnceWith(DB);
	});
	it('offers the OAuth database for pruning with the time the tick started, and survives its failure', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		// The clock moves while ingestion runs, as it does on a tick that crosses into the next minute.
		vi.useFakeTimers({ now: new Date('2026-12-02T03:17:59Z') });
		mocks.ingest.mockImplementationOnce(async () => {
			vi.setSystemTime(new Date('2026-12-02T03:18:20Z'));
		});
		mocks.pruneOAuthSessions.mockRejectedValueOnce(new Error('unavailable'));
		try {
			expect((await POST(event())).status).toBe(200);
		} finally {
			vi.useRealTimers();
		}
		expect(mocks.pruneOAuthSessions).toHaveBeenCalledExactlyOnceWith(
			OAUTH_DB,
			new Date('2026-12-02T03:17:59Z')
		);
	});
	it("stores each group's next event every tick, only while groups are on", async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		expect((await POST(event())).status).toBe(200);
		expect(mocks.storeNextEvents).not.toHaveBeenCalled();
		expect((await POST(event('secret', 'https://groups.example'))).status).toBe(200);
		expect(mocks.storeNextEvents).toHaveBeenCalledExactlyOnceWith(DB, expect.any(String));
		mocks.storeNextEvents.mockRejectedValueOnce(new Error('query failed'));
		expect((await POST(event('secret', 'https://groups.example'))).status).toBe(200);
		expect(mocks.syncEventStarterPacks).toHaveBeenCalledTimes(3);
	});
	it('reports the failed phase, not sensitive error details or a successful ingest', async () => {
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.useFakeTimers({ now: 100_000 });
		try {
			mocks.ingest.mockImplementationOnce(async () => {
				vi.setSystemTime(101_000);
				throw new Error('D1 DB is overloaded at://private');
			});
			expect((await POST(event())).status).toBe(200);
			expect(info).toHaveBeenCalledWith(
				expect.objectContaining({
					message: 'cron.tick',
					startedAtMs: 100_000,
					elapsedMs: 1000,
					checkpointWriteAgeMs: 1500,
					phases: expect.objectContaining({
						ingest: { startMs: 0, elapsedMs: 1000, status: 'failed' },
						backfill: { startMs: 1000, elapsedMs: 0, status: 'ok' }
					})
				})
			);
			expect(error).toHaveBeenCalledWith(
				expect.objectContaining({ phase: 'ingest', failure: 'd1-overload' })
			);
			expect(JSON.stringify([info.mock.calls, error.mock.calls])).not.toContain('private');
		} finally {
			vi.useRealTimers();
		}
	});
	it('keeps processing if checkpoint telemetry is unavailable', async () => {
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.getServingSourcePosition.mockRejectedValueOnce(new Error('unavailable'));
		expect((await POST(event())).status).toBe(200);
		expect(mocks.ingest).toHaveBeenCalledOnce();
		expect(mocks.retryBackfill).toHaveBeenCalledOnce();
		expect(info).toHaveBeenCalledWith(
			expect.objectContaining({
				checkpointWriteAgeMs: null,
				phases: expect.objectContaining({
					checkpoint: expect.objectContaining({ status: 'failed' })
				})
			})
		);
	});
	it('catches the index up with existing groups every tick, only while groups are on, and survives its failure', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		expect((await POST(event())).status).toBe(200);
		expect(mocks.catchUpDeclarations).not.toHaveBeenCalled();
		expect((await POST(event('secret', 'https://groups.example'))).status).toBe(200);
		expect(mocks.catchUpDeclarations).toHaveBeenCalledExactlyOnceWith(mocks, DB);
		mocks.catchUpDeclarations.mockRejectedValueOnce(new Error('relay down'));
		expect((await POST(event('secret', 'https://groups.example'))).status).toBe(200);
		expect(mocks.refreshTopicCounts).toHaveBeenCalledTimes(3);
	});
	it('catches the index up last, after every other job has had its share of the queries', async () => {
		expect((await POST(event('secret', 'https://groups.example'))).status).toBe(200);
		const order = (mock: { mock: { invocationCallOrder: number[] } }) =>
			mock.mock.invocationCallOrder[0];
		for (const job of [
			mocks.storeNextEvents,
			mocks.refreshEventDuplicates,
			mocks.syncEventStarterPacks,
			mocks.refreshTopicCounts,
			mocks.refreshCitySnapshot,
			mocks.pruneOAuthSessions
		]) {
			expect(order(job)).toBeLessThan(order(mocks.catchUpDeclarations));
		}
	});
	it('reports the catch-up as its own phase, and a failed one without details', async () => {
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.catchUpDeclarations.mockRejectedValueOnce(new Error('relay down at://private'));
		expect((await POST(event('secret', 'https://groups.example'))).status).toBe(200);
		expect(info).toHaveBeenCalledWith(
			expect.objectContaining({
				message: 'cron.tick',
				phases: expect.objectContaining({
					declarations: expect.objectContaining({ status: 'failed' }),
					prune: expect.objectContaining({ status: 'ok' })
				})
			})
		);
		expect(error).toHaveBeenCalledWith(
			expect.objectContaining({ phase: 'declarations', failure: 'other' })
		);
		expect(JSON.stringify(error.mock.calls)).not.toContain('private');
	});
	it('isolates ingestion failure from other jobs', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.ingest.mockRejectedValueOnce(new Error('DB unavailable'));
		expect((await POST(event())).status).toBe(200);
		expect(mocks.retryBackfill).toHaveBeenCalledTimes(1);
		expect(mocks.refreshTopicCounts).toHaveBeenCalledTimes(1);
		expect(mocks.refreshCitySnapshot).toHaveBeenCalledExactlyOnceWith(DB);
	});
	it('collapses copies after ingestion and before the counts and snapshots that leave them out', async () => {
		expect((await POST(event())).status).toBe(200);
		expect(mocks.refreshEventDuplicates).toHaveBeenCalledExactlyOnceWith(DB);
		const order = (mock: { mock: { invocationCallOrder: number[] } }) =>
			mock.mock.invocationCallOrder[0];
		expect(order(mocks.ingest)).toBeLessThan(order(mocks.refreshEventDuplicates));
		expect(order(mocks.refreshEventDuplicates)).toBeLessThan(order(mocks.refreshTopicCounts));
		expect(order(mocks.refreshEventDuplicates)).toBeLessThan(order(mocks.refreshCitySnapshot));
	});
	it('isolates a failure to collapse copies from other jobs', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.refreshEventDuplicates.mockRejectedValueOnce(new Error('D1 unavailable'));
		expect((await POST(event())).status).toBe(200);
		expect(mocks.syncEventStarterPacks).toHaveBeenCalledTimes(1);
		expect(mocks.refreshTopicCounts).toHaveBeenCalledTimes(1);
		expect(mocks.refreshCitySnapshot).toHaveBeenCalledExactlyOnceWith(DB);
	});
	it('makes this app`s indexes once contrail is ready, and carries on if that fails', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.ensureEventIndexes.mockRejectedValueOnce(new Error('too slow'));
		expect((await POST(event())).status).toBe(200);
		expect(mocks.ensureEventIndexes).toHaveBeenCalledExactlyOnceWith(DB);
		expect(mocks.retryBackfill).toHaveBeenCalledTimes(1);
		expect(mocks.refreshEventDuplicates).toHaveBeenCalledTimes(1);
	});
	it('isolates starter-pack failure from other jobs', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.syncEventStarterPacks.mockRejectedValueOnce(new Error('PDS unavailable'));
		expect((await POST(event())).status).toBe(200);
		expect(mocks.refreshTopicCounts).toHaveBeenCalledTimes(1);
		expect(mocks.refreshCitySnapshot).toHaveBeenCalledExactlyOnceWith(DB);
	});
	it('refreshes city snapshots even if topic counts fail', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.refreshTopicCounts.mockRejectedValueOnce(new Error('topic query failed'));
		expect((await POST(event())).status).toBe(200);
		expect(mocks.refreshCitySnapshot).toHaveBeenCalledExactlyOnceWith(DB);
	});
	it('isolates city snapshot failure from the response', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.refreshCitySnapshot.mockRejectedValueOnce(new Error('snapshot failed'));
		expect((await POST(event())).status).toBe(200);
		expect(mocks.ingest).toHaveBeenCalledTimes(1);
		expect(mocks.retryBackfill).toHaveBeenCalledTimes(1);
	});
	it('goes on to ingestion without the bot once it has waited 30 seconds, and lets the bot finish', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		vi.useFakeTimers();
		let finish: () => void = () => {};
		const slow = new Promise<void>((resolve) => (finish = resolve));
		mocks.processBotMentions.mockReturnValueOnce(slow);
		try {
			const tick = POST(event());
			await vi.advanceTimersByTimeAsync(29_000);
			expect(mocks.ingest).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1_500);
			expect((await tick).status).toBe(200);
			expect(mocks.ingest).toHaveBeenCalledOnce();
			expect(mocks.refreshCitySnapshot).toHaveBeenCalledOnce();
			// Not cut off: kept alive until it is done.
			expect(waitUntil).toHaveBeenCalledOnce();
			let done = false;
			void (vi.mocked(waitUntil).mock.calls[0][0] as Promise<unknown>).then(() => (done = true));
			await vi.advanceTimersByTimeAsync(0);
			expect(done).toBe(false);
			expect(info).toHaveBeenCalledWith(expect.objectContaining({ botDeferred: true }));
			finish();
			await vi.advanceTimersByTimeAsync(0);
			expect(done).toBe(true);
			expect(info).toHaveBeenCalledWith(
				expect.objectContaining({ message: 'cron.bot-finished', status: 'ok' })
			);
		} finally {
			vi.useRealTimers();
		}
	});
	it('waits for a bot that is done in time, and leaves no timer behind', async () => {
		vi.useFakeTimers();
		try {
			expect((await POST(event())).status).toBe(200);
			expect(waitUntil).not.toHaveBeenCalled();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
	it('isolates a bot failure from the other jobs, also one that comes late', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.processBotMentions.mockRejectedValueOnce(new Error('bot PDS unavailable'));
		expect((await POST(event())).status).toBe(200);
		expect(mocks.ingest).toHaveBeenCalledOnce();
		expect(error).toHaveBeenCalledWith(expect.objectContaining({ phase: 'bot', failure: 'other' }));
	});
});
