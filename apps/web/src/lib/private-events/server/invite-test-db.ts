// Test-only: a D1 binding over an in-memory SQLite. Production modules never import this file.
import { DatabaseSync } from 'node:sqlite';
import { INVITE_SCHEMA } from './invite-store';

export function inviteTestDb() {
	const sqlite = new DatabaseSync(':memory:');
	for (const sql of INVITE_SCHEMA) sqlite.exec(sql);
	/** Every statement run, so a test can say what was and wasn't asked. */
	const queries: string[] = [];
	function prepare(sql: string, params: unknown[] = []): D1PreparedStatement {
		const run = () => {
			queries.push(sql);
			const statement = sqlite.prepare(sql);
			if (statement.columns().length) {
				return { success: true, results: statement.all(...(params as never[])), meta: {} };
			}
			const { changes } = statement.run(...(params as never[]));
			return { success: true, results: [], meta: { changes: Number(changes) } };
		};
		return {
			bind: (...values: unknown[]) => prepare(sql, values),
			run: async () => run(),
			all: async () => run(),
			first: async () => run().results[0] ?? null
		} as unknown as D1PreparedStatement;
	}
	const db = {
		prepare,
		batch: async (statements: D1PreparedStatement[]) =>
			Promise.all(statements.map((statement) => statement.run()))
	} as unknown as D1Database;
	return { db, sqlite, queries };
}
