import { describe, expect, it, vi } from 'vitest';
import { inRequest } from '../../../test/request';

vi.mock('$app/server', () => import('../../../test/request'));

const { readsOfThisRequest } = await import('./request-reads');

/** A D1 that counts the queries it is sent, a batch as one. */
function fake() {
	const queries: string[][] = [];
	const statement = (sql: string) => ({
		sql,
		bind: () => statement(sql),
		first: async () => (queries.push([sql]), null),
		all: async () => (queries.push([sql]), { results: [] }),
		run: async () => (queries.push([sql]), { results: [] }),
		raw: async () => []
	});
	const db = {
		prepare: statement,
		batch: async (statements: { sql: string }[]) => {
			queries.push(statements.map((s) => s.sql));
			return statements.map(() => ({ results: [] }));
		}
	};
	return { db: db as unknown as D1Database, queries };
}

describe("the reads of a request's turn", () => {
	it('share a query, and two requests at once never share one', async () => {
		const { db, queries } = fake();
		const read = (a: string, b: string) =>
			inRequest(() =>
				Promise.all([
					readsOfThisRequest(db).prepare(a).first(),
					Promise.resolve().then(() => readsOfThisRequest(db).prepare(b).first())
				])
			);
		await Promise.all([read('SELECT 1', 'SELECT 2'), read('SELECT 3', 'SELECT 4')]);
		expect(queries).toHaveLength(2);
		expect(queries).toContainEqual(['SELECT 1', 'SELECT 2']);
		expect(queries).toContainEqual(['SELECT 3', 'SELECT 4']);
	});

	it('use one wrapper within a request and another in the next', () => {
		const { db } = fake();
		const [a, b] = [
			inRequest(() => readsOfThisRequest(db)),
			inRequest(() => readsOfThisRequest(db))
		];
		expect(a).not.toBe(b);
		inRequest(() => expect(readsOfThisRequest(db)).toBe(readsOfThisRequest(db)));
	});

	it('are sent one by one outside any request, where nothing can be shared safely', async () => {
		const { db, queries } = fake();
		expect(readsOfThisRequest(db)).toBe(db);
		await Promise.all([db.prepare('SELECT 1').first(), db.prepare('SELECT 2').first()]);
		expect(queries).toEqual([['SELECT 1'], ['SELECT 2']]);
	});
});
