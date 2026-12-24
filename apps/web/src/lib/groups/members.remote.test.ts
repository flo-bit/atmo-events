import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { GroupsError } from '@atmo-dev/groups';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import {
	ensureLeaveGuard as ensure,
	leaveGate,
	leavePending as pending
} from './server/leave-guard';
const storage = { ready: async () => {} };
const ensureLeaveGuard = () => ensure(storage);
const leavePending = pending.bind(null, storage);

const mocks = vi.hoisted(() => ({
	getRequestEvent: vi.fn(),
	callerSession: vi.fn(),
	requestJoin: vi.fn(),
	cancelJoinRequest: vi.fn(),
	leaveGroup: vi.fn(),
	confirmMembership: vi.fn(),
	writeConfirmation: vi.fn(),
	isMember: vi.fn(),
	resolveGroup: vi.fn(),
	indexChanged: vi.fn(),
	indexRemoved: vi.fn()
}));
vi.mock('./server/group', () => ({ resolveGroup: mocks.resolveGroup }));
vi.mock('./server/confirmation', () => ({
	confirmMembership: mocks.confirmMembership,
	writeConfirmation: mocks.writeConfirmation
}));
vi.mock('$app/server', () => ({
	command: (_schema: unknown, handler: unknown) =>
		Object.assign(handler as object, { __: { type: 'command' } }),
	getRequestEvent: mocks.getRequestEvent
}));
vi.mock('#lib/private-events/server/caller.js', () => ({ callerSession: mocks.callerSession }));
vi.mock('./server/context', () => ({
	GROUP_NOT_FOUND: 'Group not found'
}));
// The person's acts at the group's host, as @atmo-dev/groups makes them, each told who acts.
vi.mock('./server/groups', async (importActual) => {
	const real = await importActual<typeof import('./server/groups')>();
	return {
		...real,
		groups: () => ({
			...real.groups(),
			person: (caller: unknown) => ({
				requestJoin: (group: unknown, options: unknown) =>
					mocks.requestJoin(caller, group, options),
				cancelJoinRequest: (group: unknown) => mocks.cancelJoinRequest(caller, group),
				leaveGroup: (group: unknown) => mocks.leaveGroup(caller, group)
			})
		})
	};
});

import { cancelJoin, confirmMember, joinGroup, leave } from './members.remote';

const GROUP = 'did:plc:group';
const ALICE = 'did:plc:alice';
const caller = { did: ALICE, scope: 'atproto', handle: vi.fn() };
const AT_HOST = { did: GROUP, handle: null, pds: 'https://host.example' };
/** The group as @atmo-dev/groups takes it: at the host it is at, so nothing is looked up. */
const HOSTED = { did: GROUP, origin: 'https://host.example' };
/** What the index is told of a membership that changed: the roster as the group's, and after a leave
 *  the meta space as the leaver's, so the group's public profile is not marked stale. */
const ROSTER = { group: GROUP, space: `at:space/${GROUP}/org.atgrp.members/self` };
const META = { group: GROUP, space: `at:space/${GROUP}/org.atgrp.meta/self`, repo: ALICE };

beforeEach(() => {
	vi.resetAllMocks();
	Object.assign(env, {
		GROUP_HOST_URL: 'https://host.example',
		GROUPS_DB: createSqliteDatabase(':memory:')
	});
	Reflect.deleteProperty(env, 'GROUP_HOSTS_BLOCKED');
	mocks.getRequestEvent.mockReturnValue({ locals: { did: ALICE, session: {} } });
	mocks.callerSession.mockResolvedValue(caller);
	mocks.leaveGroup.mockResolvedValue({ confirmationDeleted: true });
	mocks.resolveGroup.mockResolvedValue(AT_HOST);
});

describe("a person's own membership", () => {
	it('joins as the person, with the message trimmed, and says how it went', async () => {
		mocks.requestJoin.mockResolvedValue({ status: 'pending' });
		expect(await joinGroup({ groupDid: GROUP, message: '  I knit.  ' })).toEqual({
			outcome: 'pending'
		});
		// The confirmation is this site's to write, as `joined` below.
		expect(mocks.requestJoin).toHaveBeenCalledWith(caller, HOSTED, {
			message: 'I knit.',
			confirm: false
		});

		mocks.requestJoin.mockResolvedValue({ status: 'admitted' });
		expect(await joinGroup({ groupDid: GROUP, message: '   ' })).toEqual({ outcome: 'joined' });
		expect(mocks.requestJoin).toHaveBeenLastCalledWith(caller, HOSTED, { confirm: false });
	});

	it('cancels a request and leaves, as the person', async () => {
		mocks.cancelJoinRequest.mockResolvedValue('cancelled');
		expect(await cancelJoin({ groupDid: GROUP })).toEqual({ ok: true, outcome: 'cancelled' });
		expect(mocks.cancelJoinRequest).toHaveBeenCalledWith(caller, HOSTED);
		expect(await leave({ groupDid: GROUP })).toEqual({ ok: true, cleared: true });
		expect(mocks.leaveGroup).toHaveBeenCalledWith(caller, HOSTED);
	});

	it('says a request no longer waiting was admitted, without saving it to their account', async () => {
		mocks.cancelJoinRequest.mockResolvedValue('not-waiting');
		mocks.isMember.mockResolvedValue(true);
		expect(await cancelJoin({ groupDid: GROUP })).toEqual({ ok: true, outcome: 'admitted' });
		expect(mocks.writeConfirmation).not.toHaveBeenCalled();
	});

	it.each([
		['turned down, or withdrawn elsewhere', false, 'not-waiting'],
		['of a membership that could not be read', null, 'unknown']
	] as const)(
		'says a request no longer waiting was %s, and writes nothing',
		async (_why, member, outcome) => {
			vi.spyOn(console, 'warn').mockImplementation(() => {});
			mocks.cancelJoinRequest.mockResolvedValue('not-waiting');
			if (member === null) mocks.isMember.mockRejectedValue(new Error('host down'));
			else mocks.isMember.mockResolvedValue(member);
			expect(await cancelJoin({ groupDid: GROUP })).toEqual({ ok: true, outcome });
			expect(mocks.writeConfirmation).not.toHaveBeenCalled();
		}
	);

	it('writes the confirmation when they join an open group, since joining is their act', async () => {
		mocks.requestJoin.mockResolvedValue({ status: 'admitted' });
		await joinGroup({ groupDid: GROUP });
		expect(mocks.confirmMembership).toHaveBeenCalledWith(caller, HOSTED);
		expect(mocks.indexChanged.mock.calls).toEqual([[ROSTER]]);
	});

	it('still writes the confirmation when the index cannot be told they joined, and logs only the kind', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.requestJoin.mockResolvedValue({ status: 'admitted' });
		mocks.indexChanged.mockRejectedValue(new Error(`${ALICE} ${GROUP}`));
		expect(await joinGroup({ groupDid: GROUP })).toEqual({ outcome: 'joined' });
		expect(mocks.confirmMembership).toHaveBeenCalledWith(caller, HOSTED);
		expect(error).toHaveBeenCalledOnce();
		expect(error.mock.calls.flat().join('')).not.toContain('did:plc');
	});

	it.each(['removed', 'changed'] as const)(
		'keeps a leave guarded when %s fails without replaying it',
		async (failure) => {
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			const update = failure === 'removed' ? mocks.indexRemoved : mocks.indexChanged;
			update.mockRejectedValue(new Error(ALICE));
			expect(await leave({ groupDid: GROUP })).toEqual({ ok: true, cleared: false });
			expect(mocks.leaveGroup).toHaveBeenCalledOnce();
			expect(mocks.indexRemoved).toHaveBeenCalledTimes(failure === 'removed' ? 2 : 1);
			expect(mocks.indexRemoved).toHaveBeenCalledWith({ group: GROUP, userDid: ALICE });
			expect(mocks.indexChanged.mock.calls).toEqual(
				failure === 'removed' ? [[ROSTER], [META]] : [[ROSTER]]
			);
			// A fresh binding to the same storage still sees the guard.
			Object.assign(env, { GROUPS_DB: { ...env.GROUPS_DB } });
			expect(await leavePending(GROUP, ALICE)).toBe(true);
			expect(await leavePending(GROUP, 'did:plc:bob')).toBe(false);
			expect(await leavePending('did:plc:other', ALICE)).toBe(false);
			expect(error).toHaveBeenCalled();
			expect(error.mock.calls.flat().join('')).not.toContain('did:plc');
		}
	);

	it('checks the exact calendar after clearing the leave even if its sync credential was revoked', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.indexChanged
			.mockResolvedValueOnce(undefined)
			.mockResolvedValueOnce(undefined)
			.mockRejectedValueOnce(new Error('revoked'));
		expect(await leave({ groupDid: GROUP })).toEqual({ ok: true, cleared: true });
		expect(mocks.indexChanged.mock.calls).toEqual([
			[ROSTER],
			[META],
			[{ group: GROUP, space: `at:space/${GROUP}/community.lexicon.calendar.collection/self` }]
		]);
		expect(await leavePending(GROUP, ALICE)).toBe(false);
		expect(mocks.leaveGroup).toHaveBeenCalledOnce();
	});

	it('keeps each overlapping leave guarded until its own updates complete', async () => {
		const started = Promise.withResolvers<void>();
		const first = Promise.withResolvers<{ confirmationDeleted: boolean }>();
		mocks.leaveGroup.mockImplementationOnce(() => {
			started.resolve();
			return first.promise;
		});
		const leaving = leave({ groupDid: GROUP });
		await started.promise;
		expect(await leavePending(GROUP, ALICE)).toBe(true);
		await leave({ groupDid: GROUP });
		expect(await leavePending(GROUP, ALICE)).toBe(true);
		first.resolve({ confirmationDeleted: true });
		await leaving;
		expect(await leavePending(GROUP, ALICE)).toBe(false);
	});

	it('vetoes a calendar snapshot for this member alone, even if the read began earlier', async () => {
		const db = await ensureLeaveGuard();
		function snapshot(userDid: string) {
			const { also, gate } = leaveGate(GROUP, userDid);
			const statements = also(db);
			return async () => {
				const rows = await Promise.all(statements.map(async (s) => (await s.all()).results));
				return gate({ also: rows });
			};
		}
		const read = snapshot(ALICE);
		expect(await read()).toBe(true);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.indexRemoved.mockRejectedValue(new Error('database busy'));
		await leave({ groupDid: GROUP });
		expect(await read()).toBe(false);
		expect(await snapshot('did:plc:bob')()).toBe(true);
	});

	it('keeps the guard when the host might have taken the leave', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.leaveGroup.mockRejectedValue(new Error('timeout'));
		await expect(leave({ groupDid: GROUP })).rejects.toMatchObject({
			status: 502,
			body: { message: expect.stringContaining('could not confirm') }
		});
		expect(await leavePending(GROUP, ALICE)).toBe(true);
		expect(mocks.leaveGroup).toHaveBeenCalledOnce();
	});

	it('clears the guard of an unconfirmed leave once a retry is taken by the host', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.leaveGroup.mockRejectedValueOnce(new Error('timeout'));
		await expect(leave({ groupDid: GROUP })).rejects.toMatchObject({ status: 502 });
		expect(await leavePending(GROUP, ALICE)).toBe(true);
		await leave({ groupDid: GROUP });
		expect(await leavePending(GROUP, ALICE)).toBe(false);
	});

	it('does not send a leave when the guard cannot be written', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const db = await ensureLeaveGuard();
		await db.prepare('PRAGMA query_only=ON').run();
		await expect(leave({ groupDid: GROUP })).rejects.toMatchObject({ status: 503 });
		expect(mocks.leaveGroup).not.toHaveBeenCalled();
	});

	it('reports an accepted leave even when the guard cannot be released', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.indexChanged.mockImplementation(() =>
			env.GROUPS_DB!.prepare('PRAGMA query_only=ON').run()
		);
		expect(await leave({ groupDid: GROUP })).toEqual({ ok: true, cleared: false });
		expect(await leavePending(GROUP, ALICE)).toBe(true);
		expect(mocks.leaveGroup).toHaveBeenCalledOnce();
	});

	it('drops their access here on a second try when the first fails, and leaves once', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.indexRemoved.mockRejectedValueOnce(new Error('database busy'));
		expect(await leave({ groupDid: GROUP })).toEqual({ ok: true, cleared: true });
		expect(await leavePending(GROUP, ALICE)).toBe(false);
		expect(mocks.indexRemoved).toHaveBeenCalledTimes(2);
		expect(mocks.leaveGroup).toHaveBeenCalledOnce();
	});

	it('writes nothing for a request that waits', async () => {
		mocks.requestJoin.mockResolvedValue({ status: 'pending' });
		await joinGroup({ groupDid: GROUP });
		expect(mocks.confirmMembership).not.toHaveBeenCalled();
	});

	it('writes nothing when the host refuses the join', async () => {
		mocks.requestJoin.mockRejectedValue(
			new GroupsError('refused', 'refused', { reason: 'join-closed' })
		);
		await expect(joinGroup({ groupDid: GROUP })).rejects.toMatchObject({ status: 409 });
		expect(mocks.confirmMembership).not.toHaveBeenCalled();
	});

	it('confirms a membership on request, only once the host counts them a member', async () => {
		mocks.isMember.mockResolvedValue(true);
		mocks.writeConfirmation.mockResolvedValue('written');
		expect(await confirmMember({ groupDid: GROUP })).toEqual({ ok: true });
		expect(mocks.writeConfirmation).toHaveBeenCalledWith(caller, HOSTED);

		mocks.writeConfirmation.mockClear();
		mocks.isMember.mockResolvedValue(false);
		await expect(confirmMember({ groupDid: GROUP })).rejects.toMatchObject({ status: 409 });
		expect(mocks.writeConfirmation).not.toHaveBeenCalled();
	});

	it("acts in a group at another group host, at that group's own host", async () => {
		mocks.resolveGroup.mockResolvedValue({ did: GROUP, handle: null, pds: 'https://b.example' });
		mocks.requestJoin.mockResolvedValue({ status: 'pending' });
		expect(await joinGroup({ groupDid: GROUP })).toEqual({ outcome: 'pending' });
		const atB = { did: GROUP, origin: 'https://b.example' };
		expect(mocks.requestJoin).toHaveBeenCalledWith(caller, atB, { confirm: false });
		await leave({ groupDid: GROUP });
		expect(mocks.leaveGroup).toHaveBeenCalledWith(caller, atB);
	});

	it.each([
		['is blocked', { GROUP_HOSTS_BLOCKED: 'https://b.example' }, 'https://b.example'],
		['is not https', {}, 'http://b.example'],
		['is an IP address', {}, 'https://192.168.1.4']
	])(
		'does nothing in a group whose host %s, its confirmation included: the same 404',
		async (_why, settings, pds) => {
			Object.assign(env, settings);
			mocks.resolveGroup.mockResolvedValue({ did: GROUP, handle: null, pds });
			for (const act of [
				() => joinGroup({ groupDid: GROUP }),
				() => cancelJoin({ groupDid: GROUP }),
				() => leave({ groupDid: GROUP }),
				() => confirmMember({ groupDid: GROUP })
			]) {
				await expect(act()).rejects.toMatchObject({
					status: 404,
					body: { message: 'Group not found' }
				});
			}
			mocks.resolveGroup.mockResolvedValue(null);
			await expect(leave({ groupDid: GROUP })).rejects.toMatchObject({ status: 404 });
			for (const touched of [
				mocks.requestJoin,
				mocks.cancelJoinRequest,
				mocks.leaveGroup,
				mocks.isMember,
				mocks.writeConfirmation,
				mocks.confirmMembership
			]) {
				expect(touched).not.toHaveBeenCalled();
			}
		}
	);

	it('answers a server that is no group host with a 404 that says so', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.requestJoin.mockRejectedValue(
			new GroupsError('not-a-group-host', 'names did:web:other.example')
		);
		await expect(joinGroup({ groupDid: GROUP })).rejects.toMatchObject({
			status: 404,
			body: { message: expect.stringContaining('not at a group host') }
		});
	});

	it('says plainly that the host refused, for a refusal it has no words for', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		mocks.leaveGroup.mockRejectedValue(
			new GroupsError('refused', 'refused', { status: 400, error: 'MembersOnly' })
		);
		await expect(leave({ groupDid: GROUP })).rejects.toMatchObject({
			status: 409,
			body: { message: "The group's host refused, so nothing changed." }
		});
	});

	it('says a sign-in that cannot write the confirmation needs the permission', async () => {
		mocks.isMember.mockResolvedValue(true);
		mocks.writeConfirmation.mockResolvedValue('skipped');
		await expect(confirmMember({ groupDid: GROUP })).rejects.toMatchObject({ status: 403 });
	});

	it('asks them to allow atmo, not that the host is down, when the membership read refuses the permission', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.isMember.mockRejectedValue(
			new GroupsError('reauthorize', 'refused', {
				reason: 'no-permission',
				source: 'own-server',
				error: 'ScopeMissingError'
			})
		);
		await expect(confirmMember({ groupDid: GROUP })).rejects.toMatchObject({
			status: 403,
			body: { message: expect.stringContaining('Allow atmo') }
		});
		expect(mocks.writeConfirmation).not.toHaveBeenCalled();
	});

	it.each([
		['group-not-found', 404, 'Group not found'],
		['last-admin', 409, "You're the group's only admin"]
	] as const)(
		'says why in plain words when the host refuses: %s',
		async (reason, status, words) => {
			mocks.leaveGroup.mockRejectedValue(new GroupsError('refused', 'refused', { reason }));
			await expect(leave({ groupDid: GROUP })).rejects.toMatchObject({
				status,
				body: { message: expect.stringContaining(words) }
			});
			expect(await leavePending(GROUP, ALICE)).toBe(false);
		}
	);

	it('answers any other failure with a 502 that says nothing of what the host said', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.requestJoin.mockRejectedValue(new Error('the host said something private'));
		await expect(joinGroup({ groupDid: GROUP })).rejects.toMatchObject({
			status: 502,
			body: { message: 'The group host could not be reached. Try again shortly.' }
		});
	});

	it("names the person's own server when it, not the host, failed", async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.cancelJoinRequest.mockRejectedValue(
			new GroupsError('reauthorize', 'not sent', { source: 'own-server' })
		);
		await expect(cancelJoin({ groupDid: GROUP })).rejects.toMatchObject({
			status: 502,
			body: { message: expect.stringContaining('Your own server') }
		});
	});

	it("names the person's own server when saving to their account fails there", async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.isMember.mockResolvedValue(true);
		mocks.writeConfirmation.mockRejectedValue(
			new GroupsError('unavailable', 'their PDS answered 500', {
				source: 'own-server',
				status: 500
			})
		);
		await expect(confirmMember({ groupDid: GROUP })).rejects.toMatchObject({
			status: 502,
			body: {
				message: 'Your own server did not answer for you. Try again shortly, or sign in again.'
			}
		});
	});

	it('needs someone signed in', async () => {
		mocks.callerSession.mockResolvedValue(null);
		await expect(joinGroup({ groupDid: GROUP })).rejects.toMatchObject({ status: 401 });
		expect(mocks.requestJoin).not.toHaveBeenCalled();
	});

	it('is a 404 with groups off, before reading the session', async () => {
		Reflect.deleteProperty(env, 'GROUP_HOST_URL');
		for (const run of [
			() => joinGroup({ groupDid: GROUP }),
			() => cancelJoin({ groupDid: GROUP }),
			() => leave({ groupDid: GROUP }),
			() => confirmMember({ groupDid: GROUP })
		]) {
			await expect(run()).rejects.toMatchObject({ status: 404 });
		}
		expect(mocks.callerSession).not.toHaveBeenCalled();
	});
});
vi.mock('./server/group-reader', () => ({ isMember: mocks.isMember }));
vi.mock('./server/projection', async (importActual) => ({
	...(await importActual<typeof import('./server/projection')>()),
	groupIndex: () => ({ ...storage, changed: mocks.indexChanged, removed: mocks.indexRemoved })
}));
