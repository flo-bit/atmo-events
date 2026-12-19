import { describe, expect, it, vi } from 'vitest';
import { coalescingReads as coalescingReadsOf, readsOnly } from './coalesce';

const request = {};
const coalescingReads = <T extends object>(db: T) => coalescingReadsOf(db, request);

/** A D1 that answers a statement with the rows its text names, and counts each query it is sent. */
function fake() {
	const queries: string[][] = [];
	const statement = (sql: string, values: unknown[] = []) => ({
		sql,
		values,
		bind: (...more: unknown[]) => statement(sql, more),
		first: async () => {
			queries.push([sql]);
			return rows(sql, values)[0] ?? null;
		},
		all: async () => {
			queries.push([sql]);
			return { results: rows(sql, values) };
		},
		run: async () => {
			queries.push([sql]);
			return { results: [] };
		},
		raw: async () => []
	});
	const rows = (sql: string, values: unknown[]) => {
		if (/boom/.test(sql)) throw new Error('bad statement');
		return [{ sql, value: values[0] ?? null }];
	};
	const db = {
		dialect: undefined,
		prepare: (sql: string) => statement(sql),
		batch: async (statements: ReturnType<typeof statement>[]) => {
			queries.push(statements.map((s) => s.sql));
			return statements.map((s) => ({
				results: s.sql.startsWith('INSERT') ? [] : rows(s.sql, s.values)
			}));
		}
	};
	return { db: db as unknown as D1Database, queries };
}

describe('reads that start in the same turn', () => {
	it('travel as one query and each gets its own rows', async () => {
		const { db, queries } = fake();
		const wrapped = coalescingReads(db);
		const [first, all, batch, other] = await Promise.all([
			wrapped.prepare('SELECT a FROM t WHERE x=?').bind(1).first(),
			wrapped.prepare('SELECT b FROM t WHERE x=?').bind(2).all(),
			wrapped.batch([
				wrapped.prepare('SELECT c FROM t WHERE x=?').bind(3),
				wrapped.prepare('WITH w AS (SELECT 1) SELECT d FROM w').bind(4)
			]),
			wrapped.prepare('SELECT e FROM t WHERE x=?').bind(5).first('value')
		]);
		expect(queries).toHaveLength(1);
		expect(queries[0]).toHaveLength(5);
		expect(first).toMatchObject({ value: 1 });
		expect(all.results).toEqual([{ sql: 'SELECT b FROM t WHERE x=?', value: 2 }]);
		expect(batch.map((r) => (r.results[0] as { value: number }).value)).toEqual([3, 4]);
		expect(other).toBe(5);
	});

	it('are sent alone when nothing else is waiting, and again for the next turn', async () => {
		const { db, queries } = fake();
		const wrapped = coalescingReads(db);
		await wrapped.prepare('SELECT 1').first();
		await wrapped.prepare('SELECT 2').first();
		expect(queries).toEqual([['SELECT 1'], ['SELECT 2']]);
	});

	it('leave a write alone, with or without reads around it', async () => {
		const { db, queries } = fake();
		const wrapped = coalescingReads(db);
		await Promise.all([
			wrapped.prepare('INSERT INTO t VALUES (1)').run(),
			wrapped.prepare('SELECT 1').first(),
			wrapped.batch([wrapped.prepare('SELECT 2'), wrapped.prepare('UPDATE t SET x=1')]),
			wrapped.batch([wrapped.prepare('INSERT INTO t VALUES (2)')]),
			wrapped.prepare('SELECT 3').first()
		]);
		expect(queries).toHaveLength(4);
		expect(queries).toContainEqual(['INSERT INTO t VALUES (1)']);
		expect(queries).toContainEqual(['SELECT 2', 'UPDATE t SET x=1']);
		expect(queries).toContainEqual(['INSERT INTO t VALUES (2)']);
		expect(queries).toContainEqual(['SELECT 1', 'SELECT 3']);
	});

	it('fail every read of a failed batch with its error, and send nothing again', async () => {
		const { db, queries } = fake();
		const wrapped = coalescingReads(db);
		const settled = await Promise.allSettled(
			Array.from({ length: 25 }, (_, i) =>
				wrapped.prepare(i === 7 ? 'SELECT boom' : `SELECT ${i}`).first()
			)
		);
		expect(settled.map((r) => r.status)).toEqual(Array(25).fill('rejected'));
		for (const r of settled)
			expect((r as PromiseRejectedResult).reason).toMatchObject({ message: 'bad statement' });
		// The one query that failed is all that was asked: 25 reads that fail do not become 26 queries.
		expect(queries).toHaveLength(1);
	});

	it('fail a read that was sent alone with its own error', async () => {
		const { db } = fake();
		const wrapped = coalescingReads(db);
		await expect(wrapped.prepare('SELECT boom').first()).rejects.toThrow('bad statement');
		await expect(wrapped.prepare('SELECT 1').first()).resolves.toMatchObject({ value: null });
	});

	it('keep the database as it was otherwise, and one wrapper for one database', () => {
		const { db } = fake();
		const wrapped = coalescingReads(db);
		expect(coalescingReads(db)).toBe(wrapped);
		expect('dialect' in wrapped).toBe(true);
	});

	it("never join another request's batch, which only its own request may run", async () => {
		const { db, queries } = fake();
		const [one, two] = [coalescingReadsOf(db, {}), coalescingReadsOf(db, {})];
		expect(one).not.toBe(two);
		await Promise.all([
			one.prepare('SELECT 1').first(),
			two.prepare('SELECT 2').first(),
			one.prepare('SELECT 3').first(),
			two.prepare('SELECT 4').first()
		]);
		expect(queries).toHaveLength(2);
		expect(queries).toContainEqual(['SELECT 1', 'SELECT 3']);
		expect(queries).toContainEqual(['SELECT 2', 'SELECT 4']);
	});

	it("use the database's own snapshot read where it has one", async () => {
		const { db } = fake();
		const readBatch = vi.fn(async (statements: { sql: string }[]) =>
			statements.map((s) => ({ results: [{ sql: s.sql }] }))
		);
		Object.assign(db, { readBatch });
		const wrapped = coalescingReads(db);
		await Promise.all([wrapped.prepare('SELECT 1').all(), wrapped.prepare('SELECT 2').all()]);
		expect(readBatch).toHaveBeenCalledTimes(1);
	});
});

describe('a read the database did not answer', () => {
	/** A database whose batch answers only the first `answered` statements. */
	function short(answered: number) {
		const { db } = fake();
		db.batch = (async (statements: unknown[]) =>
			statements.slice(0, answered).map(() => ({ results: [] }))) as never;
		return coalescingReads(db);
	}

	it('is an error from first(), never "no row" (which would say no leave is pending)', async () => {
		const wrapped = short(0);
		await expect(wrapped.prepare('SELECT 1 FROM leaves').first()).rejects.toThrow();
		await expect(wrapped.prepare('SELECT 1 FROM leaves').all()).rejects.toThrow();
	});

	it('fails the reads whose answers are missing, and answers the others', async () => {
		const wrapped = short(2);
		const settled = await Promise.allSettled([
			wrapped.prepare('SELECT 1').first(),
			wrapped.prepare('SELECT 2').all(),
			wrapped.prepare('SELECT 3').first(),
			wrapped.batch([wrapped.prepare('SELECT 4'), wrapped.prepare('SELECT 5')])
		]);
		expect(settled.map((r) => r.status)).toEqual([
			'fulfilled',
			'fulfilled',
			'rejected',
			'rejected'
		]);
	});

	it('is still no row when the database answered with none', async () => {
		const wrapped = short(1);
		await expect(wrapped.prepare('SELECT 1').first()).resolves.toBeNull();
	});
});

it('calls only plain SELECTs and WITH ... SELECTs reads', () => {
	expect(readsOnly('  select 1')).toBe(true);
	expect(readsOnly('WITH x AS (SELECT 1) SELECT * FROM x')).toBe(true);
	expect(readsOnly('WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x')).toBe(false);
	expect(readsOnly('INSERT INTO t VALUES (1)')).toBe(false);
	expect(readsOnly('PRAGMA user_version')).toBe(false);
});
