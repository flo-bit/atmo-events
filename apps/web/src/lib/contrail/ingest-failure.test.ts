import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Contrail, getLastCursor } from '@atmo-dev/contrail';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { config } from '../contrail.config';
import { classifyIngestFailure } from './ingest-failure';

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
let live: () => AsyncGenerator<unknown>;
let network: string[];

beforeEach(() => {
	network = [];
	vi.spyOn(Jetstream.prototype, 'live').mockImplementation(() => live());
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
