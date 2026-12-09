import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	networkFetch: vi.fn<typeof fetch>(),
	isolated: false
}));
vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({
		fetch: (input: RequestInfo | URL, init?: RequestInit) => mocks.networkFetch(input, init),
		get isolated() {
			return mocks.isolated;
		},
		assertUrl: () => {}
	})
}));

import { publicNamesNetwork } from './groups';

beforeEach(() => {
	vi.resetAllMocks();
	mocks.isolated = false;
	mocks.networkFetch.mockImplementation(async () => new Response('ok'));
});

describe('the network for lookups a visitor can start', () => {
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
