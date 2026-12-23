import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Contrail, getLastCursor } from '@atmo-dev/contrail';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { config } from '../contrail.config';
import { classifyCronFailure, classifyIngestFailure } from './ingest-failure';

// The errors come from the installed Contrail itself. Only the wire is stubbed: `fetch` for the
// cursor preflight and the Jetstream client's `live()` for the socket. Nothing leaves the process.
const requireContrail = createRequire(import.meta.resolve('@atmo-dev/contrail'));
const jetstreamPath = requireContrail.resolve('@bsky/jetstream');
const { Jetstream } = await import(jetstreamPath);
const { SocketError, CloseError, IdleTimeoutError } = await import(
	createRequire(jetstreamPath).resolve('@atproto/ws-client')
);

const SECRET = 'at://did:plc:privateprivateprivate/secret-token';
const budget = { maxDrainMs: 2000, maxCandidates: 10 };
type LiveOptions = { onInfo?: (info: { name: string; message?: string }) => void };
let live: (options: LiveOptions) => AsyncGenerator<unknown>;
let network: string[];

beforeEach(() => {
	network = [];
	vi.spyOn(Jetstream.prototype, 'live').mockImplementation((...args: unknown[]) =>
		live(args[0] as LiveOptions)
	);
	// Anything that is not stubbed below must fail the test instead of reaching a server.
	vi.stubGlobal(
		'WebSocket',
		class {
			constructor() {
				network.push('WebSocket');
				throw new Error('no network in tests');
			}
		}
	);
});
afterEach(() => {
	expect(network).toEqual([]);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const preflight = (response: () => Response | Promise<Response>) =>
	vi.stubGlobal('fetch', async () => response());
const accepted = () => new Response('upgrade required', { status: 426 });

/** A database whose cursor is a stream position, as in production, reached by one real drain. */
async function indexed() {
	const db = createSqliteDatabase(':memory:');
	const contrail = new Contrail({
		...config,
		profiles: [],
		moderation: { moderators: [], reports: false },
		logger: { log() {}, warn() {}, error() {} }
	});
	await contrail.init(db);
	preflight(accepted);
	live = async function* () {
		yield {
			did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
			seq: 41,
			time: new Date().toISOString(),
			kind: 'identity',
			identity: { did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa', handle: 'someone.example' }
		};
	};
	await contrail.ingest(budget, db);
	expect(await getLastCursor(db)).toBe(41);
	return { db, contrail };
}

async function failure(contrail: Contrail, db: ReturnType<typeof createSqliteDatabase>) {
	const error = await contrail.ingest(budget, db).then(
		() => {
			throw new Error('expected the drain to fail');
		},
		(reason: unknown) => reason
	);
	return { error, classified: classifyIngestFailure(error) };
}

describe('classifying a failed scheduled drain of the installed Contrail', () => {
	it('names expired history only when the service says so', async () => {
		const { db, contrail } = await indexed();
		preflight(
			() =>
				new Response(JSON.stringify({ error: 'CursorTooOld', message: SECRET }), { status: 400 })
		);
		const { classified } = await failure(contrail, db);
		expect(classified).toEqual({ failure: 'history-expired' });
		// The durable position is left alone: the next tick asks again.
		expect(await getLastCursor(db)).toBe(41);
	});

	it('does not guess expired history from a bare 400', async () => {
		const { db, contrail } = await indexed();
		preflight(
			() =>
				new Response(JSON.stringify({ error: 'InvalidRequest', message: SECRET }), { status: 400 })
		);
		const { error, classified } = await failure(contrail, db);
		expect(String((error as Error).message)).toContain(SECRET);
		expect(classified).toEqual({ failure: 'upstream-rejected', upstreamStatus: 400 });
		expect(JSON.stringify(classified)).not.toContain('private');
	});

	it.each([401, 403, 429, 500, 503])('reports the status of a %i rejection', async (status) => {
		const { db, contrail } = await indexed();
		preflight(() => new Response(`busy ${SECRET}`, { status }));
		expect((await failure(contrail, db)).classified).toEqual({
			failure: 'upstream-rejected',
			upstreamStatus: status
		});
	});

	it.each([
		['a refused or dropped socket', () => new SocketError(new Error(`ECONNRESET ${SECRET}`))],
		['a close without a clean end', () => new CloseError(1006, SECRET, false)],
		['a silent socket', () => new IdleTimeoutError()]
	])('names %s a connection failure', async (_label, make) => {
		const { db, contrail } = await indexed();
		preflight(accepted);
		// eslint-disable-next-line require-yield
		live = async function* () {
			throw make();
		};
		const { classified } = await failure(contrail, db);
		expect(classified).toEqual({ failure: 'connection' });
		expect(JSON.stringify(classified)).not.toContain('private');
		expect(await getLastCursor(db)).toBe(41);
	});

	it('leaves what it does not recognise as other', async () => {
		const { db, contrail } = await indexed();
		preflight(() => {
			throw new TypeError(`fetch failed ${SECRET}`);
		});
		expect((await failure(contrail, db)).classified).toEqual({ failure: 'other' });
	});
});

// The stream service's own words reach these errors' messages. A drain is also a database
// writer, so D1's overload text is looked for, but only in what is not a stream failure.
describe('a failed drain whose text says "D1 DB is overloaded"', () => {
	const D1 = 'D1 DB is overloaded';
	const cron = async (contrail: Contrail, db: ReturnType<typeof createSqliteDatabase>) =>
		classifyCronFailure('ingest', (await failure(contrail, db)).error);

	it('stays an upstream rejection when a 503 body says it', async () => {
		const { db, contrail } = await indexed();
		preflight(() => new Response(`Upstream error: ${D1}`, { status: 503 }));
		expect(await cron(contrail, db)).toEqual({ failure: 'upstream-rejected', upstreamStatus: 503 });
	});

	it('stays expired history when a CursorTooOld 400 says it', async () => {
		const { db, contrail } = await indexed();
		preflight(
			() => new Response(JSON.stringify({ error: 'CursorTooOld', message: D1 }), { status: 400 })
		);
		expect(await cron(contrail, db)).toEqual({ failure: 'history-expired' });
	});

	it('stays expired history when an OutdatedCursor advisory says it', async () => {
		const { db, contrail } = await indexed();
		preflight(accepted);
		// eslint-disable-next-line require-yield
		live = async function* (options) {
			options.onInfo?.({ name: 'OutdatedCursor', message: D1 });
		};
		const { error } = await failure(contrail, db);
		expect((error as Error).message).toContain(D1);
		expect(classifyCronFailure('ingest', error)).toEqual({ failure: 'history-expired' });
	});

	it('stays a connection failure when a close reason says it', async () => {
		const { db, contrail } = await indexed();
		preflight(accepted);
		// eslint-disable-next-line require-yield
		live = async function* () {
			throw new CloseError(1011, D1, false);
		};
		expect(await cron(contrail, db)).toEqual({ failure: 'connection' });
	});

	it('is a D1 overload when the database refuses the drain`s own write', async () => {
		const { db, contrail } = await indexed();
		preflight(accepted);
		live = async function* () {
			yield {
				did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
				seq: 42,
				time: new Date().toISOString(),
				kind: 'identity',
				identity: { did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa', handle: 'someone.example' }
			};
		};
		await db
			.prepare(
				`CREATE TRIGGER overloaded BEFORE INSERT ON source_position BEGIN SELECT RAISE(ABORT, 'D1_ERROR: ${D1}. Requests queued for too long.'); END`
			)
			.run();
		expect(await cron(contrail, db)).toEqual({ failure: 'd1-overload' });
		expect(await getLastCursor(db)).toBe(41);
	});
});

describe('classifyCronFailure', () => {
	it('looks for a D1 overload in every phase, and for stream failures in ingestion only', () => {
		const overloaded = new Error('D1_ERROR: D1 DB is overloaded.');
		const rejected = new Error('Jetstream live cursor preflight failed (503)');
		for (const phase of ['ingest', 'backfill', 'topics', 'cities', 'bot'])
			expect(classifyCronFailure(phase, overloaded)).toEqual({ failure: 'd1-overload' });
		expect(classifyCronFailure('ingest', rejected)).toEqual({
			failure: 'upstream-rejected',
			upstreamStatus: 503
		});
		expect(classifyCronFailure('backfill', rejected)).toEqual({ failure: 'other' });
		expect(classifyCronFailure('ingest', 'D1 DB is overloaded')).toEqual({ failure: 'other' });
	});

	it('never throws, whatever it is given', () => {
		const boom = () => {
			throw new Error(SECRET);
		};
		const hostile = [
			Object.assign(new Error(SECRET), { message: Symbol('s') }),
			Object.assign(new Error(SECRET), { message: { toString: boom } }),
			Object.defineProperty(new Error(SECRET), 'message', { get: boom }),
			Object.defineProperty(new Error(SECRET), 'name', { get: boom }),
			Object.defineProperty(new Error(SECRET), 'shouldRetry', { get: boom }),
			new Proxy(new Error(SECRET), { get: boom, getPrototypeOf: boom }),
			Symbol('s'),
			boom
		];
		for (const phase of ['ingest', 'backfill'])
			for (const value of hostile) {
				expect(classifyCronFailure(phase, value)).toEqual({ failure: 'other' });
				expect(classifyIngestFailure(value)).toEqual({ failure: 'other' });
			}
	});
});

describe('classifyIngestFailure', () => {
	it.each([
		[undefined],
		[null],
		['Jetstream live cursor preflight failed (400)'],
		[{ message: 'Jetstream live cursor preflight failed (400)' }],
		[new Error('something else')],
		[new Error(`wrapped: Jetstream live cursor preflight failed (400): ${SECRET}`)],
		[new Error('cursor too old')],
		[new Error('WebSocket is not defined')]
	])('is other for %j', (value) => {
		expect(classifyIngestFailure(value)).toEqual({ failure: 'other' });
	});

	it('keeps only a plausible HTTP status, never text from the response', () => {
		const of = (text: string) => classifyIngestFailure(new Error(text));
		expect(of('Jetstream live cursor preflight failed (302)')).toEqual({
			failure: 'upstream-rejected',
			upstreamStatus: 302
		});
		expect(of(`Jetstream live cursor preflight failed (999): ${SECRET}`)).toEqual({
			failure: 'upstream-rejected'
		});
		expect(of(`Jetstream live cursor preflight failed (4000): ${SECRET}`)).toEqual({
			failure: 'other'
		});
		// Contrail writes the status, then nothing or ": " and the body. Nothing else is its format.
		expect(of('Jetstream live cursor preflight failed (503) and more')).toEqual({
			failure: 'other'
		});
		expect(of('Jetstream live cursor preflight failed (503):no space')).toEqual({
			failure: 'other'
		});
	});

	it('still names a connection failure when a bundler has renamed the socket classes', () => {
		for (const make of [
			() => new SocketError(new Error(SECRET)),
			() => new CloseError(1006, SECRET, false),
			() => new IdleTimeoutError()
		]) {
			const renamed = Object.assign(make(), { name: 'a' });
			expect(classifyIngestFailure(renamed)).toEqual({ failure: 'connection' });
		}
		// The message alone is not enough: anything can say "WebSocket closed".
		expect(classifyIngestFailure(new Error('WebSocket closed (1006): x'))).toEqual({
			failure: 'other'
		});
	});

	it('recognises expired history by the name Contrail gives it, across module copies', () => {
		const copy = Object.assign(new Error(SECRET), { name: 'JetstreamLiveHistoryExpiredError' });
		expect(classifyIngestFailure(copy)).toEqual({ failure: 'history-expired' });
	});
});
