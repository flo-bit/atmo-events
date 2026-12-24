// Joining and leaving with Contrail's real index and public directory, on a database of the test's
// own that Contrail fills by reading a fake group host: a public group stays listed and found, and a
// leaver's access goes.
import { beforeEach, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { membersSpaceUri, metaSpaceUri } from '@atmo-dev/groups/ids';

const GROUP = 'did:plc:gggggggggggggggggggggggg';
const ALICE = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const HOST = 'https://groups.example';
const network = vi.hoisted(() => ({ fetch: null as unknown as typeof fetch }));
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
vi.mock('#lib/atproto/network.js', async (importActual) => ({
	...(await importActual<object>()),
	atprotoNetwork: () => ({ fetch: network.fetch })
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
import { publicGroupHost } from './server/__fixtures__/public-group-host';

const listed = async (query?: string) =>
	(await directoryIndex([HOST]).listPublic({ query })).groups.map(({ did }) => did);

/** Alice's delegation for a space, unsigned: Contrail reads its claims, and only a real host checks
 *  who signed it. */
const delegation = async (space: string) =>
	`e30.${btoa(JSON.stringify({ iss: ALICE, sub: space }))}.test`;
/** Whether what is stored here lets Alice read a space of the group, without asking the host. */
const aliceReads = async (space: string) =>
	(await groupIndex(HOST).read({ userDid: ALICE, group: GROUP, space, lists: [] })).read;

beforeEach(async () => {
	const saved = { ...env };
	Object.assign(env, {
		GROUPS: 'true',
		GROUP_DIRECTORY: 'true',
		GROUP_HOST_URL: HOST,
		GROUPS_DB: createSqliteDatabase(':memory:'),
		SPACES_CREDENTIAL_ENCRYPTION_KEY: btoa('0'.repeat(32))
	});
	network.fetch = await publicGroupHost(GROUP, HOST, 'Lantern walkers', ALICE);
	// The cron's read of the public group.
	expect(await directoryIndex([HOST]).refreshPublic({ groups: [GROUP] })).toMatchObject({
		listed: [GROUP]
	});
	expect(await listed()).toEqual([GROUP]);
	return () => {
		for (const key of Object.keys(env)) if (!(key in saved)) Reflect.deleteProperty(env, key);
		Object.assign(env, saved);
	};
});

it('keeps a public group listed and found when a member leaves, and drops their access', async () => {
	const spaces = [membersSpaceUri(GROUP), metaSpaceUri(GROUP)];
	for (const space of spaces) {
		await groupIndex(HOST).open({ space, userDid: ALICE, delegation });
		expect(await aliceReads(space)).toBe(true);
	}
	expect(await leave({ groupDid: GROUP })).toEqual({ ok: true, cleared: true });
	expect(await listed()).toEqual([GROUP]);
	expect(await listed('lantern')).toEqual([GROUP]);
	// The fake host still lists her as a member, so only the leave itself can have ended this.
	for (const space of spaces) expect(await aliceReads(space)).toBe(false);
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
