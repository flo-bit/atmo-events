// Joining and leaving with Contrail's real index and public directory, on a database of the test's
// own: a public group stays listed and found, and a leaver's access goes.
import { beforeEach, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { membersSpaceUri, metaSpaceUri } from '@atmo-dev/groups/ids';

const GROUP = 'did:plc:gggggggggggggggggggggggg';
const ALICE = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const HOST = 'https://groups.example';
const caller = { did: ALICE, scope: 'atproto', handle: vi.fn() };

vi.mock('$app/server', () => ({
	command: (_schema: unknown, handler: unknown) =>
		Object.assign(handler as object, { __: { type: 'command' } }),
	getRequestEvent: () => ({ locals: { did: ALICE, session: {} } })
}));
vi.mock('#lib/private-events/server/caller.js', () => ({ callerSession: async () => caller }));
vi.mock('./server/context', () => ({ GROUP_NOT_FOUND: 'Group not found' }));
vi.mock('./server/group', () => ({
	resolveGroup: async () => ({ did: GROUP, handle: null, pds: HOST })
}));
vi.mock('./server/confirmation', () => ({ confirmMembership: async () => {} }));
// No server of the network answers: what the index then lists is only what it was told.
vi.mock('#lib/atproto/network.js', async (importActual) => ({
	...(await importActual<object>()),
	atprotoNetwork: () => ({ fetch: () => Promise.reject(new TypeError('no network')) })
}));
vi.mock('./server/groups', async (importActual) => {
	const real = await importActual<typeof import('./server/groups')>();
	return {
		...real,
		groups: () => ({
			...real.groups(),
			person: () => ({
				requestJoin: async () => ({ status: 'admitted' }),
				leaveGroup: async () => ({ confirmationDeleted: true })
			})
		})
	};
});

import { joinGroup, leave } from './members.remote';
import { directoryIndex, groupIndex } from './server/projection';

const listed = async (query?: string) =>
	(await directoryIndex([HOST]).listPublic({ query })).groups.map(({ did }) => did);

beforeEach(async () => {
	const saved = { ...env };
	Object.assign(env, {
		GROUPS: 'true',
		GROUP_DIRECTORY: 'true',
		GROUP_HOST_URL: HOST,
		GROUPS_DB: createSqliteDatabase(':memory:'),
		SPACES_CREDENTIAL_ENCRYPTION_KEY: 'test'
	});
	// The public group as the cron's read of it leaves it.
	const db = env.GROUPS_DB!;
	await groupIndex(HOST).ready();
	await listed();
	const read = Date.now() - 1000;
	const meta = metaSpaceUri(GROUP);
	const rows: [string, unknown[]][] = [
		['INSERT INTO groups_hosts (group_did, origin) VALUES (?, ?)', [GROUP, HOST]],
		[
			`INSERT INTO spaces_watches (space_uri, authority_did, space_type, generation, status,
				next_reconcile_at, policy, public_read, created_at, updated_at)
			VALUES (?, ?, 'org.atgrp.meta', 1, 'active', 0, 'authority', 1, ?, ?)`,
			[meta, GROUP, read, read]
		],
		[
			`INSERT INTO spaces_anonymous (space_uri, generation, epoch, policy_cid)
			VALUES (?, 1, 0, 'policy')`,
			[meta]
		],
		[
			`INSERT INTO spaces_direct_grants (space_uri, generation, attempt, epoch, policy_cid)
			VALUES (?, 1, 'read', 0, 'policy')`,
			[meta]
		],
		[
			`INSERT INTO groups_directory (group_did, space_uri, public, name, name_key, search_key,
				join_policy, checked_at, tried_at)
			VALUES (?, ?, 1, 'Lantern walkers', 'lantern walkers', 'lantern walkers', 'open', ?, ?)`,
			[GROUP, meta, read, read]
		]
	];
	for (const [sql, values] of rows)
		await db
			.prepare(sql)
			.bind(...values)
			.run();
	expect(await listed()).toEqual([GROUP]);
	return () => {
		for (const key of Object.keys(env)) if (!(key in saved)) Reflect.deleteProperty(env, key);
		Object.assign(env, saved);
	};
});

it('keeps a public group listed and found when a member leaves, and drops their access', async () => {
	expect(await leave({ groupDid: GROUP })).toEqual({ ok: true, cleared: true });
	expect(await listed()).toEqual([GROUP]);
	expect(await listed('lantern')).toEqual([GROUP]);
	const { results } = await env
		.GROUPS_DB!.prepare('SELECT space_uri FROM spaces_access_revocations WHERE user_did = ?')
		.bind(ALICE)
		.all<{ space_uri: string }>();
	expect(results.map(({ space_uri }) => space_uri)).toEqual(
		expect.arrayContaining([membersSpaceUri(GROUP), metaSpaceUri(GROUP)])
	);
});

it('keeps a public group listed and found when a person joins', async () => {
	expect(await joinGroup({ groupDid: GROUP })).toEqual({ outcome: 'joined' });
	expect(await listed()).toEqual([GROUP]);
	expect(await listed('lantern')).toEqual([GROUP]);
});

it('still drops a group that was withdrawn, and a leave does not bring it back', async () => {
	await directoryIndex([]).unlistPublic({ group: GROUP });
	await leave({ groupDid: GROUP });
	expect(await listed()).toEqual([]);
});
