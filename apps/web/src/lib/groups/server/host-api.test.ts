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

import {
	allowedHostOrigin,
	forgetGroupHostInfo,
	groupHostCheck,
	groupHostInfo,
	HOST_CHECK_WAIT_MS,
	HOST_INFO_ORIGINS_KEPT,
	newGroupUrl,
	NotAGroupHost
} from './host-api';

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
	forgetGroupHostInfo();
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
		vi.spyOn(console, 'error').mockImplementation(() => {});
		described({ did: 'did:web:pds.example' });
		if (doc) mocks.resolveDid.mockResolvedValue(doc);
		else mocks.resolveDid.mockRejectedValue(new Error('not found'));
		await expect(groupHostInfo('https://pds.example')).rejects.toBeInstanceOf(NotAGroupHost);
		expect(mocks.resolveDid).toHaveBeenCalledWith('did:web:pds.example');
	});

	it('throws for an answer with no DID', async () => {
		described({ availableUserDomains: ['.groups.example'] });
		await expect(groupHostInfo(HOST)).rejects.toThrow('names no DID');
	});

	it("takes a DID whose document names an #atgrp service at the host's own origin", async () => {
		described({ did: 'did:plc:host' });
		mocks.resolveDid.mockResolvedValue(documentNaming('did:plc:host', 'https://other.example/'));
		expect(await groupHostInfo('https://other.example')).toEqual({
			origin: 'https://other.example',
			did: 'did:plc:host'
		});
		expect(mocks.resolveDid).toHaveBeenCalledWith('did:plc:host');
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
	])('refuses, and says why, a host that names %s as its DID', async (_why, did, doc) => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		described({ did });
		if (doc) mocks.resolveDid.mockResolvedValue(doc);
		else mocks.resolveDid.mockRejectedValue(new Error('not found'));
		await expect(groupHostInfo('https://other.example')).rejects.toThrow(did);
		await expect(groupHostInfo('https://other.example')).rejects.toBeInstanceOf(NotAGroupHost);
		expect(String(logged.mock.calls[0]?.[0])).toContain(did);
	});

	it.each([
		['a did:web at an IP address', 'did:web:127.0.0.1'],
		['a did:web at localhost', 'did:web:localhost'],
		['a DID method other than plc or web', 'did:key:z6Mk']
	])('refuses, with no lookup, a host that names %s', async (_why, did) => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		described({ did });
		await expect(groupHostInfo('https://other.example')).rejects.toThrow(did);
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
		await expect(groupHostInfo(HOST)).rejects.toThrow(
			'com.atproto.server.describeServer failed: 502'
		);
		await expect(groupHostInfo(HOST)).rejects.toThrow('502');
		// Down, not a server that is no group host.
		await expect(groupHostInfo(HOST)).rejects.not.toBeInstanceOf(NotAGroupHost);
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

	it(`keeps at most ${HOST_INFO_ORIGINS_KEPT} hosts, dropping the oldest`, async () => {
		mocks.networkFetch.mockImplementation(async (input) =>
			Response.json({ did: `did:web:${new URL(String(input)).host}` })
		);
		mocks.resolveDid.mockImplementation(async (did: string) =>
			documentNaming(did, `https://${did.slice('did:web:'.length)}`)
		);
		for (let i = 0; i <= HOST_INFO_ORIGINS_KEPT; i++) await groupHostInfo(`https://h${i}.example`);
		expect(mocks.networkFetch).toHaveBeenCalledTimes(HOST_INFO_ORIGINS_KEPT + 1);
		await groupHostInfo(`https://h${HOST_INFO_ORIGINS_KEPT}.example`);
		expect(mocks.networkFetch).toHaveBeenCalledTimes(HOST_INFO_ORIGINS_KEPT + 1);
		await groupHostInfo('https://h0.example');
		expect(mocks.networkFetch).toHaveBeenCalledTimes(HOST_INFO_ORIGINS_KEPT + 2);
	});

	it('cuts off an answer over 1 MB, and takes nothing from it', async () => {
		const big = JSON.stringify({ did: 'did:web:host.example', pad: 'x'.repeat(1_100_000) });
		mocks.networkFetch.mockImplementation(
			async () =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode(big));
							controller.close();
						}
					}),
					{ headers: { 'content-type': 'application/json' } }
				)
		);
		await expect(groupHostInfo(HOST)).rejects.toThrow('too large');
	});

	it('refuses an answer that says it is over 1 MB without reading it', async () => {
		const cancel = vi.fn();
		mocks.networkFetch.mockImplementation(
			async () =>
				new Response(new ReadableStream({ cancel }), {
					headers: { 'content-length': '2000000' }
				})
		);
		await expect(groupHostInfo(HOST)).rejects.toThrow('too large');
		expect(cancel).toHaveBeenCalled();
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
		await expect(groupHostInfo(address)).rejects.toBeInstanceOf(NotAGroupHost);
		expect(mocks.networkFetch).not.toHaveBeenCalled();
		expect(mocks.resolveDid).not.toHaveBeenCalled();
	});

	it('takes an https address at its default port, as its origin', () => {
		expect(allowedHostOrigin('https://Other.Example/some/path')).toBe('https://other.example');
		expect(allowedHostOrigin('https://other.example:443/')).toBe('https://other.example');
		expect(allowedHostOrigin(null)).toBeNull();
	});

	it('takes plain http only on an isolated network, as other servers are asked', () => {
		mocks.isolated = true;
		expect(allowedHostOrigin('http://other.example')).toBe('http://other.example');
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
			await expect(groupHostInfo(address)).rejects.toThrow('blocked');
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
		vi.spyOn(console, 'error').mockImplementation(() => {});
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
		forgetGroupHostInfo();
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
