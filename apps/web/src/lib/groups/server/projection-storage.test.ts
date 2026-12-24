import { env } from 'cloudflare:workers';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { beforeEach, expect, it } from 'vitest';
import { projection } from '#lib/private-events/server/projection.js';
import { calendarSpaceUri } from '../calendar';
import { groupIndex, directoryIndex } from './projection';
import { ensureLeaveGuard } from './leave-guard';

const group = 'did:plc:gggggggggggggggggggggggg';
const userDid = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const space = calendarSpaceUri(group);

beforeEach(() => {
	const saved = {
		GROUPS: env.GROUPS,
		GROUP_DIRECTORY: env.GROUP_DIRECTORY,
		GROUPS_DB: env.GROUPS_DB,
		SPACES_DB: env.SPACES_DB,
		SPACES_CREDENTIAL_ENCRYPTION_KEY: env.SPACES_CREDENTIAL_ENCRYPTION_KEY
	};
	Object.assign(env, {
		GROUPS_DB: createSqliteDatabase(':memory:'),
		SPACES_DB: createSqliteDatabase(':memory:'),
		SPACES_CREDENTIAL_ENCRYPTION_KEY: 'test'
	});
	return () => {
		Object.assign(env, saved);
	};
});

const groups = () => groupIndex('https://groups.example').read({ group, userDid, space });
const events = () => projection().getAccess({ userDid, space });
const marker = (db: D1Database) =>
	db
		.prepare(
			"SELECT name FROM sqlite_master WHERE type='index' AND name GLOB 'idx_isolated_writer_v5_*'"
		)
		.first<{ name: string }>();

it.each(['DB', 'INVITES_DB', 'OAUTH_DB', 'REPORTS_DB'] as const)(
	'rejects a projection bound to the same object as %s',
	(binding) => {
		Object.assign(env, { [binding]: env.GROUPS_DB });
		expect(groups).toThrow('dedicated database');
		Object.assign(env, { [binding]: env.SPACES_DB });
		expect(events).toThrow('dedicated database');
	}
);

it('rejects a shared database before either projection initializes', () => {
	Object.assign(env, { SPACES_DB: env.GROUPS_DB });
	expect(groups).toThrow('dedicated database');
	expect(events).toThrow('dedicated database');
});

it('initializes separate v5 layouts on cold reads without granting access', async () => {
	expect(await groups()).toMatchObject({ read: false });
	expect(await events()).toMatchObject({ read: false });
	const groupsMarker = await marker(env.GROUPS_DB!);
	const eventsMarker = await marker(env.SPACES_DB!);
	expect(groupsMarker?.name).toBeTruthy();
	expect(eventsMarker?.name).toBeTruthy();
	expect(groupsMarker?.name).not.toBe(eventsMarker?.name);
	const indexes = await env
		.GROUPS_DB!.prepare("SELECT sql FROM sqlite_master WHERE type='index'")
		.all<{ sql: string }>();
	expect(indexes.results.some(({ sql }) => sql?.includes('subject') && sql.includes('uri'))).toBe(
		true
	);
});

it('can unlist the last withdrawal without trusting a host and shares the same v5 database', async () => {
	Object.assign(env, { GROUPS: 'true', GROUP_DIRECTORY: 'true' });
	await ensureLeaveGuard(groupIndex('https://groups.example'));
	await directoryIndex([]).unlistPublic({ group });
	const page = await directoryIndex(['https://groups.example', 'https://other.example']).listPublic(
		{ groups: [group] }
	);
	expect(page.groups).toEqual([]);
});

it('validates storage before adding any application or Groups table', async () => {
	const db = env.GROUPS_DB!;
	await db.prepare('CREATE TABLE spaces_repo_state (visible_writer_generation INTEGER)').run();
	await db
		.prepare(
			'CREATE INDEX idx_isolated_writer_v4_old ON spaces_repo_state(visible_writer_generation)'
		)
		.run();
	await expect(ensureLeaveGuard(groupIndex('https://groups.example'))).rejects.toMatchObject({
		cause: { name: 'SpacesStorageLayoutError' }
	});
	expect(
		await db
			.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name <> 'spaces_repo_state'")
			.first()
	).toBeNull();
});

it.each([
	['GROUPS_DB', groups],
	['SPACES_DB', events]
] as const)('refuses an old layout in %s without upgrading in place', async (binding, read) => {
	const db = env[binding]!;
	await db.prepare('CREATE TABLE spaces_repo_state (visible_writer_generation INTEGER)').run();
	await expect(read()).rejects.toMatchObject({
		code: 'Unavailable',
		cause: { name: 'SpacesStorageLayoutError' }
	});
	expect(await marker(db)).toBeNull();
});
