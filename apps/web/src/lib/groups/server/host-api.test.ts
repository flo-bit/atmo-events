import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env, waitUntil } from 'cloudflare:workers';

const mocks = vi.hoisted(() => ({
	networkFetch: vi.fn<typeof fetch>(),
	resolveDid: vi.fn(),
	isolated: false
}));
vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({
		fetch: (input: RequestInfo | URL, init?: RequestInit) => mocks.networkFetch(input, init),
		get isolated() {
			return mocks.isolated;
		},
		assertUrl: () => {},
		identity: { didDocumentResolver: { resolve: mocks.resolveDid } }
	})
}));

import { forgetGroups } from './groups';
import {
	allowedHostOrigin,
	groupHostCheck,
	groupHostInfo,
	HOST_CHECK_WAIT_MS,
	newGroupUrl
} from './host-api';

/** How @atmo-dev/groups says a server is no group host this site asks. */
const NOT_A_GROUP_HOST = { name: 'GroupsError', kind: 'not-a-group-host' };

const HOST = 'https://host.example';

const described = (body: Record<string, unknown>) =>
	mocks.networkFetch.mockImplementation(async () => Response.json(body));

/** A DID document that names `endpoint` as the DID's group host service. */
const documentNaming = (did: string, endpoint: string, id = '#atgrp') => ({
	id: did,
	service: [
		{
			id: '#atproto_pds',
			type: 'AtprotoPersonalDataServer',
			serviceEndpoint: 'https://pds.example'
		},
		{ id, type: 'AtgrpHost', serviceEndpoint: endpoint }
	]
});

beforeEach(() => {
	vi.resetAllMocks();
	vi.useRealTimers();
	mocks.isolated = false;
	forgetGroups();
	Object.assign(env, { GROUP_HOST_URL: 'https://host.example/' });
	Reflect.deleteProperty(env, 'GROUP_HOSTS_BLOCKED');
});

describe('a group host, as it describes itself', () => {
	it("takes the host's DID from describeServer at that origin, and asks once", async () => {
		described({ did: 'did:web:host.example', inviteCodeRequired: true });
		const expected = { origin: HOST, did: 'did:web:host.example' };
		expect(await groupHostInfo(HOST)).toEqual(expected);
		expect(await groupHostInfo(HOST)).toEqual(expected);
		expect(mocks.networkFetch).toHaveBeenCalledOnce();
		expect(String(mocks.networkFetch.mock.calls[0][0])).toBe(
			'https://host.example/xrpc/com.atproto.server.describeServer'
		);
	});

	it('asks each host for itself, whichever host the site names', async () => {
		described({ did: 'did:web:host.example' });
		await groupHostInfo(HOST);
		described({ did: 'did:web:other.example' });
		mocks.resolveDid.mockResolvedValue(
			documentNaming('did:web:other.example', 'https://other.example')
		);
		expect(await groupHostInfo('https://other.example')).toEqual({
			origin: 'https://other.example',
			did: 'did:web:other.example'
		});
		expect(mocks.networkFetch).toHaveBeenCalledTimes(2);
		// The first is still kept.
		expect((await groupHostInfo(HOST)).did).toBe('did:web:host.example');
		expect(mocks.networkFetch).toHaveBeenCalledTimes(2);
	});

	it('needs no domain for groups', async () => {
		described({ did: 'did:web:other.example', availableUserDomains: [] });
		mocks.resolveDid.mockResolvedValue(
			documentNaming('did:web:other.example', 'https://other.example')
		);
		expect((await groupHostInfo('https://other.example')).did).toBe('did:web:other.example');
	});

	it.each([
		['no document', null],
		[
			'a document naming it only as a PDS',
			documentNaming('did:web:pds.example', 'https://pds.example', '#atproto_pds')
		]
	])('refuses an ordinary server that names its own did:web, with %s', async (_why, doc) => {
		described({ did: 'did:web:pds.example' });
		if (doc) mocks.resolveDid.mockResolvedValue(doc);
		else mocks.resolveDid.mockRejectedValue(new Error('not found'));
		await expect(groupHostInfo('https://pds.example')).rejects.toMatchObject(NOT_A_GROUP_HOST);
		expect(mocks.resolveDid.mock.calls[0][0]).toBe('did:web:pds.example');
	});

	it('throws for an answer with no DID', async () => {
		described({ availableUserDomains: ['.groups.example'] });
		await expect(groupHostInfo(HOST)).rejects.toMatchObject(NOT_A_GROUP_HOST);
	});

	it("takes a DID whose document names an #atgrp service at the host's own origin", async () => {
		described({ did: 'did:plc:host' });
		mocks.resolveDid.mockResolvedValue(documentNaming('did:plc:host', 'https://other.example/'));
		expect(await groupHostInfo('https://other.example')).toEqual({
			origin: 'https://other.example',
			did: 'did:plc:host'
		});
		expect(mocks.resolveDid.mock.calls[0][0]).toBe('did:plc:host');
	});

	it('takes the service by its full id too', async () => {
		described({ did: 'did:plc:host' });
		mocks.resolveDid.mockResolvedValue(
			documentNaming('did:plc:host', 'https://other.example', 'did:plc:host#atgrp')
		);
		expect((await groupHostInfo('https://other.example')).did).toBe('did:plc:host');
	});

	it.each([
		[
			'another host',
			'did:web:honest.example',
			documentNaming('did:web:honest.example', 'https://honest.example')
		],
		[
			'a DID whose #atgrp service is elsewhere',
			'did:plc:h',
			documentNaming('did:plc:h', 'https://honest.example')
		],
		[
			'a DID whose document names it only as a PDS',
			'did:plc:h',
			documentNaming('did:plc:h', 'https://other.example', '#atproto_pds')
		],
		['a DID with no document', 'did:plc:h', null]
	])('refuses a host that names %s as its DID', async (_why, did, doc) => {
		described({ did });
		if (doc) mocks.resolveDid.mockResolvedValue(doc);
		else mocks.resolveDid.mockRejectedValue(new Error('not found'));
		await expect(groupHostInfo('https://other.example')).rejects.toMatchObject(NOT_A_GROUP_HOST);
	});

	it.each([
		['a did:web at an IP address', 'did:web:127.0.0.1'],
		['a did:web at localhost', 'did:web:localhost'],
		['a DID method other than plc or web', 'did:key:z6Mk']
	])('refuses, with no lookup, a host that names %s', async (_why, did) => {
		described({ did });
		await expect(groupHostInfo('https://other.example')).rejects.toMatchObject(NOT_A_GROUP_HOST);
		expect(mocks.resolveDid).not.toHaveBeenCalled();
	});

	it('takes the did:web of the configured address with a port, its colon encoded', async () => {
		Object.assign(env, { GROUP_HOST_URL: 'https://Host.Example:8443' });
		described({ did: 'did:web:host.example%3A8443' });
		expect((await groupHostInfo('https://host.example:8443')).did).toBe(
			'did:web:host.example%3A8443'
		);
	});

	it('remembers a failure for a minute, so a host that is down costs one wait', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		mocks.networkFetch.mockImplementation(async () => new Response('down', { status: 502 }));
		await expect(groupHostInfo(HOST)).rejects.toMatchObject({ status: 502 });
		// Down, not a server that is no group host.
		await expect(groupHostInfo(HOST)).rejects.toMatchObject({ kind: 'unavailable' });
		expect(mocks.networkFetch).toHaveBeenCalledOnce();
		described({ did: 'did:web:host.example' });
		vi.advanceTimersByTime(61_000);
		expect((await groupHostInfo(HOST)).did).toBe('did:web:host.example');
		expect(mocks.networkFetch).toHaveBeenCalledTimes(2);
	});

	it('asks again after ten minutes', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		described({ did: 'did:web:host.example' });
		await groupHostInfo(HOST);
		vi.advanceTimersByTime(9 * 60_000);
		await groupHostInfo(HOST);
		expect(mocks.networkFetch).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(2 * 60_000);
		await groupHostInfo(HOST);
		expect(mocks.networkFetch).toHaveBeenCalledTimes(2);
	});
});

describe('which hosts are asked at all', () => {
	it.each([
		['plain http', 'http://other.example'],
		['an IPv4 address', 'https://127.0.0.1'],
		['an IPv4 address written as a number', 'https://2130706433'],
		['an IPv6 address', 'https://[::1]'],
		['localhost', 'https://localhost'],
		['a name under localhost', 'https://app.localhost'],
		['a name with no dot', 'https://intranet'],
		['a port that is not the default', 'https://other.example:8443'],
		['a user name', 'https://me@other.example'],
		['a password', 'https://me:secret@other.example'],
		['another scheme', 'ftp://other.example'],
		['no address', 'not a url']
	])('refuses %s, before any request', async (_why, address) => {
		expect(allowedHostOrigin(address)).toBeNull();
		await expect(groupHostInfo(address)).rejects.toMatchObject(NOT_A_GROUP_HOST);
		expect(mocks.networkFetch).not.toHaveBeenCalled();
		expect(mocks.resolveDid).not.toHaveBeenCalled();
	});

	it('takes an https address at its default port, as its origin', () => {
		expect(allowedHostOrigin('https://Other.Example/some/path')).toBe('https://other.example');
		expect(allowedHostOrigin('https://other.example:443/')).toBe('https://other.example');
		expect(allowedHostOrigin(null)).toBeNull();
	});

	it('takes plain http only for the host the site names, on an isolated network too', () => {
		mocks.isolated = true;
		expect(allowedHostOrigin('http://other.example')).toBeNull();
		Object.assign(env, { GROUP_HOST_URL: 'http://localhost:2584' });
		expect(allowedHostOrigin('http://localhost:2584/')).toBe('http://localhost:2584');
	});

	it('takes the host the site names, as it is named, port and all', () => {
		Object.assign(env, { GROUP_HOST_URL: 'https://host.example:8443' });
		expect(allowedHostOrigin('https://host.example:8443/')).toBe('https://host.example:8443');
		expect(allowedHostOrigin('https://me@host.example:8443/')).toBeNull();
	});

	it('refuses a blocked origin, before any request, whatever its spelling in the list', async () => {
		Object.assign(env, {
			GROUP_HOSTS_BLOCKED: ' https://Bad.Example/ ,\nworse.example  https://host.example'
		});
		for (const address of [
			'https://bad.example',
			'https://bad.example/xrpc',
			'https://worse.example',
			'https://host.example'
		]) {
			expect(allowedHostOrigin(address), address).toBeNull();
			await expect(groupHostInfo(address)).rejects.toMatchObject(NOT_A_GROUP_HOST);
		}
		expect(allowedHostOrigin('https://good.example')).toBe('https://good.example');
		expect(mocks.networkFetch).not.toHaveBeenCalled();
	});
});

describe("the group host's page for making a group", () => {
	it("is its console's page at its own address, from the setting alone, with no call to it", () => {
		expect(newGroupUrl()).toBe('https://host.example/new');
		Object.assign(env, { GROUP_HOST_URL: 'https://host.example:8443/some/path?x=1' });
		expect(newGroupUrl()).toBe('https://host.example:8443/new');
		expect(mocks.networkFetch).not.toHaveBeenCalled();
	});

	it('is none with groups off', () => {
		Object.assign(env, { GROUP_HOST_URL: ' ' });
		expect(newGroupUrl()).toBeNull();
	});
});

describe('a group host, checked for a page', () => {
	it('is a host once it passed, and no host for an ordinary server', async () => {
		mocks.networkFetch.mockImplementation(async (input) =>
			Response.json({ did: `did:web:${new URL(String(input)).host}` })
		);
		mocks.resolveDid.mockImplementation(async (did: string) =>
			did === 'did:web:other.example'
				? documentNaming(did, 'https://other.example')
				: documentNaming(did, `https://${did.slice('did:web:'.length)}`, '#atproto_pds')
		);
		expect(await groupHostCheck('https://other.example')).toBe('host');
		expect(await groupHostCheck('https://pds.example')).toBe('not-a-host');
	});

	it('is not known when the host fails, or answers late, and the late answer is kept', async () => {
		vi.useFakeTimers();
		mocks.networkFetch.mockImplementation(async () => new Response('down', { status: 502 }));
		expect(await groupHostCheck(HOST)).toBe('unknown');
		forgetGroups();
		let answer!: (r: Response) => void;
		mocks.networkFetch.mockReturnValue(new Promise((resolve) => (answer = resolve)));
		const check = groupHostCheck(HOST);
		await vi.advanceTimersByTimeAsync(HOST_CHECK_WAIT_MS);
		expect(await check).toBe('unknown');
		expect(waitUntil).toHaveBeenCalled();
		answer(Response.json({ did: 'did:web:host.example' }));
		await vi.mocked(waitUntil).mock.calls[0][0];
		expect(await groupHostCheck(HOST)).toBe('host');
		expect(mocks.networkFetch).toHaveBeenCalledTimes(2);
	});
});
