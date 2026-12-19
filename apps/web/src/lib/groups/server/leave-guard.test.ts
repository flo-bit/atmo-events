import { env } from 'cloudflare:workers';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { beforeEach, expect, it, vi } from 'vitest';
import { inRequest } from '../../../test/request';
import { ensureLeaveGuard, guardLeave, leavePending } from './leave-guard';

vi.mock('$app/server', () => import('../../../test/request'));

const table = (db: D1Database) =>
	db.prepare("SELECT name FROM sqlite_master WHERE name='rsvp_group_leaves'").first();

beforeEach(() => {
	Object.assign(env, { GROUPS_DB: createSqliteDatabase(':memory:') });
});

it('makes its table in an empty database', async () => {
	await ensureLeaveGuard();
	expect(await table(env.GROUPS_DB!)).not.toBeNull();
});

it('makes its table beside a v4 Spaces layout', async () => {
	const db = env.GROUPS_DB!;
	await db.prepare('CREATE TABLE spaces_watches (x INTEGER)').run();
	await db.prepare('CREATE INDEX idx_isolated_writer_v4_abc ON spaces_watches(x)').run();
	await ensureLeaveGuard();
	expect(await table(db)).not.toBeNull();
});

it('adds nothing to a database written by an older Spaces layout, which the index refuses', async () => {
	const db = env.GROUPS_DB!;
	await db.prepare('CREATE TABLE spaces_repo_state (visible_writer_generation INTEGER)').run();
	await expect(ensureLeaveGuard()).rejects.toMatchObject({ kind: 'unavailable' });
	expect(await table(db)).toBeNull();
});

it('checks and creates once for reads that start together, and again after a failure', async () => {
	const db = env.GROUPS_DB!;
	const seen: string[] = [];
	const prepare = db.prepare.bind(db);
	db.prepare = ((sql: string) => (
		seen.push(sql.trim().split(/\s+/).slice(0, 2).join(' ')),
		prepare(sql)
	)) as never;
	await inRequest(() => Promise.all(Array.from({ length: 25 }, () => ensureLeaveGuard())));
	expect(seen).toEqual(['SELECT 1', 'CREATE TABLE']);
	await ensureLeaveGuard();
	expect(seen).toHaveLength(2);
	// A database an older layout holds fails every waiting caller, and the next call looks again.
	Object.assign(env, { GROUPS_DB: createSqliteDatabase(':memory:') });
	const old = env.GROUPS_DB!;
	await old.prepare('CREATE TABLE spaces_repo_state (visible_writer_generation INTEGER)').run();
	const failed = await inRequest(() =>
		Promise.allSettled([ensureLeaveGuard(), ensureLeaveGuard()])
	);
	expect(failed.map((r) => r.status)).toEqual(['rejected', 'rejected']);
	await old
		.prepare(
			'CREATE INDEX idx_isolated_writer_v4_abc ON spaces_repo_state(visible_writer_generation)'
		)
		.run();
	await expect(ensureLeaveGuard()).resolves.toBeDefined();
});

it('does not make one request wait on a check another request began, which may end first', async () => {
	const db = env.GROUPS_DB!;
	const seen: string[] = [];
	const prepare = db.prepare.bind(db);
	db.prepare = ((sql: string) => (
		seen.push(sql.trim().split(/\s+/).slice(0, 2).join(' ')),
		prepare(sql)
	)) as never;
	const together = () => inRequest(() => Promise.all([ensureLeaveGuard(), ensureLeaveGuard()]));
	await Promise.all([together(), together()]);
	// Each request checked for itself, once, however many of its reads asked.
	expect(seen.filter((sql) => sql === 'SELECT 1')).toHaveLength(2);
});

const operations = async () =>
	(
		await env
			.GROUPS_DB!.prepare('SELECT operation FROM rsvp_group_leaves ORDER BY started')
			.all<{ operation: string }>()
	).results.map((row) => row.operation);

it('clears an earlier unconfirmed leave once a later one is settled', async () => {
	const unanswered = await guardLeave('did:plc:group', 'did:plc:alice');
	await unanswered('unconfirmed');
	const elsewhere = await guardLeave('did:plc:other', 'did:plc:alice');
	await elsewhere('unconfirmed');
	expect(await leavePending('did:plc:group', 'did:plc:alice')).toBe(true);
	const release = await guardLeave('did:plc:group', 'did:plc:alice');
	await release('settled');
	expect(await leavePending('did:plc:group', 'did:plc:alice')).toBe(false);
	expect(await leavePending('did:plc:other', 'did:plc:alice')).toBe(true);
});

it('keeps a guard another leave still running holds, unless it is too old to be running', async () => {
	const now = vi.spyOn(Date, 'now');
	now.mockReturnValue(1_000_000);
	await guardLeave('did:plc:group', 'did:plc:alice'); // a request that died without marking it
	now.mockReturnValue(1_000_000 + 20 * 60_000);
	await guardLeave('did:plc:group', 'did:plc:alice'); // still waiting on the host
	const release = await guardLeave('did:plc:group', 'did:plc:alice');
	now.mockReturnValue(1_000_000 + 21 * 60_000);
	await guardLeave('did:plc:group', 'did:plc:alice'); // started later
	now.mockRestore();
	expect(await operations()).toHaveLength(4);
	await release('settled');
	expect(await operations()).toHaveLength(2);
});

it('clears only its own guard when the host refused the leave', async () => {
	await guardLeave('did:plc:group', 'did:plc:alice');
	const release = await guardLeave('did:plc:group', 'did:plc:alice');
	await release();
	expect(await operations()).toHaveLength(1);
});
