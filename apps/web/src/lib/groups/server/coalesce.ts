// Cloudflare's Free plan allows 50 D1 queries per Worker invocation, and a `batch()` counts as one.
// Your events reads one calendar per group at once, and each read (and its re-check) is one
// snapshot, so 25 groups cost 50 queries however well each is written. Reads issued in the same
// turn are independent of each other by construction (each awaits its own answer before asking
// the next), so they can travel in one batch: the same statements, the same transaction, one
// query. Only reads are merged: a write, or anything that is not plainly a SELECT, goes alone, so
// nothing is ever committed together with, or rolled back by, another flow's statement.
//
// A coalescer belongs to one request. Its queue holds promises, and a promise belongs to the
// request that made it: the batch runs in the context of the first read that joined it, so if
// another request's reads joined the same batch, ending the first (its client going away) would
// fail the second with "A promise was resolved or rejected from a different request context".
// So the caller names the request, and a request never joins another's batch.

/** A statement that only reads. Anything else is sent alone. */
const READ_ONLY = /^\s*(?:SELECT|WITH)\b/i;
const WRITES = /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|PRAGMA|ATTACH|VACUUM)\b/i;
export const readsOnly = (sql: string) => READ_ONLY.test(sql) && !WRITES.test(sql);

type Result = { results?: unknown[] } & Record<string, unknown>;
interface Waiting {
	statements: unknown[];
	resolve(results: Result[]): void;
	reject(error: unknown): void;
}

type Method = (...args: unknown[]) => Promise<unknown>;
type Database = Record<string, unknown> & {
	prepare(sql: string): Statement;
	batch(statements: unknown[]): Promise<Result[]>;
	readBatch?(statements: unknown[]): Promise<Result[]>;
};
type Statement = { bind(...values: unknown[]): Statement } & Record<string, Method | unknown>;
type Handle = Record<string, unknown>;

/** Per request, then per database: nothing is shared between requests. */
const wrapped = new WeakMap<object, WeakMap<object, Database>>();

/** `db`, with the reads that `request` starts in one turn sent as one batch. Same interface;
 *  `prepare`, `batch` (and `readBatch`, where the database has one) are the only things that
 *  change. `request` is any object that lives as long as the request and is not another's. */
export function coalescingReads<T extends object>(db: T, request: object): T {
	let ofRequest = wrapped.get(request);
	if (!ofRequest) wrapped.set(request, (ofRequest = new WeakMap()));
	const known = ofRequest.get(db);
	if (known) return known as T;
	const real = db as unknown as Database;
	const texts = new WeakMap<object, string>();
	const originals = new WeakMap<object, unknown>();
	let queue: Waiting[] = [];
	let scheduled = false;

	// Where the underlying database runs a read-only group in one transaction, as a batch.
	const send = async (statements: unknown[]): Promise<Result[]> =>
		typeof real.readBatch === 'function' ? real.readBatch(statements) : real.batch(statements);

	const flush = async () => {
		scheduled = false;
		const taking = queue;
		queue = [];
		if (taking.length === 0) return;
		try {
			const results = await send(taking.flatMap((waiting) => waiting.statements));
			let at = 0;
			for (const waiting of taking) {
				const mine = results.slice(at, at + waiting.statements.length);
				at += waiting.statements.length;
				// A short answer is not "no rows": a read that was not answered is not decided.
				if (mine.length < waiting.statements.length || mine.some((result) => !result))
					waiting.reject(new Error('The database answered fewer statements than were sent'));
				else waiting.resolve(mine);
			}
		} catch (error) {
			// Not sent again, one by one or at all: 25 reads that failed together would cost 26
			// queries of the 50 a request may make, and a database that failed the batch is unlikely
			// to answer them. Every read of it fails with what the database said, and a read that
			// fails is not read as an answer.
			for (const waiting of taking) waiting.reject(error);
		}
	};

	const join = (statements: unknown[]) =>
		new Promise<Result[]>((resolve, reject) => {
			queue.push({ statements, resolve, reject });
			if (!scheduled) {
				scheduled = true;
				setTimeout(flush, 0);
			}
		});

	/** What the database said to this one statement. Throws when it did not say: a missing answer
	 *  must never read as an answer with no rows. */
	const answer = async (statement: unknown): Promise<Result> => {
		const [result] = await join([statement]);
		if (!result) throw new Error('The database did not answer the statement');
		return result;
	};

	const wrap = (statement: Statement, sql: string): Handle => {
		const handle: Handle = {
			bind: (...values: unknown[]) => wrap(statement.bind(...values), sql)
		};
		if (readsOnly(sql)) {
			handle.first = async (column?: string) => {
				const row = ((await answer(statement)).results?.[0] ?? null) as Record<
					string,
					unknown
				> | null;
				return column === undefined ? row : (row?.[column] ?? null);
			};
			handle.all = () => answer(statement);
		} else {
			for (const method of ['first', 'all', 'run', 'raw'] as const)
				handle[method] = (...args: unknown[]) => (statement[method] as Method)(...args);
		}
		if (!handle.run) handle.run = (...args: unknown[]) => (statement.run as Method)(...args);
		if (!handle.raw) handle.raw = (...args: unknown[]) => (statement.raw as Method)(...args);
		originals.set(handle, statement);
		texts.set(handle, sql);
		return handle;
	};

	const actual = (statements: unknown[]) => statements.map((s) => originals.get(s as object) ?? s);
	const merges = (statements: unknown[]) =>
		statements.length > 0 && statements.every((s) => readsOnly(texts.get(s as object) ?? ''));

	const batch = (statements: unknown[]) =>
		merges(statements) ? join(actual(statements)) : real.batch(actual(statements));

	const proxy = new Proxy(real, {
		get(target, property) {
			if (property === 'prepare') return (sql: string) => wrap(target.prepare(sql), sql);
			if (property === 'batch') return batch;
			const readBatch = target.readBatch;
			if (property === 'readBatch' && typeof readBatch === 'function')
				return (statements: unknown[]) =>
					merges(statements)
						? join(actual(statements))
						: readBatch.call(target, actual(statements));
			const value = target[property as string];
			return typeof value === 'function' ? value.bind(target) : value;
		}
	}) as unknown as T;
	ofRequest.set(db, proxy as Database);
	return proxy;
}
