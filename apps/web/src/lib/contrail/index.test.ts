import { beforeEach, describe, expect, it, vi } from 'vitest';
import { waitUntil } from 'cloudflare:workers';

const init = vi.hoisted(() => vi.fn<(db: unknown, options: unknown) => Promise<void>>());
const handle = vi.hoisted(() => vi.fn<(request: Request, db: D1Database) => Promise<Response>>());
const resolveProfiles = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('@atmo-dev/contrail', async (original) => ({
	...(await original<typeof import('@atmo-dev/contrail')>()),
	Contrail: class {
		init = init;
	},
	resolveProfiles
}));
vi.mock('@atmo-dev/contrail/server', () => ({ createHandler: () => handle }));
vi.mock('$app/server', () => import('../../test/request'));
import { inRequest } from '../../test/request';
import { ensureInit, getServerClient, profilesOf } from './index';

const database = () => ({}) as D1Database;
beforeEach(() => {
	init.mockReset();
	vi.mocked(waitUntil).mockReset();
});

describe('initializing contrail once per isolate', () => {
	it('gives each request its own init while none has finished, then runs none', async () => {
		const db = database();
		const finish: Array<() => void> = [];
		init.mockImplementation(() => new Promise<void>((resolve) => finish.push(resolve)));

		// The first request's init never settles, as when its request ended before it did.
		void ensureInit(db);
		const second = ensureInit(db);
		expect(init).toHaveBeenCalledTimes(2);
		finish[1]();
		await second;

		await ensureInit(db);
		expect(init).toHaveBeenCalledTimes(2);
	});

	it('shares one init among the reads a request starts at once, and gives another request its own', async () => {
		const db = database();
		const finish: Array<() => void> = [];
		init.mockImplementation(() => new Promise<void>((resolve) => finish.push(resolve)));

		const first = inRequest(() => Promise.all([ensureInit(db), ensureInit(db), ensureInit(db)]));
		const other = inRequest(() => ensureInit(db));
		expect(init).toHaveBeenCalledTimes(2);
		finish.forEach((resolve) => resolve());
		await Promise.all([first, other]);

		await inRequest(() => ensureInit(db));
		expect(init).toHaveBeenCalledTimes(2);
	});

	it('asks again, in the same request, after its init failed', async () => {
		const db = database();
		init.mockRejectedValueOnce(new Error('D1 DB is overloaded'));
		await inRequest(async () => {
			await expect(ensureInit(db)).rejects.toThrow('overloaded');
			init.mockResolvedValue();
			await ensureInit(db);
		});
		expect(init).toHaveBeenCalledTimes(2);
	});

	it('keeps an init going after its request, for contrail`s own waiters', async () => {
		init.mockResolvedValue();
		await ensureInit(database());
		expect(waitUntil).toHaveBeenCalledExactlyOnceWith(expect.any(Promise));
	});

	it('runs again after a failed init', async () => {
		const db = database();
		init.mockRejectedValueOnce(new Error('D1 DB is overloaded'));
		await expect(ensureInit(db)).rejects.toThrow('overloaded');
		init.mockResolvedValue();
		await ensureInit(db);
		expect(init).toHaveBeenCalledTimes(2);
	});
});

describe('queries asked at once', () => {
	/** A D1 that counts the queries it is sent, a batch as one. */
	function counting() {
		let queries = 0;
		const statement = () => ({
			bind: statement,
			first: async () => (queries++, null),
			all: async () => (queries++, { results: [] }),
			run: async () => (queries++, { results: [] }),
			raw: async () => []
		});
		const db = {
			prepare: statement,
			batch: async (statements: unknown[]) => (queries++, statements.map(() => ({ results: [] })))
		};
		return { db: db as unknown as D1Database, queries: () => queries };
	}

	beforeEach(() => {
		init.mockResolvedValue();
		handle.mockReset();
		// Each query reads once, as a list does.
		handle.mockImplementation(async (_request, db) => {
			await db.prepare('SELECT 1').all();
			return Response.json({ records: [] });
		});
	});
	const ask = (db: D1Database, options?: { shareReads?: boolean }) =>
		Promise.all(
			[1, 2, 3].map(() =>
				getServerClient(db, options).get('rsvp.atmo.event.listRecords' as never, {} as never)
			)
		);

	it('send the reads of one turn as one query when the page asks to share them', async () => {
		const { db, queries } = counting();
		await inRequest(() => ask(db, { shareReads: true }));
		expect(queries()).toBe(1);
	});

	it('send one query each otherwise, and never share a turn with another request', async () => {
		const { db, queries } = counting();
		await inRequest(() => ask(db));
		expect(queries()).toBe(3);
		await Promise.all([
			inRequest(() => ask(db, { shareReads: true })),
			inRequest(() => ask(db, { shareReads: true }))
		]);
		expect(queries()).toBe(5);
	});
});

describe('profiles from the index', () => {
	it('reads only what the index holds when asked to, so it learns nothing of who was asked about', async () => {
		init.mockResolvedValue();
		const db = database();
		await profilesOf(db, ['did:plc:carol'], { indexedOnly: true });
		expect(resolveProfiles).toHaveBeenLastCalledWith(db, undefined, ['did:plc:carol'], {
			indexedOnly: true
		});
		await profilesOf(db, ['did:plc:carol']);
		expect(resolveProfiles).toHaveBeenLastCalledWith(db, undefined, ['did:plc:carol'], {});
	});
});
