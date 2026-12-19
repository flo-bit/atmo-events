import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';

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

import { forgetGroups, groups, publicNamesNetwork } from './groups';

/** How @atmo-dev/groups says a server is no group host this site asks. */
const NOT_A_GROUP_HOST = { name: 'GroupsError', kind: 'not-a-group-host' };

const HOST = 'https://host.example';

const described = (body: Record<string, unknown>) =>
	mocks.networkFetch.mockImplementation(async () => Response.json(body));

beforeEach(() => {
	vi.resetAllMocks();
	mocks.isolated = false;
	forgetGroups();
	Object.assign(env, { GROUP_HOST_URL: 'https://host.example/' });
	Reflect.deleteProperty(env, 'GROUP_HOSTS_BLOCKED');
});

describe('the network for lookups a visitor can start', () => {
	it('rejects a document for another DID before using its PDS or verification key', async () => {
		mocks.resolveDid.mockResolvedValue({ id: 'did:plc:other' });
		await expect(groups().identity.resolveDid('did:plc:writer')).rejects.toThrow(
			'DID document belongs to another account'
		);
	});

	beforeEach(() => {
		mocks.networkFetch.mockImplementation(async () => new Response('ok'));
	});

	it.each([
		'https://10.0.0.1/.well-known/did.json',
		'https://[::1]/.well-known/did.json',
		'https://localhost/.well-known/atproto-did',
		'https://internal/.well-known/did.json',
		'https://name.localhost/.well-known/did.json'
	])('sends nothing to %s', async (address) => {
		await expect(publicNamesNetwork().fetch(address)).rejects.toThrow('is not looked up');
		expect(mocks.networkFetch).not.toHaveBeenCalled();
	});

	it('sends to a public name, at its own port too', async () => {
		const network = publicNamesNetwork();
		await network.fetch('https://group.example/.well-known/did.json');
		await network.fetch(new Request('https://group.example:8443/.well-known/did.json'));
		expect(mocks.networkFetch).toHaveBeenCalledTimes(2);
	});

	it('sends anywhere on an isolated network, which names its own origins', async () => {
		mocks.isolated = true;
		await publicNamesNetwork().fetch('http://localhost:2583/.well-known/did.json');
		expect(mocks.networkFetch).toHaveBeenCalledTimes(1);
	});
});

describe('a group host, as this site checks it', () => {
	it('keeps a host it checked between calls, so a page does not ask it again', async () => {
		described({ did: 'did:web:host.example' });
		expect(await groups().hostInfo(HOST)).toEqual({ origin: HOST, did: 'did:web:host.example' });
		expect(await groups().hostInfo(HOST)).toEqual({ origin: HOST, did: 'did:web:host.example' });
		expect(mocks.networkFetch).toHaveBeenCalledOnce();
		expect(String(mocks.networkFetch.mock.calls[0][0])).toBe(
			'https://host.example/xrpc/com.atproto.server.describeServer'
		);
	});

	it("looks the host's DID up on this deployment's network", async () => {
		described({ did: 'did:plc:host' });
		mocks.resolveDid.mockResolvedValue({
			id: 'did:plc:host',
			service: [{ id: '#atgrp', type: 'AtgrpHost', serviceEndpoint: 'https://other.example/' }]
		});
		expect((await groups().hostInfo('https://other.example')).did).toBe('did:plc:host');
		expect(mocks.resolveDid.mock.calls[0][0]).toBe('did:plc:host');
	});

	it('takes the did:web of the configured address with a port, its colon encoded', async () => {
		Object.assign(env, { GROUP_HOST_URL: 'https://Host.Example:8443' });
		described({ did: 'did:web:host.example%3A8443' });
		expect((await groups().hostInfo('https://host.example:8443')).did).toBe(
			'did:web:host.example%3A8443'
		);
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
		expect(groups().allowedOrigin(address)).toBeNull();
		await expect(groups().hostInfo(address)).rejects.toMatchObject(NOT_A_GROUP_HOST);
		expect(mocks.networkFetch).not.toHaveBeenCalled();
		expect(mocks.resolveDid).not.toHaveBeenCalled();
	});

	it('takes an https address at its default port, as its origin', () => {
		expect(groups().allowedOrigin('https://Other.Example/some/path')).toBe('https://other.example');
		expect(groups().allowedOrigin('https://other.example:443/')).toBe('https://other.example');
		expect(groups().allowedOrigin(null)).toBeNull();
	});

	it('takes plain http only for the host the site names, on an isolated network too', () => {
		mocks.isolated = true;
		expect(groups().allowedOrigin('http://other.example')).toBeNull();
		Object.assign(env, { GROUP_HOST_URL: 'http://localhost:2584' });
		expect(groups().allowedOrigin('http://localhost:2584/')).toBe('http://localhost:2584');
	});

	it('takes the host the site names, as it is named, port and all', () => {
		Object.assign(env, { GROUP_HOST_URL: 'https://host.example:8443' });
		expect(groups().allowedOrigin('https://host.example:8443/')).toBe('https://host.example:8443');
		expect(groups().allowedOrigin('https://me@host.example:8443/')).toBeNull();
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
			expect(groups().allowedOrigin(address), address).toBeNull();
			await expect(groups().hostInfo(address)).rejects.toMatchObject(NOT_A_GROUP_HOST);
		}
		expect(groups().allowedOrigin('https://good.example')).toBe('https://good.example');
		expect(mocks.networkFetch).not.toHaveBeenCalled();
	});
});
