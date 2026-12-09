import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import type { XrpcHandle } from './xrpc';

// The acts themselves are @atmo-dev/groups', which has its own tests. These run it for real over a
// mocked network, and hold this site's side: which group and host it is given, that joining
// leaves the confirmation to the caller, and what its answers become.

const mocks = vi.hoisted(() => ({ networkFetch: vi.fn<typeof fetch>() }));
vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({
		fetch: (input: RequestInfo | URL, init?: RequestInit) => mocks.networkFetch(input, init),
		isolated: false,
		assertUrl: () => {}
	})
}));

import { forgetGroups } from './groups';
import {
	actorGroups,
	cancelJoinRequest,
	hostLacksMethod,
	leaveGroup,
	ownJoinRequest,
	requestJoin
} from './host';

const ALICE = 'did:plc:alice';
const GROUP_DID = 'did:plc:group';
/** A group at the host the site names. */
const GROUP = { did: GROUP_DID, pds: 'https://host.example' };
const DESCRIBE = '/xrpc/com.atproto.server.describeServer';

/** The person's own session at their PDS: it vouches for them, and answers `own` for any other
 *  call. */
function caller(
	vouch: () => Response = () => Response.json({ token: 'service-jwt' }),
	own: () => Response = () => Response.json({})
) {
	const handle = vi.fn<XrpcHandle>(async (pathname) =>
		pathname.startsWith('/xrpc/com.atproto.server.getServiceAuth') ? vouch() : own()
	);
	return { did: ALICE, scope: 'atproto', handle };
}

/** The group host: it describes itself, and answers each other call with `answer`. */
function hostAnswers(answer: (url: URL) => Response) {
	mocks.networkFetch.mockImplementation(async (input) => {
		const url = new URL(String(input));
		return url.pathname === DESCRIBE ? Response.json({ did: 'did:web:host.example' }) : answer(url);
	});
}

/** The calls made to the host, but for the check of it. */
const hostCalls = () =>
	mocks.networkFetch.mock.calls.filter(([input]) => new URL(String(input)).pathname !== DESCRIBE);

const paths = (person: ReturnType<typeof caller>) =>
	person.handle.mock.calls.map(([pathname]) => pathname.split('?')[0]);

const refusal = (error: string) => () => Response.json({ error }, { status: 400 });

beforeEach(() => {
	vi.resetAllMocks();
	Object.assign(env, { GROUP_HOST_URL: 'https://host.example' });
	Reflect.deleteProperty(env, 'GROUP_HOSTS_BLOCKED');
	forgetGroups();
});

describe('joining a group', () => {
	it("asks the person's PDS to vouch for them to the host, for requestJoin alone, and writes no confirmation", async () => {
		hostAnswers(() => Response.json({ status: 'admitted', membership: { uri: 'u', cid: 'c' } }));
		const person = caller();
		expect(await requestJoin(person, GROUP, null)).toBe('joined');

		// The confirmation is the caller's to write, so nothing else goes to their PDS.
		expect(person.handle).toHaveBeenCalledOnce();
		const vouched = new URL(person.handle.mock.calls[0][0], 'https://pds.example');
		expect(vouched.pathname).toBe('/xrpc/com.atproto.server.getServiceAuth');
		expect(vouched.searchParams.get('aud')).toBe('did:web:host.example#atgrp');
		expect(vouched.searchParams.get('lxm')).toBe('org.atgrp.requestJoin');

		const [[url, init]] = hostCalls();
		expect(String(url)).toBe('https://host.example/xrpc/org.atgrp.requestJoin');
		expect(init?.method).toBe('POST');
		expect(new Headers(init?.headers).get('authorization')).toBe('Bearer service-jwt');
		expect(JSON.parse(String(init?.body))).toEqual({ group: GROUP_DID });
	});

	it('sends the message with a request, which waits for the admins', async () => {
		hostAnswers(() =>
			Response.json({ status: 'pending', request: { member: ALICE, createdAt: 'now' } })
		);
		expect(await requestJoin(caller(), GROUP, 'I knit.')).toBe('pending');
		expect(JSON.parse(String(hostCalls()[0][1]?.body))).toEqual({
			group: GROUP_DID,
			message: 'I knit.'
		});
	});

	it.each([
		['JoinClosed', 'join-closed'],
		['GroupNotFound', 'group-not-found']
	])('reads %s as a refusal to word', async (error, reason) => {
		hostAnswers(refusal(error));
		await expect(requestJoin(caller(), GROUP, null)).rejects.toMatchObject({
			kind: 'refused',
			reason,
			source: 'host'
		});
	});

	it('reads a PDS that will not vouch for the method as a missing permission, and asks the host nothing', async () => {
		hostAnswers(() => Response.json({}));
		const person = caller(() => Response.json({ error: 'ScopeMissingError' }, { status: 403 }));
		await expect(requestJoin(person, GROUP, null)).rejects.toMatchObject({
			kind: 'reauthorize',
			reason: 'no-permission',
			source: 'own-server'
		});
		expect(hostCalls()).toEqual([]);
	});

	it.each([
		['one this site does not ask', 'https://10.0.0.7'],
		['a blocked one', 'https://bad.example']
	])('asks nothing of anyone for a group at %s', async (_why, pds) => {
		Object.assign(env, { GROUP_HOSTS_BLOCKED: 'bad.example' });
		const person = caller();
		await expect(requestJoin(person, { did: GROUP_DID, pds }, null)).rejects.toMatchObject({
			kind: 'not-a-group-host'
		});
		expect(person.handle).not.toHaveBeenCalled();
		expect(mocks.networkFetch).not.toHaveBeenCalled();
	});

	it("asks the person's PDS for nothing when the server is no group host", async () => {
		// It names another server's DID as its own.
		mocks.networkFetch.mockImplementation(async () => Response.json({ did: 'did:key:z6Mk' }));
		const person = caller();
		await expect(
			requestJoin(person, { did: GROUP_DID, pds: 'https://other.example' }, null)
		).rejects.toMatchObject({ kind: 'not-a-group-host' });
		expect(person.handle).not.toHaveBeenCalled();
	});
});

describe('a request to join', () => {
	it('is cancelled, or was not waiting', async () => {
		hostAnswers(() => Response.json({}));
		expect(await cancelJoinRequest(caller(), GROUP)).toBe('cancelled');
		hostAnswers(refusal('JoinRequestNotFound'));
		expect(await cancelJoinRequest(caller(), GROUP)).toBe('not-waiting');
	});

	it("is read back by the host's own method: waiting, or not", async () => {
		hostAnswers(() =>
			Response.json({ request: { member: ALICE, createdAt: '2026-01-01T00:00:00.000Z' } })
		);
		expect(await ownJoinRequest(caller(), GROUP)).toBe(true);
		expect(String(hostCalls()[0][0])).toBe(
			`https://host.example/xrpc/org.atgrp.internal.getJoinRequest?group=${encodeURIComponent(GROUP_DID)}`
		);
		hostAnswers(() => Response.json({}));
		expect(await ownJoinRequest(caller(), GROUP)).toBe(false);
	});

	it('is not known at a host without that method', async () => {
		hostAnswers(() => new Response('Not Found', { status: 404 }));
		await expect(ownJoinRequest(caller(), GROUP)).rejects.toMatchObject({ kind: 'unavailable' });
	});
});

describe('leaving a group', () => {
	it("deletes the member's confirmation once the host has taken the leave", async () => {
		hostAnswers(() => Response.json({}));
		const person = caller();
		await leaveGroup(person, GROUP);
		expect(String(hostCalls()[0][0])).toBe('https://host.example/xrpc/org.atgrp.leaveGroup');
		expect(paths(person)).toEqual([
			'/xrpc/com.atproto.server.getServiceAuth',
			'/xrpc/com.atproto.space.deleteRecord'
		]);
		const deleted = JSON.parse(String(person.handle.mock.calls[1][1].body));
		expect(deleted).toMatchObject({
			space: `at:space/${GROUP_DID}/org.atgrp.members/self`,
			repo: ALICE,
			collection: 'org.atgrp.confirmation',
			rkey: 'self'
		});
	});

	it('deletes it too for someone the host no longer counts a member', async () => {
		hostAnswers(refusal('NotAMember'));
		const person = caller();
		await leaveGroup(person, GROUP);
		expect(paths(person)).toContain('/xrpc/com.atproto.space.deleteRecord');
	});

	it("keeps it when the host refuses the leave, as it does the last admin's", async () => {
		hostAnswers(refusal('LastConfigurer'));
		const person = caller();
		await expect(leaveGroup(person, GROUP)).rejects.toMatchObject({
			kind: 'refused',
			reason: 'last-admin'
		});
		expect(paths(person)).toEqual(['/xrpc/com.atproto.server.getServiceAuth']);
	});

	it('still leaves when the confirmation could not be deleted, and says so in the log', async () => {
		const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
		hostAnswers(() => Response.json({}));
		const person = caller(undefined, () => new Response('down', { status: 502 }));
		await expect(leaveGroup(person, GROUP)).resolves.toBeUndefined();
		expect(warned).toHaveBeenCalledOnce();
	});
});

describe('the groups a person is in at a host', () => {
	it("lists them by the host's own method, named only where the host named them", async () => {
		hostAnswers(() =>
			Response.json({
				groups: [
					{ did: 'did:plc:groupa', handle: 'a.host.example', displayName: ' Knitters ' },
					{ did: 'did:plc:groupb', handle: 'b.host.example' },
					{ did: 'did:plc:groupc', handle: 'c.host.example', displayName: '  ' },
					{ handle: 'no-did.host.example' }
				]
			})
		);
		expect(await actorGroups(caller(), 'https://host.example')).toEqual({
			groups: [
				{ did: 'did:plc:groupa', handle: 'a.host.example', displayName: 'Knitters' },
				{ did: 'did:plc:groupb', handle: 'b.host.example', displayName: null },
				{ did: 'did:plc:groupc', handle: 'c.host.example', displayName: null }
			],
			cutOff: false
		});
		const asked = new URL(String(hostCalls()[0][0]));
		expect(asked.pathname).toBe('/xrpc/org.atgrp.internal.getActorGroups');
		expect(asked.searchParams.get('actor')).toBe(ALICE);
	});

	it('says when the host had more than was read', async () => {
		hostAnswers(() =>
			Response.json({
				groups: [{ did: 'did:plc:groupa', handle: 'a.host.example' }],
				cursor: 'same'
			})
		);
		expect((await actorGroups(caller(), 'https://host.example')).cutOff).toBe(true);
	});

	it.each([
		['501 MethodNotImplemented', 501, { error: 'MethodNotImplemented' }, true],
		['a bare 404, as a router without the route sends', 404, null, true],
		['404 XRPCNotSupported', 404, { error: 'XRPCNotSupported' }, true],
		['an outage', 502, { error: 'UpstreamFailure' }, false],
		['a refusal by name', 400, { error: 'InvalidRequest' }, false]
	])(
		'tells a host without the method from one that failed: %s',
		async (_what, status, body, lacks) => {
			hostAnswers(() =>
				body ? Response.json(body, { status }) : new Response('Not Found', { status })
			);
			const failure = await actorGroups(caller(), 'https://host.example').catch((e: unknown) => e);
			expect(failure).toBeInstanceOf(Error);
			expect(hostLacksMethod(failure)).toBe(lacks);
		}
	);

	it('takes no failure of anything but the host as a host without the method', () => {
		expect(hostLacksMethod(new Error('501'))).toBe(false);
		expect(hostLacksMethod(null)).toBe(false);
	});
});
