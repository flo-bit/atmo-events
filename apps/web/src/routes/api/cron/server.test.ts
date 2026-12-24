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
vi.mock('@atmo-dev/contrail', async (original) => ({
	...(await original<typeof import('@atmo-dev/contrail')>()),
	getServingSourcePosition: mocks.getServingSourcePosition
}));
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
import { createRequire } from 'node:module';
import { env, waitUntil } from 'cloudflare:workers';
import { JetstreamLiveHistoryExpiredError } from '@atmo-dev/contrail';
// The socket client's own error classes, as the installed Jetstream client resolves them.
const requireContrail = createRequire(import.meta.resolve('@atmo-dev/contrail'));
const { CloseError, SocketError } = await import(
	createRequire(requireContrail.resolve('@bsky/jetstream')).resolve('@atproto/ws-client')
);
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

const MINUTE = 60_000;
const STARTED = Date.parse('2026-12-23T00:10:00Z');
const SECRET = 'at://did:plc:privateprivateprivate/secret-token cursor=29233840000';

describe('scheduled ingestion diagnostics', () => {
	/** One tick at a fixed time, with the logs it wrote. */
	async function tick(setup: (now: number) => void = () => {}) {
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const now = Date.parse('2026-12-23T00:10:00Z');
		vi.useFakeTimers({ now });
		try {
			setup(now);
			expect((await POST(event())).status).toBe(200);
		} finally {
			vi.useRealTimers();
		}
		const summary = info.mock.calls
			.map(([entry]) => entry as Record<string, unknown>)
			.find((entry) => entry.message === 'cron.tick')!;
		const failures = error.mock.calls.map(([entry]) => entry as Record<string, unknown>);
		const logged = JSON.stringify([info.mock.calls, error.mock.calls]);
		info.mockRestore();
		error.mockRestore();
		return { summary, failures, logged };
	}
	const written = (ageMs: number) => (now: number) =>
		mocks.getServingSourcePosition.mockResolvedValueOnce({ updatedAt: now - ageMs });

	describe('checkpoint state', () => {
		it.each([
			[0, 'fresh'],
			[29 * MINUTE + 59_999, 'fresh'],
			[30 * MINUTE, 'stale'],
			[7 * 60 * MINUTE, 'stale']
		])('a checkpoint written %i ms ago is %s', async (ageMs, state) => {
			const { summary } = await tick(written(ageMs));
			expect(summary).toMatchObject({ checkpointWriteAgeMs: ageMs, checkpointState: state });
		});

		it('is stale on a tick whose ingestion succeeded and found nothing to save', async () => {
			const { summary, failures } = await tick(written(63 * MINUTE));
			expect(mocks.ingest).toHaveBeenCalledOnce();
			expect(failures).toEqual([]);
			expect(summary).toMatchObject({
				checkpointState: 'stale',
				phases: expect.objectContaining({ ingest: expect.objectContaining({ status: 'ok' }) })
			});
		});

		it('is stale on a failing tick too, and fresh again on the first tick after a write', async () => {
			const failing = await tick((now) => {
				written(6 * 60 * MINUTE)(now);
				mocks.ingest.mockRejectedValueOnce(new Error('upstream'));
			});
			expect(failing.summary).toMatchObject({
				checkpointState: 'stale',
				phases: expect.objectContaining({ ingest: expect.objectContaining({ status: 'failed' }) })
			});
			const recovered = await tick(written(700));
			expect(recovered.summary).toMatchObject({
				checkpointWriteAgeMs: 700,
				checkpointState: 'fresh'
			});
			expect(recovered.failures).toEqual([]);
		});

		it('is missing, not fresh, before the first checkpoint exists', async () => {
			const { summary } = await tick(() =>
				mocks.getServingSourcePosition.mockResolvedValueOnce(null as never)
			);
			expect(summary).toMatchObject({ checkpointWriteAgeMs: null, checkpointState: 'missing' });
		});

		it('is unknown, not fresh, when the checkpoint cannot be read', async () => {
			const { summary } = await tick(() =>
				mocks.getServingSourcePosition.mockRejectedValueOnce(new Error(SECRET))
			);
			expect(summary).toMatchObject({ checkpointWriteAgeMs: null, checkpointState: 'unknown' });
		});

		it('is unknown when the stored time is not a time', async () => {
			const { summary } = await tick(() =>
				mocks.getServingSourcePosition.mockResolvedValueOnce({ updatedAt: Number.NaN })
			);
			expect(summary).toMatchObject({ checkpointWriteAgeMs: null, checkpointState: 'unknown' });
		});

		it('is unknown when contrail could not start, and nothing was ingested', async () => {
			const { ensureInit } = await import('#lib/contrail/index.js');
			const { summary } = await tick(() =>
				vi.mocked(ensureInit).mockRejectedValueOnce(new Error(SECRET))
			);
			expect(mocks.ingest).not.toHaveBeenCalled();
			expect(summary).toMatchObject({ checkpointWriteAgeMs: null, checkpointState: 'unknown' });
		});

		it('treats a checkpoint dated ahead of this clock as fresh', async () => {
			const { summary } = await tick(written(-5000));
			expect(summary).toMatchObject({ checkpointWriteAgeMs: 0, checkpointState: 'fresh' });
		});
	});

	describe('ingest failure category', () => {
		const ingestFailure = async (reason: unknown) => {
			const result = await tick(() => mocks.ingest.mockRejectedValueOnce(reason));
			expect(result.failures).toHaveLength(1);
			return { ...result, failure: result.failures[0] };
		};

		it('names expired history', async () => {
			const { failure } = await ingestFailure(new JetstreamLiveHistoryExpiredError(SECRET));
			expect(failure).toEqual({
				message: 'cron.failed',
				startedAtMs: Date.parse('2026-12-23T00:10:00Z'),
				phase: 'ingest',
				failure: 'history-expired'
			});
		});

		it('names an upstream rejection with its status, not as expired history', async () => {
			const { failure } = await ingestFailure(
				new Error(`Jetstream live cursor preflight failed (400): {"message":"${SECRET}"}`)
			);
			expect(failure).toEqual({
				message: 'cron.failed',
				startedAtMs: Date.parse('2026-12-23T00:10:00Z'),
				phase: 'ingest',
				failure: 'upstream-rejected',
				upstreamStatus: 400
			});
		});

		it('names a connection failure', async () => {
			const socket = Object.assign(new Error('WebSocket transport error', { cause: SECRET }), {
				name: 'SocketError'
			});
			expect((await ingestFailure(socket)).failure).toMatchObject({ failure: 'connection' });
		});

		it('still names a D1 overload that is not a stream failure', async () => {
			for (const text of [
				`D1 DB is overloaded ${SECRET}`,
				'D1_ERROR: D1 DB is overloaded. Requests queued for too long.'
			]) {
				const { failure } = await ingestFailure(new Error(text));
				expect(failure).toEqual({
					message: 'cron.failed',
					startedAtMs: STARTED,
					phase: 'ingest',
					failure: 'd1-overload'
				});
			}
		});

		// Text from the stream service ends up in these errors' messages: a response body, an
		// advisory, a close reason. It must not be able to rename the failure.
		describe('when text from the stream service says "D1 DB is overloaded"', () => {
			const D1 = 'D1 DB is overloaded';
			it.each([
				[
					'a 503 answer to the position check',
					() => new Error(`Jetstream live cursor preflight failed (503): Upstream error: ${D1}`),
					{ failure: 'upstream-rejected', upstreamStatus: 503 }
				],
				[
					'a 400 answer to the position check',
					() => new Error(`Jetstream live cursor preflight failed (400): {"message":"${D1}"}`),
					{ failure: 'upstream-rejected', upstreamStatus: 400 }
				],
				[
					'expired history named by a CursorTooOld 400',
					() =>
						new JetstreamLiveHistoryExpiredError(
							`Jetstream seq cursor is older than the live retention window: ${D1}`
						),
					{ failure: 'history-expired' }
				],
				[
					'expired history named by an OutdatedCursor advisory',
					() =>
						new JetstreamLiveHistoryExpiredError(
							`Jetstream timestamp cursor is older than the live retention window: ${D1}`
						),
					{ failure: 'history-expired' }
				],
				[
					'a socket closed with that reason',
					() => new CloseError(1011, D1, false),
					{ failure: 'connection' }
				],
				[
					'a socket error caused by that text',
					() => new SocketError(new Error(D1)),
					{ failure: 'connection' }
				]
			])('keeps %s as what it is', async (_label, make, expected) => {
				const { failure } = await ingestFailure(make());
				expect(failure).toEqual({
					message: 'cron.failed',
					startedAtMs: STARTED,
					phase: 'ingest',
					...expected
				});
			});
		});

		it('names a D1 overload in the phases after ingestion as before', async () => {
			const overloaded = () =>
				new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.');
			const { failures } = await tick(() => {
				mocks.retryBackfill.mockRejectedValueOnce(overloaded());
				mocks.refreshTopicCounts.mockRejectedValueOnce(overloaded());
				mocks.refreshCitySnapshot.mockRejectedValueOnce(overloaded());
			});
			expect(failures.map(({ phase, failure }) => [phase, failure])).toEqual([
				['backfill', 'd1-overload'],
				['topics', 'd1-overload'],
				['cities', 'd1-overload']
			]);
		});

		// What a phase throws is not under this code's control. Reading it must never throw out of
		// the tick, name a category it cannot support, or put any of it in the log.
		describe('an error that cannot be read safely', () => {
			const boom = () => {
				throw new Error(SECRET);
			};
			const withGetter = (key: string) =>
				Object.defineProperty(new Error(SECRET), key, { get: boom, configurable: true });
			const malformed: [string, () => unknown][] = [
				[
					'a symbol for a message',
					() => Object.assign(new Error(SECRET), { message: Symbol(SECRET) })
				],
				['a number for a message', () => Object.assign(new Error(SECRET), { message: 503 })],
				[
					'a message whose conversion to text throws',
					() => Object.assign(new Error(SECRET), { message: { toString: boom, valueOf: boom } })
				],
				['a message that throws when read', () => withGetter('message')],
				['a name that throws when read', () => withGetter('name')],
				['a symbol for a name', () => Object.assign(new Error(SECRET), { name: Symbol(SECRET) })],
				['a shouldRetry that throws when read', () => withGetter('shouldRetry')],
				[
					'an object that throws on every access',
					() =>
						new Proxy(new Error(SECRET), {
							get: boom,
							has: boom,
							getPrototypeOf: boom,
							getOwnPropertyDescriptor: boom,
							ownKeys: boom
						})
				],
				['a thrown symbol', () => Symbol(SECRET)],
				['a thrown function', () => boom]
			];

			it.each(malformed)('from ingestion, with %s', async (_label, make) => {
				const { summary, failures, logged } = await tick(() =>
					mocks.ingest.mockRejectedValueOnce(make())
				);
				expect(failures).toEqual([
					{ message: 'cron.failed', startedAtMs: STARTED, phase: 'ingest', failure: 'other' }
				]);
				expect(summary).toMatchObject({
					checkpointState: 'fresh',
					phases: expect.objectContaining({
						ingest: expect.objectContaining({ status: 'failed' }),
						prune: expect.objectContaining({ status: 'ok' })
					})
				});
				expect(mocks.retryBackfill).toHaveBeenCalledOnce();
				expect(mocks.refreshEventDuplicates).toHaveBeenCalledOnce();
				expect(mocks.syncEventStarterPacks).toHaveBeenCalledOnce();
				expect(mocks.refreshCitySnapshot).toHaveBeenCalledOnce();
				for (const secret of ['private', 'secret-token', '29233840000', 'at://'])
					expect(logged).not.toContain(secret);
			});

			it.each(malformed)('from a later phase, with %s', async (_label, make) => {
				const { summary, failures, logged } = await tick(() =>
					mocks.refreshEventDuplicates.mockRejectedValueOnce(make())
				);
				expect(failures).toEqual([
					{ message: 'cron.failed', startedAtMs: STARTED, phase: 'duplicates', failure: 'other' }
				]);
				expect(summary).toMatchObject({
					phases: expect.objectContaining({ prune: expect.objectContaining({ status: 'ok' }) })
				});
				expect(mocks.syncEventStarterPacks).toHaveBeenCalledOnce();
				expect(mocks.refreshTopicCounts).toHaveBeenCalledOnce();
				expect(mocks.refreshCitySnapshot).toHaveBeenCalledOnce();
				for (const secret of ['private', 'secret-token', '29233840000', 'at://'])
					expect(logged).not.toContain(secret);
			});
		});

		it('keeps other for what it does not recognise', async () => {
			for (const reason of [new Error(SECRET), SECRET, undefined, { status: 400 }]) {
				expect((await ingestFailure(reason)).failure).toMatchObject({ failure: 'other' });
			}
		});

		it('logs allowlisted fields only, whatever the error carries', async () => {
			const reasons = [
				new JetstreamLiveHistoryExpiredError(SECRET),
				new Error(`Jetstream live cursor preflight failed (503): ${SECRET}`),
				Object.assign(new Error(`WebSocket closed (1006): ${SECRET}`), { name: 'CloseError' }),
				new Error(`D1 DB is overloaded ${SECRET}`),
				Object.assign(new Error(SECRET, { cause: new Error(SECRET) }), {
					url: `https://upstream.example/?cursor=29233840000`,
					body: SECRET,
					status: 418
				})
			];
			for (const reason of reasons) {
				const { failure, logged } = await ingestFailure(reason);
				expect(
					Object.keys(failure).filter(
						(key) => !['message', 'startedAtMs', 'phase', 'failure', 'upstreamStatus'].includes(key)
					)
				).toEqual([]);
				for (const secret of [
					'private',
					'secret-token',
					'29233840000',
					'upstream.example',
					'at://'
				])
					expect(logged).not.toContain(secret);
			}
		});

		it('does not classify other phases as stream failures', async () => {
			const { failures } = await tick(() =>
				mocks.retryBackfill.mockRejectedValueOnce(
					new Error('Jetstream live cursor preflight failed (400)')
				)
			);
			expect(failures).toEqual([expect.objectContaining({ phase: 'backfill', failure: 'other' })]);
		});

		it('leaves ingestion, its budget and the later phases as they were', async () => {
			await ingestFailure(new JetstreamLiveHistoryExpiredError('expired'));
			expect(mocks.ingest).toHaveBeenCalledExactlyOnceWith(
				{ maxDrainMs: 20_000, maxCandidates: 2000 },
				DB
			);
			expect(mocks.retryBackfill).toHaveBeenCalledOnce();
			expect(mocks.refreshCitySnapshot).toHaveBeenCalledOnce();
		});
	});
});
