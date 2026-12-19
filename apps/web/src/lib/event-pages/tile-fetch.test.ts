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
async function resolve(path = resolver, marker = '1') {
	const url = new URL(path, 'https://atmo.rsvp');
	const request = new Request(url, { headers: { ...init.headers, 'X-Tile-Blob': marker } });
	const answer = await GET({ url, request } as Parameters<typeof GET>[0]);
	expect(answer.headers.get('cache-control')).toBe('private, no-store');
	return answer;
}
afterEach(() => {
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
	vi.stubGlobal('fetch', send.mockImplementationOnce(() => resolve()).mockResolvedValueOnce(bytes));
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
