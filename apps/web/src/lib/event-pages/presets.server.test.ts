import { afterEach, expect, it, vi } from 'vitest';
import { encode } from '@atcute/cbor';
import { CODEC_DCBOR, create, toString } from '@atcute/cid';
import { currentPreset, listPresets } from './presets.server';
import { presetPublisher, pinned } from './page';

const network = vi.hoisted(() => ({ fetch: vi.fn(), assertUrl: vi.fn(), isolated: false }));
vi.mock('../atproto/network', () => ({
	atprotoNetwork: () => network,
	serviceUrl: () => 'https://plc.directory'
}));
const host = 'did:plc:hosthosthosthosthosthost';
const screenshot = `https://cdn.bsky.app/img/feed_thumbnail/plain/${presetPublisher}/bafkreic54fvmq2nsacntejezc5bt545pz4ilsc6pgkju65m4p3ly2ftaka@webp`;
async function record(repo = presetPublisher, categories = ['event-invitation']) {
	const value = { $type: 'ing.dasl.masl', tile: { name: 'Wish', categories } };
	const cid = toString(await create(CODEC_DCBOR, encode(value) as Uint8Array<ArrayBuffer>));
	return { uri: `at://${repo}/ing.dasl.masl/party`, cid, value };
}
async function indexed() {
	const { uri, cid, value } = await record();
	return { uri, cid, ...value.tile, screenshot, author: { did: presetPublisher } };
}
afterEach(() => {
	network.isolated = false;
	vi.useRealTimers();
	vi.resetAllMocks();
});

it('only discovers the fixed public author anonymously, with bounded pagination and deduplication', async () => {
	expect(await listPresets(presetPublisher)).toEqual([]);
	expect(network.fetch).not.toHaveBeenCalled();
	const app = await indexed();
	network.fetch
		.mockResolvedValueOnce(Response.json({ apps: [], cursor: 'continue' }))
		.mockResolvedValueOnce(Response.json({ apps: [app, app], cursor: 'more' }));
	expect(await listPresets(host)).toEqual([
		{ uri: app.uri, cid: app.cid, name: 'Wish', artwork: screenshot }
	]);
	expect(network.fetch).toHaveBeenCalledTimes(2);
	for (const [i, [url, init]] of network.fetch.mock.calls.entries()) {
		expect(url.origin + url.pathname).toBe(
			'https://apps.atmo.tools/xrpc/tools.atmo.apps.listByAuthor'
		);
		expect(Object.fromEntries(url.searchParams)).toEqual({
			actor: presetPublisher,
			limit: '50',
			...(i && { cursor: 'continue' })
		});
		expect(init).toMatchObject({
			credentials: 'omit',
			redirect: 'error',
			referrerPolicy: 'no-referrer'
		});
		expect(init.headers).toBeUndefined();
	}
});

it('requires both publisher checks, an exact tag, valid record pin and no moderation warnings', async () => {
	const app = await indexed();
	const invalid = [
		{ author: { did: host } },
		{ author: null },
		{ uri: (await record(host)).uri },
		{ uri: `${app.uri}?other` },
		{ cid: 'broken' },
		{ cid: screenshot.split('/').pop()!.split('@')[0] },
		{ categories: ['event-invitation-other'] },
		{ categories: 'event-invitation' },
		{ covered: true },
		{ labels: ['adult'] },
		{ labels: null }
	];
	network.fetch.mockResolvedValueOnce(
		Response.json({ apps: invalid.map((fields) => ({ ...app, ...fields })) })
	);
	expect(await listPresets(host)).toEqual([]);
});

it('omits arbitrary or noncanonical screenshot URLs', async () => {
	const app = await indexed();
	const shots = [
		screenshot.replace(presetPublisher, host),
		screenshot.replace('cdn.bsky.app', 'cdn.bsky.app.invalid'),
		screenshot + '?track',
		screenshot.replace(/bafkrei.*@/, `${app.cid}@`),
		screenshot.replace('bafkrei', '../bafkrei'),
		'javascript:alert(1)'
	];
	const apps = shots.map((screenshot, i) => ({ ...app, screenshot, uri: app.uri + i }));
	network.fetch.mockResolvedValueOnce(Response.json({ apps }));
	const choices = await listPresets(host);
	expect(choices).toHaveLength(shots.length);
	expect(choices.every((item) => !item.artwork)).toBe(true);
});

it('respects shared freshness, isolation and no-store, without resurrecting removed entries', async () => {
	vi.useFakeTimers({ now: 1_000_000 });
	const app = await indexed();
	network.fetch
		.mockResolvedValueOnce(
			Response.json(
				{ apps: [app] },
				{ headers: { 'cache-control': 'public, max-age=30, s-maxage=60', age: '5' } }
			)
		)
		.mockResolvedValueOnce(
			Response.json({ apps: [] }, { headers: { 'cache-control': 'no-store' } })
		)
		.mockResolvedValueOnce(new Response(null, { status: 429 }));
	expect(await listPresets(host)).toHaveLength(1);
	vi.advanceTimersByTime(54_000);
	expect(await listPresets('another')).toHaveLength(1);
	network.isolated = true;
	await expect(listPresets(host)).rejects.toThrow('Public presets unavailable');
	network.isolated = false;
	expect(network.fetch).toHaveBeenCalledTimes(1);
	vi.advanceTimersByTime(1000);
	expect(await listPresets(host)).toEqual([]);
	await expect(listPresets(host)).rejects.toThrow('Presets unavailable');
	await expect(listPresets(host)).rejects.toThrow('Presets unavailable');
	expect(network.fetch).toHaveBeenCalledTimes(3);
});

it('rejects another publisher before network access and never follows a changed CID or altered record', async () => {
	const preset = await record();
	expect(pinned(preset, host)?.did).toBe(presetPublisher);
	const outsider = await record('did:plc:guestguestguestguestgues');
	expect(pinned(outsider, host)).toBeNull();
	expect(await currentPreset(outsider)).toBe(false);
	expect(network.fetch).not.toHaveBeenCalled();
	network.fetch
		.mockResolvedValueOnce(Response.json({ ...preset, cid: 'new' }))
		.mockResolvedValueOnce(
			Response.json({ ...preset, value: { ...preset.value, extra: 'tampered' } })
		)
		.mockResolvedValueOnce(Response.json(preset));
	expect(await currentPreset(preset)).toBe(false);
	expect(await currentPreset(preset)).toBe(false);
	expect(await currentPreset(preset)).toBe(true);
	for (const [url, init] of network.fetch.mock.calls) {
		expect(url.origin + url.pathname).toBe(
			'https://stropharia.us-west.host.bsky.network/xrpc/com.atproto.repo.getRecord'
		);
		expect(url.searchParams.get('repo')).toBe(presetPublisher);
		expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' });
	}
});
