import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import type { GroupHostInfo } from './host-api';
import type { XrpcHandle } from './xrpc';

const mocks = vi.hoisted(() => ({
	networkFetch: vi.fn<typeof fetch>(),
	groupHostInfo: vi.fn(),
	withdrawConfirmation: vi.fn()
}));
vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({
		fetch: (input: RequestInfo | URL, init?: RequestInit) => mocks.networkFetch(input, init),
		isolated: false,
		assertUrl: () => {}
	})
}));
vi.mock('./host-api', async (importActual) => ({
	...(await importActual<typeof import('./host-api')>()),
	groupHostInfo: mocks.groupHostInfo
}));
vi.mock('./confirmation', () => ({ withdrawConfirmation: mocks.withdrawConfirmation }));

import {
	actorGroups,
	cancelJoinRequest,
	forgetLackingMethods,
	GroupActionRefused,
	HostLacksMethod,
	hostLacks,
	leaveGroup,
	OwnServerFailed,
	ownJoinRequest,
	requestJoin
} from './host';
import { forgetGroupHostInfo, NotAGroupHost } from './host-api';
import { XrpcError } from './xrpc';

const ALICE = 'did:plc:alice';
const GROUP_DID = 'did:plc:group';
/** A group at the host the site names. */
const GROUP = { did: GROUP_DID, pds: 'https://host.example' };
const HOST: GroupHostInfo = {
	origin: 'https://host.example',
	did: 'did:web:host.example'
};

/** The person's own session at their PDS, which answers getServiceAuth. */
function caller(answer: () => Response = () => Response.json({ token: 'service-jwt' })) {
	const handle = vi.fn<XrpcHandle>(async () => answer());
	return { did: ALICE, scope: 'atproto', handle };
}

/** The group host, answering each call with `answer`. */
function hostAnswers(answer: (url: URL) => Response) {
	mocks.networkFetch.mockImplementation(async (input) => answer(new URL(String(input))));
}

const refusal = (error: string) => () => Response.json({ error }, { status: 400 });

beforeEach(() => {
	vi.resetAllMocks();
	Object.assign(env, { GROUP_HOST_URL: 'https://host.example' });
	Reflect.deleteProperty(env, 'GROUP_HOSTS_BLOCKED');
	forgetGroupHostInfo();
	forgetLackingMethods();
	vi.useRealTimers();
	mocks.groupHostInfo.mockResolvedValue(HOST);
	mocks.withdrawConfirmation.mockResolvedValue(undefined);
});

describe('joining a group', () => {
	it("asks the person's PDS to vouch for them to the host's DID, for requestJoin alone", async () => {
		hostAnswers(() => Response.json({ status: 'admitted', membership: { uri: 'u', cid: 'c' } }));
		const person = caller();
		expect(await requestJoin(person, GROUP, null)).toBe('joined');

		expect(person.handle.mock.calls).toEqual([
			[
				'/xrpc/com.atproto.server.getServiceAuth?aud=did%3Aweb%3Ahost.example&lxm=org.atgrp.requestJoin',
				{ method: 'GET' }
			]
		]);
		const [url, init] = mocks.networkFetch.mock.calls[0];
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
		expect(JSON.parse(String(mocks.networkFetch.mock.calls[0][1]?.body))).toEqual({
			group: GROUP_DID,
			message: 'I knit.'
		});
	});

	it.each([
		['JoinClosed', 'join-closed'],
		['GroupNotFound', 'group-not-found']
	])('reads %s as a refusal to word', async (error, reason) => {
		hostAnswers(refusal(error));
		await expect(requestJoin(caller(), GROUP, null)).rejects.toEqual(
			new GroupActionRefused(reason as never)
		);
	});

	it('reads a PDS that will not vouch for the method as a missing permission', async () => {
		const person = caller(() => Response.json({ error: 'ScopeMissingError' }, { status: 403 }));
		await expect(requestJoin(person, GROUP, null)).rejects.toEqual(
			new GroupActionRefused('no-permission')
		);
		expect(mocks.networkFetch).not.toHaveBeenCalled();
	});

	it.each([
		['a session that no longer refreshes', () => Promise.reject(new Error('token refresh failed'))],
		['their PDS failing', async () => new Response('', { status: 500 })],
		[
			'their PDS refusing the call',
			async () => Response.json({ error: 'InvalidRequest' }, { status: 400 })
		]
	] as const)("names the person's own server, not the host, for %s", async (_why, answer) => {
		const person = { did: ALICE, scope: 'atproto', handle: vi.fn<XrpcHandle>(answer) };
		await expect(requestJoin(person, GROUP, null)).rejects.toBeInstanceOf(OwnServerFailed);
		expect(mocks.networkFetch).not.toHaveBeenCalled();
	});

	it('throws an outage at the host as one, never a refusal', async () => {
		hostAnswers(() => new Response('', { status: 502 }));
		await expect(requestJoin(caller(), GROUP, null)).rejects.toBeInstanceOf(XrpcError);
	});
});

describe('cancelling a request', () => {
	it('withdraws it, and tells a request no longer waiting apart', async () => {
		hostAnswers(() => Response.json({}));
		expect(await cancelJoinRequest(caller(), GROUP)).toBe('cancelled');
		expect(String(mocks.networkFetch.mock.calls[0][0])).toBe(
			'https://host.example/xrpc/org.atgrp.cancelJoinRequest'
		);

		hostAnswers(refusal('JoinRequestNotFound'));
		// Admitted and declined alike, at the host: not waiting, which the caller looks into.
		expect(await cancelJoinRequest(caller(), GROUP)).toBe('not-waiting');
	});
});

describe('leaving a group', () => {
	it('leaves at the host, then withdraws the confirmation', async () => {
		const order: string[] = [];
		mocks.withdrawConfirmation.mockImplementation(async () => order.push('confirmation'));
		hostAnswers((url) => {
			order.push(url.pathname);
			return Response.json({});
		});
		const person = caller();
		await leaveGroup(person, GROUP);
		expect(mocks.withdrawConfirmation).toHaveBeenCalledWith(person, GROUP_DID);
		expect(order).toEqual(['/xrpc/org.atgrp.leaveGroup', 'confirmation']);
		expect(person.handle.mock.calls[0][0]).toContain('lxm=org.atgrp.leaveGroup');
	});

	it("words the host's LastConfigurer, and takes NotAMember as done", async () => {
		hostAnswers(refusal('LastConfigurer'));
		await expect(leaveGroup(caller(), GROUP)).rejects.toEqual(new GroupActionRefused('last-admin'));
		hostAnswers(refusal('NotAMember'));
		await expect(leaveGroup(caller(), GROUP)).resolves.toBeUndefined();
		expect(mocks.withdrawConfirmation).toHaveBeenCalledOnce();
	});

	it('keeps the confirmation of a member whose leave the host refused, or never answered', async () => {
		hostAnswers(refusal('LastConfigurer'));
		await expect(leaveGroup(caller(), GROUP)).rejects.toBeInstanceOf(GroupActionRefused);
		hostAnswers(() => new Response('', { status: 502 }));
		await expect(leaveGroup(caller(), GROUP)).rejects.toThrow();
		expect(mocks.withdrawConfirmation).not.toHaveBeenCalled();
	});
});

describe("the person's own request to join", () => {
	it("asks the host's own getJoinRequest whether it still waits", async () => {
		hostAnswers(() =>
			Response.json({ request: { did: ALICE, createdAt: '2026-11-01T00:00:00Z' } })
		);
		const person = caller();
		expect(await ownJoinRequest(person, GROUP)).toBe(true);
		expect(person.handle.mock.calls[0][0]).toContain('lxm=org.atgrp.internal.getJoinRequest');
		const [url, init] = mocks.networkFetch.mock.calls[0];
		expect(String(url)).toBe(
			'https://host.example/xrpc/org.atgrp.internal.getJoinRequest?group=did%3Aplc%3Agroup'
		);
		expect(init?.method).toBe('GET');
	});

	it('is gone once the host answers with none: decided, or withdrawn', async () => {
		hostAnswers(() => Response.json({}));
		expect(await ownJoinRequest(caller(), GROUP)).toBe(false);
	});
});

describe("the person's groups", () => {
	it("asks the host's own getActorGroups for them, a page at a time", async () => {
		hostAnswers((url) =>
			url.searchParams.get('cursor')
				? Response.json({ groups: [{ did: 'did:plc:two', handle: 'two.groups.example' }] })
				: Response.json({
						groups: [
							{ did: GROUP_DID, handle: 'knit.groups.example', displayName: 'Knitters' },
							{ handle: 'no-did.groups.example' }
						],
						cursor: GROUP_DID
					})
		);
		const person = caller();
		expect(await actorGroups(person, HOST.origin)).toEqual({
			groups: [
				{ did: GROUP_DID, handle: 'knit.groups.example', displayName: 'Knitters' },
				{ did: 'did:plc:two', handle: 'two.groups.example', displayName: null }
			],
			cutOff: false
		});
		expect(person.handle.mock.calls[0][0]).toContain('lxm=org.atgrp.internal.getActorGroups');
		const [url, init] = mocks.networkFetch.mock.calls[0];
		expect(String(url)).toBe(
			'https://host.example/xrpc/org.atgrp.internal.getActorGroups?actor=did%3Aplc%3Aalice&limit=100'
		);
		expect(init?.method).toBe('GET');
		expect(new Headers(init?.headers).get('authorization')).toBe('Bearer service-jwt');
		expect(new URL(String(mocks.networkFetch.mock.calls[1][0])).searchParams.get('cursor')).toBe(
			GROUP_DID
		);
		expect(mocks.groupHostInfo).toHaveBeenCalledWith(HOST.origin);
	});

	it('says so when it stopped with more pages left, and not when the last page it read was the end', async () => {
		let pages = 0;
		hostAnswers(() =>
			Response.json({
				groups: [{ did: `did:plc:g${++pages}`, handle: 'g.example' }],
				cursor: `c${pages}`
			})
		);
		const cut = await actorGroups(caller(), HOST.origin);
		expect(cut.groups).toHaveLength(5);
		expect(cut.cutOff).toBe(true);

		pages = 0;
		hostAnswers(() =>
			Response.json(
				++pages < 5
					? { groups: [{ did: `did:plc:g${pages}`, handle: 'g.example' }], cursor: `c${pages}` }
					: { groups: [{ did: `did:plc:g${pages}`, handle: 'g.example' }] }
			)
		);
		const whole = await actorGroups(caller(), HOST.origin);
		expect(whole.groups).toHaveLength(5);
		expect(whole.cutOff).toBe(false);
	});

	it('says so when the host gives a cursor that repeats', async () => {
		hostAnswers((url) =>
			Response.json({
				groups: [
					{ did: `did:plc:${url.searchParams.get('cursor') ?? 'first'}`, handle: 'g.example' }
				],
				cursor: 'same'
			})
		);
		const listed = await actorGroups(caller(), HOST.origin);
		expect(listed.groups).toHaveLength(2);
		expect(listed.cutOff).toBe(true);
	});

	it('says so when the host gives an empty page with a cursor', async () => {
		hostAnswers((url) =>
			Response.json(
				url.searchParams.get('cursor')
					? { groups: [], cursor: 'c2' }
					: { groups: [{ did: GROUP_DID, handle: 'knit.groups.example' }], cursor: 'c1' }
			)
		);
		const listed = await actorGroups(caller(), HOST.origin);
		expect(listed.groups).toHaveLength(1);
		expect(listed.cutOff).toBe(true);
	});
});

describe("each group's own host", () => {
	const B = { did: 'did:plc:knitb', pds: 'https://b.example/' };
	const B_HOST: GroupHostInfo = { origin: 'https://b.example', did: 'did:plc:hostb' };

	it("goes to the host the group's DID document names, signed for that host's checked DID", async () => {
		mocks.groupHostInfo.mockResolvedValue(B_HOST);
		const person = caller();
		hostAnswers(() => Response.json({ status: 'admitted' }));
		expect(await requestJoin(person, B, null)).toBe('joined');
		hostAnswers(() => Response.json({}));
		await cancelJoinRequest(person, B);
		await leaveGroup(person, B);
		hostAnswers(() => Response.json({ request: null }));
		expect(await ownJoinRequest(person, B)).toBe(false);

		expect(mocks.groupHostInfo.mock.calls.every(([origin]) => origin === B_HOST.origin)).toBe(true);
		for (const [path] of person.handle.mock.calls) {
			expect(new URLSearchParams(String(path).split('?')[1]).get('aud')).toBe('did:plc:hostb');
		}
		const sentTo = mocks.networkFetch.mock.calls.map(([url]) => new URL(String(url)).origin);
		expect(sentTo).toHaveLength(4);
		expect(new Set(sentTo)).toEqual(new Set([B_HOST.origin]));
	});

	it.each([
		['blocked', { GROUP_HOSTS_BLOCKED: 'b.example' }, 'https://b.example'],
		['plain http', {}, 'http://b.example'],
		['an IP address', {}, 'https://10.0.0.5'],
		['localhost', {}, 'https://localhost'],
		['not an address', {}, 'nowhere']
	])('refuses a group whose host is %s, before any request', async (_why, settings, pds) => {
		Object.assign(env, settings);
		const person = caller();
		await expect(requestJoin(person, { did: B.did, pds }, null)).rejects.toBeInstanceOf(
			NotAGroupHost
		);
		await expect(leaveGroup(person, { did: B.did, pds })).rejects.toBeInstanceOf(NotAGroupHost);
		expect(mocks.groupHostInfo).not.toHaveBeenCalled();
		expect(person.handle).not.toHaveBeenCalled();
		expect(mocks.networkFetch).not.toHaveBeenCalled();
	});

	it('asks for no pass at all for a host whose DID fails the check', async () => {
		const actual = await vi.importActual<typeof import('./host-api')>('./host-api');
		mocks.groupHostInfo.mockImplementation(actual.groupHostInfo);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		// It names a DID that is not its own: not the did:web of its origin, nor one whose
		// document could name it.
		hostAnswers(() => Response.json({ did: 'did:key:z6MkHost' }));
		const person = caller();
		await expect(requestJoin(person, B, null)).rejects.toBeInstanceOf(NotAGroupHost);
		expect(person.handle).not.toHaveBeenCalled();
		expect(mocks.networkFetch.mock.calls.map(([url]) => String(url))).toEqual([
			'https://b.example/xrpc/com.atproto.server.describeServer'
		]);
	});

	it('asks for no pass for a host that does not answer', async () => {
		mocks.groupHostInfo.mockRejectedValue(new TypeError('fetch failed'));
		const person = caller();
		await expect(requestJoin(person, B, null)).rejects.toThrow('fetch failed');
		expect(person.handle).not.toHaveBeenCalled();
	});

	it('throws a refusal it has no words for as the XRPC error it is', async () => {
		hostAnswers(() => Response.json({ error: 'MembersFull' }, { status: 400 }));
		await expect(requestJoin(caller(), GROUP, null)).rejects.toEqual(
			new XrpcError('org.atgrp.requestJoin', 400, 'MembersFull')
		);
	});
});

describe("a host without the reference host's own methods", () => {
	it.each([
		['a 501', () => Response.json({ error: 'MethodNotImplemented' }, { status: 501 })],
		['a bare 501', () => new Response('', { status: 501 })],
		[
			'MethodNotImplemented',
			() => Response.json({ error: 'MethodNotImplemented' }, { status: 400 })
		],
		['a plain 404', () => new Response('Not Found', { status: 404 })],
		['XRPCNotSupported', () => Response.json({ error: 'XRPCNotSupported' }, { status: 404 })]
	])('takes %s as a method it lacks, and asks no more for an hour', async (_why, answer) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		hostAnswers(answer);
		const person = caller();
		await expect(actorGroups(person, HOST.origin)).rejects.toBeInstanceOf(HostLacksMethod);
		expect(hostLacks(HOST.origin, 'org.atgrp.internal.getActorGroups')).toBe(true);
		await expect(actorGroups(person, HOST.origin)).rejects.toBeInstanceOf(HostLacksMethod);
		// Not even a pass is asked for again.
		expect(person.handle).toHaveBeenCalledOnce();
		expect(mocks.networkFetch).toHaveBeenCalledOnce();

		vi.advanceTimersByTime(61 * 60 * 1000);
		expect(hostLacks(HOST.origin, 'org.atgrp.internal.getActorGroups')).toBe(false);
		hostAnswers(() => Response.json({ groups: [] }));
		expect(await actorGroups(person, HOST.origin)).toEqual({ groups: [], cutOff: false });
	});

	it('remembers it for that host and that method alone', async () => {
		hostAnswers(() => new Response('', { status: 501 }));
		await expect(ownJoinRequest(caller(), GROUP)).rejects.toBeInstanceOf(HostLacksMethod);
		expect(hostLacks(HOST.origin, 'org.atgrp.internal.getJoinRequest')).toBe(true);
		expect(hostLacks(HOST.origin, 'org.atgrp.internal.getActorGroups')).toBe(false);
		expect(hostLacks('https://b.example', 'org.atgrp.internal.getJoinRequest')).toBe(false);
	});

	it('takes a 404 that names something else, or an outage, as no answer about the method', async () => {
		for (const answer of [
			() => Response.json({ error: 'GroupNotFound' }, { status: 404 }),
			() => new Response('', { status: 502 })
		]) {
			hostAnswers(answer);
			await expect(ownJoinRequest(caller(), GROUP)).rejects.not.toBeInstanceOf(HostLacksMethod);
		}
		expect(hostLacks(HOST.origin, 'org.atgrp.internal.getJoinRequest')).toBe(false);
	});

	it("never takes the spec's own methods as lacking", async () => {
		hostAnswers(() => new Response('', { status: 501 }));
		await expect(requestJoin(caller(), GROUP, null)).rejects.toBeInstanceOf(XrpcError);
		expect(hostLacks(HOST.origin, 'org.atgrp.requestJoin')).toBe(false);
	});
});
