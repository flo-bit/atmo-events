import { afterEach, expect, it, vi } from 'vitest';
import { GET } from '../../routes/api/tile-blob/+server';
import { tileFetch } from './tile-fetch';

const network = vi.hoisted(() => ({ fetch: vi.fn(), assertUrl: vi.fn(), isolated: false }));
vi.mock('../atproto/network', () => ({
	atprotoNetwork: () => network,
	serviceUrl: () => 'https://plc.directory'
}));
const shard = 'stropharia.us-west';
const did = 'did:plc:b63bmauox6z5rbibwrhxrdnw';
const cid = 'bafkreifhvvprtvw2njqszdg4ycutsdr7wnbpaaypgygzpl3cud5evte5ta';
const pds = `https://${shard}.host.bsky.network/xrpc/com.atproto.sync.getBlob?${new URLSearchParams({ did, cid })}`;
const resolver = `/api/tile-blob?${new URLSearchParams({ did, cid, shard })}`;
const signed = `https://stropharia-us-west-host-bsky-network-public.8443bac20f1f475b04c034a0d98c7ed9.r2.cloudflarestorage.com/blocks/${encodeURIComponent(did)}/${cid}?X-Amz-Signature=fixture`;
const anonymous = { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' };
const send = vi.fn();
const signal = new AbortController().signal;
const init = { signal, headers: { authorization: 'secret', cookie: 'private' } };
async function resolve(path = resolver, marker = '1', headers: Record<string, string> = {}) {
	const url = new URL(path, 'https://atmo.rsvp');
	const request = new Request(url, { headers: { ...headers, 'X-Tile-Blob': marker } });
	const answer = await GET({ url, request } as Parameters<typeof GET>[0]);
	expect(answer.headers.get('cache-control')).toBe('private, no-store');
	return answer;
}
afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.resetAllMocks();
	network.isolated = false;
});

it('resolves only the header, then streams anonymous bytes to the loader under its signal', async () => {
	const cancel = vi.fn();
	network.fetch.mockResolvedValue(
		new Response(new ReadableStream({ cancel }), { status: 307, headers: { location: signed } })
	);
	const bytes = new Response('asset');
	vi.stubGlobal(
		'fetch',
		send
			.mockImplementationOnce(() => resolve(resolver, '1', init.headers))
			.mockResolvedValueOnce(bytes)
	);
	expect(await tileFetch(pds, init)).toBe(bytes);
	expect(cancel).toHaveBeenCalledOnce();
	expect(network.fetch.mock.calls).toEqual([
		[pds, { ...anonymous, redirect: 'manual', signal: expect.any(AbortSignal) }]
	]);
	const options = { ...anonymous, signal, cache: 'no-store' };
	expect(send.mock.calls).toEqual([
		[resolver, { ...options, mode: 'same-origin', headers: { 'X-Tile-Blob': '1' } }],
		[signed, options]
	]);
});

const pilot = 'did:plc:257wekqxg4hyapkq6k47igmp';

it('allows signed-out playback for the fixed publisher and an enabled creator', async () => {
	vi.stubEnv('VITE_EVENT_TILES', '1');
	vi.stubEnv('VITE_EVENT_TILE_CREATORS', pilot);
	for (const publisher of [did, pilot]) {
		const path = `/api/tile-blob?${new URLSearchParams({ did: publisher, cid, shard })}`;
		const location = signed.replace(encodeURIComponent(did), encodeURIComponent(publisher));
		network.fetch.mockResolvedValueOnce(new Response(null, { status: 307, headers: { location } }));
		const answer = await resolve(path, '1', { 'Sec-Fetch-Site': 'same-origin' });
		expect(answer.status).toBe(200);
		expect(await answer.text()).toBe(location);
	}
	expect(network.fetch).toHaveBeenCalledTimes(2);
});

it('denies unrelated or disabled creators and other publisher shards before any outbound request', async () => {
	vi.stubEnv('VITE_EVENT_TILES', '1');
	vi.stubEnv('VITE_EVENT_TILE_CREATORS', `${pilot},${did}`);
	const path = (author: string) =>
		`/api/tile-blob?${new URLSearchParams({ did: author, cid, shard })}`;
	expect((await resolve(path('did:plc:guestguestguestguestgues'))).status).toBe(403);
	expect((await resolve(resolver.replace(shard, 'other.us-west'))).status).toBe(403);
	vi.stubEnv('VITE_EVENT_TILES', '0');
	expect((await resolve(path(pilot))).status).toBe(403);
	expect(network.fetch).not.toHaveBeenCalled();
});

it.each(['cross-site', 'same-site', 'none', ''])(
	'rejects explicit Sec-Fetch-Site %j before fetching',
	async (site) => {
		expect((await resolve(resolver, '1', { 'Sec-Fetch-Site': site })).status).toBe(403);
		expect(network.fetch).not.toHaveBeenCalled();
	}
);

it('rejects malformed, duplicate or unmarked requests and isolated networks before fetching', async () => {
	for (const path of [
		resolver + '&did=' + did,
		resolver.replace(shard, 'a.us-west.evil'),
		resolver.replace(cid, 'invalid'),
		resolver.replace('plc', 'web')
	]) {
		expect((await resolve(path)).status).toBe(400);
	}
	expect((await resolve(resolver, '')).status).toBe(400);
	network.isolated = true;
	expect((await resolve()).status).toBe(403);
	expect(network.fetch).not.toHaveBeenCalled();
});

it('validates the exact bucket, DID, CID and signed location on both sides', async () => {
	vi.stubGlobal('fetch', send);
	for (const location of [
		signed.replace('stropharia', 'other'),
		signed.replace('com/', 'com.evil/'),
		signed.replace('plc', 'web'),
		signed.replace(cid, cid + 'a'),
		signed + '#fragment',
		signed.split('?')[0]
	]) {
		network.fetch.mockResolvedValueOnce(new Response(null, { status: 307, headers: { location } }));
		const answer = await resolve();
		expect(answer.status).toBe(502);
		expect(await answer.text()).toBe('');
		send.mockResolvedValueOnce(new Response(location));
		await expect(tileFetch(pds)).rejects.toThrow('Unsupported blob location');
	}
	expect(send.mock.calls.every(([url]) => url === resolver)).toBe(true);
	network.fetch.mockResolvedValueOnce(
		new Response(null, { status: 302, headers: { location: signed } })
	);
	expect((await resolve()).status).toBe(502);
});

it('keeps records and other PDS requests direct, anonymous and redirect-free', async () => {
	vi.stubGlobal('fetch', send.mockResolvedValue(new Response()));
	for (const url of [
		pds.replace('sync.getBlob', 'repo.getRecord'),
		pds.replace('network', 'network.example'),
		pds + '&other=1',
		pds.replace('https:', 'http:')
	]) {
		await tileFetch(url, init);
		expect(send).toHaveBeenLastCalledWith(new URL(url), { ...anonymous, signal });
	}
	network.fetch.mockResolvedValueOnce(new Response('direct'));
	send.mockImplementationOnce(() => resolve());
	await tileFetch(pds, init);
	expect(send).toHaveBeenLastCalledWith(pds, { ...anonymous, signal, cache: 'no-store' });
});

it('does not expose provider errors with signed addresses', async () => {
	network.fetch.mockRejectedValueOnce(new Error(signed));
	expect(await (await resolve()).text()).toBe('');
	vi.stubGlobal(
		'fetch',
		send.mockResolvedValueOnce(new Response(signed)).mockRejectedValueOnce(new Error(signed))
	);
	await expect(tileFetch(pds)).rejects.toThrow(/^Could not fetch public blob$/);
});
