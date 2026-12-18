import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dev: false }));
vi.mock('$app/env', () => ({
	get dev() {
		return state.dev;
	}
}));

const batch = vi.fn(async () => []);
const prepare = vi.fn((sql: string) => ({ sql }));
const db = { batch, prepare } as unknown as D1Database;

/** A fresh copy of the module, which remembers that it made the table, with its own bindings. */
async function load(binding: D1Database | undefined = db) {
	vi.resetModules();
	const { env } = await import('cloudflare:workers');
	Object.assign(env, { INVITES_DB: binding });
	return import('./invites-db');
}

beforeEach(() => vi.clearAllMocks());

describe('the invite links’ database', () => {
	it('is never created or altered by the deployed Worker', async () => {
		state.dev = false;
		const { invitesDb } = await load();
		expect(await invitesDb()).toBe(db);
		expect(prepare).not.toHaveBeenCalled();
		expect(batch).not.toHaveBeenCalled();
	});

	it('gets its table on first use in development, once', async () => {
		state.dev = true;
		const { invitesDb } = await load();
		await invitesDb();
		await invitesDb();
		expect(batch).toHaveBeenCalledOnce();
		expect(prepare.mock.calls.map(([sql]) => sql.slice(0, 26))).toEqual([
			'CREATE TABLE IF NOT EXISTS',
			'CREATE INDEX IF NOT EXISTS',
			'CREATE TABLE IF NOT EXISTS',
			'CREATE TRIGGER IF NOT EXIS'
		]);
	});

	it('fails when it is not bound, rather than standing in something else', async () => {
		state.dev = false;
		const { invitesDb } = await load(null as never);
		await expect(invitesDb()).rejects.toThrow('INVITES_DB is not bound');
	});
});
