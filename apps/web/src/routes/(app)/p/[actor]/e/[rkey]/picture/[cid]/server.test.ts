import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CODEC_RAW, createSync, toString } from '@atcute/cid';
import { GET } from './+server';

const { resolve, send } = vi.hoisted(() => ({ resolve: vi.fn(), send: vi.fn() }));
vi.mock('@svelte-atproto/oauth/helper', () => ({ getPDS: resolve }));
vi.mock('#lib/spaces/server/other-servers.js', () => ({
	timeLimitedNetwork: () => ({}),
	fetchOtherServer: send
}));
const host = 'did:plc:hosthosthosthosthosthost';
const bytes = new Uint8Array([0x89, 80, 78, 71]);
const cid = toString(createSync(CODEC_RAW, bytes));
const version = 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const collection = 'community.lexicon.calendar.event';
const media = [
	{
		role: 'thumbnail',
		content: { $type: 'blob', ref: { $link: cid }, mimeType: 'image/png', size: bytes.length }
	}
];
const value = { $type: collection, media, poster: { url: 'https://other.invalid/poster' } };
const record = { uri: `at://${host}/${collection}/party`, cid: version, value };
function read(actor = host, held = false) {
	return GET({
		params: { actor, rkey: 'party', cid },
		request: new Request('https://app.test/', {
			headers: { 'x-atmo-event-cid': version, ...(held && { 'if-none-match': `"${cid}"` }) }
		})
	} as never);
}
beforeEach(() => {
	vi.stubEnv('VITE_EVENT_TILES', '1');
	vi.stubEnv('VITE_EVENT_TILE_CREATORS', host);
	resolve.mockResolvedValue('https://event-pds.test');
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetAllMocks();
});
it('reads the current record and hash-matching original anonymously from the event host, never a CDN or poster', async () => {
	send.mockResolvedValueOnce(Response.json(record)).mockResolvedValueOnce(new Response(bytes));
	const response = await read();
	expect(response.status).toBe(200);
	expect(response.headers.get('content-type')).toBe('image/png');
	expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
	expect(resolve).toHaveBeenCalledWith(host, expect.anything());
	expect(
		send.mock.calls.map(([url, options]) => [
			url.origin,
			url.pathname,
			Object.fromEntries(url.searchParams),
			options
		])
	).toEqual([
		[
			'https://event-pds.test',
			'/xrpc/com.atproto.repo.getRecord',
			{ repo: host, collection, rkey: 'party' },
			{ method: 'GET', credentials: 'omit' }
		],
		[
			'https://event-pds.test',
			'/xrpc/com.atproto.sync.getBlob',
			{ did: host, cid },
			{ method: 'GET', credentials: 'omit' }
		]
	]);
});
it('does not fetch an arbitrary actor or a stale, non-cover or private record, even on revalidation', async () => {
	expect((await read('did:plc:b63bmauox6z5rbibwrhxrdnw')).status).toBe(404);
	expect(resolve).not.toHaveBeenCalled();
	for (const patch of [
		{ cid: 'changed' },
		{ uri: record.uri + 'x' },
		{ value: { ...value, visibility: 'private' } },
		{ value: { ...value, media: [{ ...media[0], role: 'other' }] } }
	]) {
		send.mockResolvedValueOnce(Response.json({ ...record, ...patch }));
		expect((await read(host, true)).status).toBe(404);
	}
	send.mockResolvedValueOnce(Response.json(record));
	expect((await read(host, true)).status).toBe(304);
	expect(send).toHaveBeenCalledTimes(5);
});
it('refuses another cited picture when a thumbnail is selected, even if the flyer is listed first', async () => {
	const other = toString(createSync(CODEC_RAW, new Uint8Array([5, 6, 7, 8])));
	const pictures = [
		{ ...media[0], role: 'flyer' },
		{ ...media[0], content: { ...media[0].content, ref: { $link: other } } }
	];
	send.mockResolvedValueOnce(Response.json({ ...record, value: { ...value, media: pictures } }));
	expect((await read()).status).toBe(404);
	expect(send).toHaveBeenCalledOnce();
});
it('rejects redirects, transformed data and too many bytes', async () => {
	for (const response of [
		Response.redirect('https://other.invalid'),
		new Response(new Uint8Array(bytes.length)),
		new Response(new Uint8Array(bytes.length + 1))
	]) {
		send.mockResolvedValueOnce(Response.json(record)).mockResolvedValueOnce(response);
		expect((await read()).status).toBe(404);
	}
	expect(send).toHaveBeenCalledTimes(6);
});
it('never grants the generated default, but grants an unmarked flyer beside it', async () => {
	const other = toString(createSync(CODEC_RAW, new Uint8Array([5, 6, 7, 8])));
	const generated = {
		...media[0],
		atmoGenerated: 'default',
		content: { ...media[0].content, ref: { $link: other } }
	};
	send.mockResolvedValueOnce(
		Response.json({
			...record,
			value: { ...value, media: [{ ...media[0], atmoGenerated: 'default' }] }
		})
	);
	expect((await read()).status).toBe(404);
	expect(send).toHaveBeenCalledOnce();
	send
		.mockResolvedValueOnce(
			Response.json({
				...record,
				value: { ...value, media: [generated, { ...media[0], role: 'flyer' }] }
			})
		)
		.mockResolvedValueOnce(new Response(bytes));
	expect((await read()).status).toBe(200);
});
