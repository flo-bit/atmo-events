import { env } from 'cloudflare:workers';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { createGroupsIndex, type GroupsRuntime } from '@atmo-dev/contrail-groups';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import {
	groupIndex,
	readIndexedCalendar,
	indexedRoles,
	indexedMeta,
	OpenDeferred,
	ROSTER_MAX_AGE_MS
} from './projection';
import { guardLeave as guard } from './leave-guard';
const storage = { ready: async () => {} };
const guardLeave = guard.bind(null, storage);
import { calendarSpaceUri } from '../calendar';
import { GROUP_EVENT_COLLECTION } from '../ids';

// The real index, only watched: what the projection asks of it is what these tests read.
vi.mock('@atmo-dev/contrail-groups', async (importActual) => {
	const actual = await importActual<typeof import('@atmo-dev/contrail-groups')>();
	return { ...actual, createGroupsIndex: vi.fn(actual.createGroupsIndex) };
});

const group = { did: 'did:plc:gggggggggggggggggggggggg', origin: 'https://groups.example' };
const caller = { did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa', scope: 'atproto', handle: vi.fn() };
const space = calendarSpaceUri(group.did);
function fixture() {
	const read = vi.fn().mockResolvedValue({ read: false, reason: 'closed' });
	const open = vi.fn().mockResolvedValue({ read: false, reason: 'refused' });
	const standing = vi.fn();
	const info = vi.fn();
	const index = {
		...storage,
		read,
		open,
		standing,
		info,
		recheck: vi.fn()
	} as unknown as GroupsRuntime;
	const calendar = () =>
		readIndexedCalendar(index, caller, group.did, space, [{ collection: GROUP_EVENT_COLLECTION }]);
	return { read, open, index, standing, info, calendar };
}
describe('the group projection', () => {
	beforeEach(() => {
		const saved = env.GROUPS_DB;
		Object.assign(env, { GROUPS_DB: createSqliteDatabase(':memory:') });
		return () => {
			Object.assign(env, { GROUPS_DB: saved });
		};
	});
	it('does not reopen a calendar or authorize a member during an unresolved leave', async () => {
		const { open, index, calendar } = fixture();
		const release = await guardLeave(group.did, caller.did);
		expect(await calendar()).toBeNull();
		await expect(indexedRoles(index, group, caller)).rejects.toMatchObject({ kind: 'unavailable' });
		await expect(indexedMeta(index, group.did, caller)).rejects.toMatchObject({
			kind: 'unavailable'
		});
		expect(open).not.toHaveBeenCalled();
		await release();
		await calendar();
		expect(open).toHaveBeenCalledTimes(1);
	});
	it('withholds roles and metadata when a leave starts during lookup', async () => {
		const { open, index, standing, info } = fixture();
		open.mockResolvedValue({ read: true, as: caller.did });
		let release: Awaited<ReturnType<typeof guardLeave>> | undefined;
		standing.mockImplementation(async () => {
			release = await guardLeave(group.did, caller.did);
			return { member: true, fresh: true, roles: ['admin'] };
		});
		await expect(indexedRoles(index, group, caller)).rejects.toMatchObject({ kind: 'unavailable' });
		await release?.();
		info.mockImplementation(async () => {
			await guardLeave(group.did, caller.did);
			return { name: 'Private' };
		});
		await expect(indexedMeta(index, group.did, caller)).rejects.toMatchObject({
			kind: 'unavailable'
		});
	});
	it('reopens a cold calendar for the caller and reads again with takedowns', async () => {
		const { open, read, calendar } = fixture();
		const fresh = { read: true, revision: 'fresh' };
		read.mockResolvedValueOnce({ read: false, reason: 'closed' }).mockResolvedValueOnce(fresh);
		open.mockResolvedValue({ read: true, as: caller.did });
		expect(await calendar()).toBe(fresh);
		expect(open).toHaveBeenCalledWith({
			userDid: caller.did,
			space,
			delegation: expect.any(Function)
		});
		expect(read).toHaveBeenCalledTimes(2);
		expect(read).toHaveBeenLastCalledWith(
			expect.objectContaining({
				userDid: caller.did,
				takedowns: true,
				space,
				gate: expect.any(Function),
				also: expect.any(Function)
			})
		);
	});
	it("opens a cold calendar only while the request's share lasts, and a warm one not at all", async () => {
		const { open, read, index } = fixture();
		open.mockResolvedValue({ read: true, as: caller.did });
		const opens = { left: 1 };
		const fresh = { read: true, revision: 'fresh' };
		const withOpens = () =>
			readIndexedCalendar(
				index,
				caller,
				group.did,
				space,
				[{ collection: GROUP_EVENT_COLLECTION }],
				opens
			);
		read.mockResolvedValueOnce({ read: false, reason: 'closed' }).mockResolvedValueOnce(fresh);
		expect(await withOpens()).toBe(fresh);
		expect(opens.left).toBe(0);
		read.mockResolvedValue(fresh);
		expect(await withOpens()).toBe(fresh);
		expect(opens.left).toBe(0);
		read.mockResolvedValue({ read: false, reason: 'closed' });
		await expect(withOpens()).rejects.toBeInstanceOf(OpenDeferred);
		expect(open).toHaveBeenCalledTimes(1);
		expect(opens.left).toBe(-1);
	});
	it('never reads again after a host refusal', async () => {
		const { read, calendar } = fixture();
		expect(await calendar()).toBeNull();
		expect(read).toHaveBeenCalledTimes(1);
	});
	it('stops after one retry when a grant changes during a read', async () => {
		const { read, open, calendar } = fixture();
		open.mockResolvedValue({ read: true, as: caller.did });
		expect(await calendar()).toBeNull();
		expect(read).toHaveBeenCalledTimes(2);
	});
	it('does not reopen an unavailable snapshot', async () => {
		const { open, read, calendar } = fixture();
		read.mockResolvedValue({ read: false, reason: 'unavailable' });
		await expect(calendar()).rejects.toMatchObject({ kind: 'unavailable' });
		expect(open).not.toHaveBeenCalled();
	});
	it('never repairs an atomic veto, even if a separate leave check is clear', async () => {
		const { read, index, open, calendar } = fixture();
		read.mockResolvedValue({ read: false, reason: 'closed', gateRejected: true });
		expect(await calendar()).toBeNull();
		await expect(indexedMeta(index, group.did, caller)).rejects.toMatchObject({
			kind: 'unavailable'
		});
		await expect(indexedRoles(index, group, caller)).rejects.toMatchObject({ kind: 'unavailable' });
		expect(open).not.toHaveBeenCalled();
	});
	it('does not fall through to info or standing when the recovery read is vetoed', async () => {
		const { read, open, index, info, standing } = fixture();
		open.mockResolvedValue({ read: true, as: caller.did });
		for (const recover of [
			() => indexedMeta(index, group.did, caller),
			() => indexedRoles(index, group, caller)
		]) {
			read
				.mockResolvedValueOnce({ read: false, reason: 'closed' })
				.mockResolvedValueOnce({ read: false, reason: 'closed', gateRejected: true });
			await expect(recover()).rejects.toMatchObject({ kind: 'unavailable' });
		}
		expect(standing).not.toHaveBeenCalled();
		expect(info).not.toHaveBeenCalled();
	});
	it('does not release stale roles', async () => {
		const { open, index, standing } = fixture();
		open.mockResolvedValue({ read: true, as: caller.did });
		standing.mockResolvedValue({ member: true, fresh: false, roles: ['admin'] });
		await expect(indexedRoles(index, group, caller)).rejects.toMatchObject({ kind: 'unavailable' });
	});
	it('admits roles and metadata in one read each, with the leave guard in it, and asks the host nothing', async () => {
		const { read, open, index, standing, info } = fixture();
		const view = (standingOf: object, published?: object) => ({
			standing: standingOf,
			target: { published }
		});
		read.mockResolvedValueOnce({
			read: true,
			view: view({ member: true, fresh: true, roles: ['admin'] })
		});
		expect(await indexedRoles(index, group, caller)).toEqual(['admin']);
		expect(read).toHaveBeenLastCalledWith({
			userDid: caller.did,
			group: group.did,
			space: `at:space/${group.did}/org.atgrp.members/self`,
			lists: [],
			gate: expect.any(Function),
			also: expect.any(Function)
		});
		read.mockResolvedValueOnce({
			read: true,
			view: view({ member: false, fresh: true, roles: [] })
		});
		expect(await indexedRoles(index, group, caller)).toBeNull();
		read.mockResolvedValueOnce({
			read: true,
			view: view({ member: true, fresh: false, roles: ['x'] })
		});
		await expect(indexedRoles(index, group, caller)).rejects.toMatchObject({ kind: 'unavailable' });
		const own = (collection: string, value: object) => ({
			records: [
				{ rkey: 'other', did: group.did, value: { displayName: 'wrong' }, collection },
				{ rkey: 'self', did: 'did:plc:someoneelse', value: { displayName: 'wrong' }, collection },
				{ rkey: 'self', did: group.did, value, collection }
			]
		});
		read.mockResolvedValueOnce({
			read: true,
			view: view({}, { policy: { $type: 'org.atgrp.policy', publicRead: true, grants: [] } }),
			lists: [own('org.atgrp.about', { displayName: 'Riders' }), { records: [] }]
		});
		expect(await indexedMeta(index, group.did, caller)).toMatchObject({
			did: group.did,
			name: 'Riders'
		});
		expect(read).toHaveBeenLastCalledWith(
			expect.objectContaining({
				space: `at:space/${group.did}/org.atgrp.meta/self`,
				lists: ['org.atgrp.about', 'org.atgrp.config'].map((collection) => ({
					collection,
					filterIn: {
						values: [`at:space/${group.did}/org.atgrp.meta/self/${group.did}/${collection}/self`]
					},
					limit: 1
				})),
				gate: expect.any(Function)
			})
		);
		expect([open, standing, info].map((fn) => fn.mock.calls.length)).toEqual([0, 0, 0]);
	});
	it('reads again in one snapshot after opening a cold space, instead of the longer standing and info', async () => {
		const { read, open, index, standing, info } = fixture();
		open.mockResolvedValue({ read: true, as: caller.did });
		read
			.mockResolvedValueOnce({ read: false, reason: 'closed' })
			.mockResolvedValueOnce({
				read: true,
				view: { standing: { member: true, fresh: true, roles: ['admin'] }, target: {} }
			})
			.mockResolvedValueOnce({ read: false, reason: 'closed' })
			.mockResolvedValueOnce({
				read: true,
				view: { standing: {}, target: { published: undefined } },
				lists: [{ records: [] }, { records: [] }]
			});
		expect(await indexedRoles(index, group, caller)).toEqual(['admin']);
		expect(await indexedMeta(index, group.did, caller)).toMatchObject({ did: group.did });
		expect(open).toHaveBeenCalledTimes(2);
		expect(read).toHaveBeenCalledTimes(4);
		expect([standing, info].map((fn) => fn.mock.calls.length)).toEqual([0, 0]);
	});
	it('asks the host on missing evidence or for the group itself, not on database failure', async () => {
		const { read, open, index, standing } = fixture();
		open.mockResolvedValue({ read: true, as: caller.did });
		standing.mockResolvedValue({ member: true, fresh: true, roles: ['member'] });
		expect(await indexedRoles(index, group, caller)).toEqual(['member']);
		expect(open).toHaveBeenCalledTimes(1);
		read.mockRejectedValueOnce(new Error('database busy'));
		await expect(indexedRoles(index, group, caller)).rejects.toThrow('database busy');
		expect(open).toHaveBeenCalledTimes(1);
		read.mockClear();
		expect(await indexedRoles(index, group, { ...caller, did: group.did })).toEqual(['member']);
		expect(read).not.toHaveBeenCalled();
	});
	it('uses the identity granted by the host for public metadata', async () => {
		const { open, index, info } = fixture();
		open.mockResolvedValue({ read: true, via: 'public' });
		await indexedMeta(index, group.did, caller);
		expect(info).toHaveBeenCalledWith({ group: group.did, userDid: undefined });
	});
});

describe('a signed-in visitor who is not a member', () => {
	beforeEach(() => {
		const saved = env.GROUPS_DB;
		Object.assign(env, { GROUPS_DB: createSqliteDatabase(':memory:') });
		return () => {
			Object.assign(env, { GROUPS_DB: saved });
		};
	});
	it("reads a public group's meta space as anyone when opening it for them is unavailable", async () => {
		const { open, index, info } = fixture();
		open.mockImplementation(async (input: { userDid?: string }) =>
			input.userDid ? { read: false, reason: 'unavailable' } : { read: true, via: 'public' }
		);
		info.mockResolvedValue({ name: 'Public group' });
		expect(await indexedMeta(index, group.did, caller)).toEqual({ name: 'Public group' });
		expect(info).toHaveBeenCalledWith({ group: group.did, userDid: undefined });
	});
	it('still reports unavailable when the space cannot be read as anyone either', async () => {
		const { open, index } = fixture();
		open.mockResolvedValue({ read: false, reason: 'unavailable' });
		await expect(indexedMeta(index, group.did, caller)).rejects.toMatchObject({
			kind: 'unavailable'
		});
	});
	it('does not read a private group as anyone when the visitor was refused', async () => {
		const { open, index } = fixture();
		open.mockResolvedValue({ read: false, reason: 'refused' });
		expect(await indexedMeta(index, group.did, caller)).toBeNull();
		expect(open).toHaveBeenCalledTimes(1);
	});
});

it.each([{ GROUPS: 'true' }, { GROUP_HOST_URL: 'https://preferred.example' }])(
	'requires dedicated storage under %j even at a different host',
	(settings) => {
		const saved = {
			GROUPS: env.GROUPS,
			GROUP_HOST_URL: env.GROUP_HOST_URL,
			GROUPS_DB: env.GROUPS_DB,
			GROUP_HOSTS_BLOCKED: env.GROUP_HOSTS_BLOCKED
		};
		try {
			Object.assign(env, settings, { GROUPS_DB: undefined });
			expect(() => groupIndex(group.origin)).toThrow('dedicated database');
			Object.assign(env, { GROUP_HOSTS_BLOCKED: group.origin });
			expect(() => groupIndex(group.origin)).toThrow('Blocked group host');
		} finally {
			Object.assign(env, saved);
		}
	}
);

describe('how long a removed member may still read', () => {
	it('lets the index trust a synced roster for a minute, not its default hour', () => {
		const saved = {
			GROUPS: env.GROUPS,
			GROUPS_DB: env.GROUPS_DB,
			SPACES_CREDENTIAL_ENCRYPTION_KEY: env.SPACES_CREDENTIAL_ENCRYPTION_KEY
		};
		try {
			Object.assign(env, {
				GROUPS: 'true',
				GROUPS_DB: createSqliteDatabase(':memory:'),
				SPACES_CREDENTIAL_ENCRYPTION_KEY: 'test'
			});
			groupIndex(group.origin);
			expect(ROSTER_MAX_AGE_MS).toBe(60_000);
			expect(createGroupsIndex).toHaveBeenCalledWith(
				expect.objectContaining({ rosterMaxAgeMs: ROSTER_MAX_AGE_MS })
			);
		} finally {
			Object.assign(env, saved);
		}
	});
});

describe("a person's own server refusing to sign for a group's space", () => {
	const kept = { ...env };
	afterEach(() => {
		for (const key of ['GROUPS', 'GROUPS_DB', 'SPACES_CREDENTIAL_ENCRYPTION_KEY'] as const)
			Object.assign(env, { [key]: kept[key] });
	});
	/** The real index, as `open` asks it for a delegation first thing, over an empty database. */
	function realIndex() {
		Object.assign(env, {
			GROUPS: 'true',
			GROUPS_DB: createSqliteDatabase(':memory:'),
			SPACES_CREDENTIAL_ENCRYPTION_KEY: 'test'
		});
		return groupIndex(group.origin);
	}
	const answering = (status: number, error: string) => ({
		...caller,
		handle: vi.fn(async () => Response.json({ error }, { status }))
	});

	it('treats concealment as unknown, without retrying anonymously', async () => {
		const index = realIndex();
		const open = vi.spyOn(index, 'open');
		await expect(
			indexedMeta(index, group.did, answering(400, 'SpaceNotFound'))
		).rejects.toMatchObject({ kind: 'unavailable' });
		expect(open).toHaveBeenCalledTimes(1);
		await expect(indexedRoles(index, group, answering(400, 'SpaceNotFound'))).rejects.toMatchObject(
			{ kind: 'unavailable' }
		);
	});

	it('still asks for the permission when it is missing', async () => {
		const index = realIndex();
		for (const error of ['ScopeMissingError', 'ScopeMissing']) {
			await expect(indexedMeta(index, group.did, answering(403, error))).rejects.toMatchObject({
				kind: 'reauthorize',
				reason: 'no-permission'
			});
		}
	});
});
