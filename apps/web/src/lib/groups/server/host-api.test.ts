import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env, waitUntil } from 'cloudflare:workers';

const mocks = vi.hoisted(() => ({
	networkFetch: vi.fn<typeof fetch>(),
	resolveDid: vi.fn()
}));
vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({
		fetch: (input: RequestInfo | URL, init?: RequestInit) => mocks.networkFetch(input, init),
		isolated: false,
		assertUrl: () => {},
		identity: { didDocumentResolver: { resolve: mocks.resolveDid } }
	})
}));

import { forgetGroups } from './groups';
import { groupHostCheck, HOST_CHECK_WAIT_MS, newGroupUrl } from './host-api';

const HOST = 'https://host.example';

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
	forgetGroups();
	Object.assign(env, { GROUP_HOST_URL: 'https://host.example/' });
	Reflect.deleteProperty(env, 'GROUP_HOSTS_BLOCKED');
});

describe("the group host's page for making a group", () => {
	it("is its console's page at its own address, from the setting alone, with no call to it", () => {
		expect(newGroupUrl()).toBe('https://host.example/new');
		Object.assign(env, { GROUP_HOST_URL: 'https://host.example:8443/some/path?x=1' });
		expect(newGroupUrl()).toBe('https://host.example:8443/new');
		expect(mocks.networkFetch).not.toHaveBeenCalled();
	});

	it('does not direct people to a blocked preferred host', () => {
		Object.assign(env, { GROUP_HOSTS_BLOCKED: 'host.example' });
		expect(newGroupUrl()).toBeNull();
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
