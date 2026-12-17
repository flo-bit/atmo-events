import { beforeEach, expect, it, vi } from 'vitest';
import { encode } from '@atcute/cbor';
import { CODEC_DCBOR, create, toString } from '@atcute/cid';
import { currentPreset, listPresets } from './presets.server';
import { presetPublisher, pinned } from './page';
const network = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../atproto/network', () => ({
	atprotoNetwork: () => ({ fetch: network.send, assertUrl: vi.fn() }),
	serviceUrl: () => 'https://plc.directory'
}));
const host = 'did:plc:hosthosthosthosthosthost';
async function record(repo = presetPublisher, categories = ['event-invitation']) {
	const value = { $type: 'ing.dasl.masl', tile: { name: 'Wish', categories } };
	const cid = toString(await create(CODEC_DCBOR, encode(value) as Uint8Array<ArrayBuffer>));
	return { uri: `at://${repo}/ing.dasl.masl/party`, cid, value };
}
beforeEach(() => vi.resetAllMocks());
it('only requests the fixed publisher anonymously and skips the source for that publisher', async () => {
	expect(await listPresets(presetPublisher)).toEqual([]);
	expect(network.send).not.toHaveBeenCalled();
	const preset = await record();
	network.send
		.mockResolvedValueOnce(
			Response.json({
				records: [await record(host), await record(presetPublisher, ['other'])],
				cursor: 'continue'
			})
		)
		.mockResolvedValueOnce(Response.json({ records: [preset, preset] }));
	expect(await listPresets(host)).toEqual([{ uri: preset.uri, cid: preset.cid, name: 'Wish' }]);
	for (const [url, init] of network.send.mock.calls) {
		expect(url.origin).toBe('https://stropharia.us-west.host.bsky.network');
		expect(url.searchParams.get('repo')).toBe(presetPublisher);
		expect(url.searchParams.get('collection')).toBe('ing.dasl.masl');
		expect(url.href).not.toContain('hosthost');
		expect(init).toMatchObject({
			credentials: 'omit',
			redirect: 'error',
			referrerPolicy: 'no-referrer'
		});
		expect(init.headers).toBeUndefined();
	}
});
it('rejects another publisher before network access and never follows a changed CID or altered record', async () => {
	const preset = await record();
	expect(pinned(preset, host)?.did).toBe(presetPublisher);
	const outsider = await record('did:plc:guestguestguestguestgues');
	expect(pinned(outsider, host)).toBeNull();
	expect(await currentPreset(outsider)).toBe(false);
	expect(network.send).not.toHaveBeenCalled();
	network.send
		.mockResolvedValueOnce(Response.json({ ...preset, cid: 'new' }))
		.mockResolvedValueOnce(
			Response.json({ ...preset, value: { ...preset.value, extra: 'tampered' } })
		)
		.mockResolvedValueOnce(Response.json(preset));
	expect(await currentPreset(preset)).toBe(false);
	expect(await currentPreset(preset)).toBe(false);
	expect(await currentPreset(preset)).toBe(true);
});
