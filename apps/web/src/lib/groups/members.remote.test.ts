import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { GroupsError } from '@atmo-dev/groups';
import { memoryKV } from './server/__fixtures__/kv';

const mocks = vi.hoisted(() => ({
	getRequestEvent: vi.fn(),
	callerSession: vi.fn(),
	requestJoin: vi.fn(),
	cancelJoinRequest: vi.fn(),
	leaveGroup: vi.fn(),
	confirmMembership: vi.fn(),
	confirmAdmitted: vi.fn(),
	writeConfirmation: vi.fn(),
	rememberJoinRequest: vi.fn(),
	forgetJoinRequest: vi.fn(),
	forgetCancelledRequest: vi.fn(),
	isMember: vi.fn(),
	resolveGroup: vi.fn()
}));
vi.mock('./server/group', () => ({ resolveGroup: mocks.resolveGroup }));
vi.mock('./server/confirmation', () => ({
	confirmMembership: mocks.confirmMembership,
	confirmAdmitted: mocks.confirmAdmitted,
	writeConfirmation: mocks.writeConfirmation,
	rememberJoinRequest: mocks.rememberJoinRequest,
	forgetJoinRequest: mocks.forgetJoinRequest,
	forgetCancelledRequest: mocks.forgetCancelledRequest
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
				leaveGroup: (group: unknown) => mocks.leaveGroup(caller, group),
				isMember: (group: unknown) => mocks.isMember(caller, group)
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

beforeEach(() => {
	vi.resetAllMocks();
	Object.assign(env, { GROUP_HOST_URL: 'https://host.example' });
	Reflect.deleteProperty(env, 'GROUP_HOSTS_BLOCKED');
	mocks.getRequestEvent.mockReturnValue({ locals: { did: ALICE, session: {} } });
	mocks.callerSession.mockResolvedValue(caller);
	mocks.rememberJoinRequest.mockResolvedValue(undefined);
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

	it('cancels a request and leaves, as the person, forgetting any request made here', async () => {
		mocks.cancelJoinRequest.mockResolvedValue('cancelled');
		expect(await cancelJoin({ groupDid: GROUP })).toEqual({ ok: true, outcome: 'cancelled' });
		expect(mocks.cancelJoinRequest).toHaveBeenCalledWith(caller, HOSTED);
		expect(await leave({ groupDid: GROUP })).toEqual({ ok: true });
		expect(mocks.leaveGroup).toHaveBeenCalledWith(caller, HOSTED);
		expect(mocks.forgetCancelledRequest).toHaveBeenCalledWith(ALICE, GROUP);
		expect(mocks.forgetJoinRequest).toHaveBeenCalledTimes(1);
		expect(mocks.forgetJoinRequest).toHaveBeenCalledWith(ALICE, GROUP);
	});

	it('says a request no longer waiting was admitted, without saving it to their account', async () => {
		mocks.cancelJoinRequest.mockResolvedValue('not-waiting');
		mocks.isMember.mockResolvedValue(true);
		expect(await cancelJoin({ groupDid: GROUP })).toEqual({ ok: true, outcome: 'admitted' });
		expect(mocks.confirmAdmitted).not.toHaveBeenCalled();
		expect(mocks.writeConfirmation).not.toHaveBeenCalled();
		expect(mocks.forgetCancelledRequest).toHaveBeenCalledWith(ALICE, GROUP);
	});

	it('keeps a cancel whose note could not be forgotten, so the next load does not save the membership by it', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const kept =
			await vi.importActual<typeof import('./server/confirmation')>('./server/confirmation');
		const kv = memoryKV();
		kv.delete = async () => {
			throw new Error('KV unavailable');
		};
		Object.assign(env, { OAUTH_STATES: kv });
		const cookies = new Map<string, string>();
		mocks.getRequestEvent.mockReturnValue({
			locals: { did: ALICE, session: {} },
			cookies: {
				get: (name: string) => cookies.get(name),
				set: (name: string, value: string) => cookies.set(name, value),
				delete: (name: string) => cookies.delete(name)
			}
		});
		mocks.forgetJoinRequest.mockImplementation(kept.forgetJoinRequest);
		mocks.forgetCancelledRequest.mockImplementation(kept.forgetCancelledRequest);
		await kept.rememberJoinRequest(ALICE, GROUP);

		mocks.cancelJoinRequest.mockResolvedValue('not-waiting');
		mocks.isMember.mockResolvedValue(true);
		expect(await cancelJoin({ groupDid: GROUP })).toEqual({ ok: true, outcome: 'admitted' });
		// What the group page's load reads before it writes the confirmation (./server/context.ts).
		expect(await kept.joinRequested(ALICE, GROUP)).toBe(false);

		// Asking again here is a request again.
		await kept.rememberJoinRequest(ALICE, GROUP);
		expect(await kept.joinRequested(ALICE, GROUP)).toBe(true);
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
			expect(mocks.confirmAdmitted).not.toHaveBeenCalled();
			expect(mocks.forgetCancelledRequest).toHaveBeenCalledWith(ALICE, GROUP);
		}
	);

	it('writes the confirmation when they join an open group, since joining is their act', async () => {
		mocks.requestJoin.mockResolvedValue({ status: 'admitted' });
		await joinGroup({ groupDid: GROUP });
		expect(mocks.confirmMembership).toHaveBeenCalledWith(caller, HOSTED);
		expect(mocks.rememberJoinRequest).not.toHaveBeenCalled();
	});

	it('notes a request that waits, for the first visit after they are admitted, and writes nothing yet', async () => {
		mocks.requestJoin.mockResolvedValue({ status: 'pending' });
		await joinGroup({ groupDid: GROUP });
		expect(mocks.rememberJoinRequest).toHaveBeenCalledWith(ALICE, GROUP);
		expect(mocks.confirmMembership).not.toHaveBeenCalled();
	});

	it('writes nothing when the host refuses the join', async () => {
		mocks.requestJoin.mockRejectedValue(
			new GroupsError('refused', 'refused', { reason: 'join-closed' })
		);
		await expect(joinGroup({ groupDid: GROUP })).rejects.toMatchObject({ status: 409 });
		expect(mocks.confirmMembership).not.toHaveBeenCalled();
		expect(mocks.rememberJoinRequest).not.toHaveBeenCalled();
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
				mocks.confirmMembership,
				mocks.forgetJoinRequest,
				mocks.forgetCancelledRequest,
				mocks.rememberJoinRequest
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
		expect(mocks.rememberJoinRequest).not.toHaveBeenCalled();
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
		expect(mocks.forgetJoinRequest).not.toHaveBeenCalled();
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
