import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	post: vi.fn(),
	savePrivate: vi.fn(),
	request: vi.fn(),
	verify: vi.fn(),
	kit: { TILE_TRUSTED_PUBLISHER_VERSION: 1 }
}));
vi.mock('@atmo-dev/kit/tiles', () => mocks.kit);
vi.mock('./presets.server', () => ({ currentPreset: mocks.verify, listPresets: vi.fn() }));
vi.mock('$app/server', () => ({
	command: (_schema: unknown, handler: object) =>
		Object.assign(handler, { __: { type: 'command' } }),
	getRequestEvent: mocks.request
}));
vi.mock('../atproto/server/oauth', () => ({
	getAuth: () => ({ api: { can: async () => false } })
}));
vi.mock('../private-events/server/events', () => ({ savePrivateDesign: mocks.savePrivate }));
vi.mock('../private-events/server/command', () => ({
	asCaller: (run: (caller: { did: string }) => unknown) => run({ did })
}));
import { ownPages, saveDesign } from './pages.remote';
const did = 'did:plc:hosthosthosthosthosthost';
const pin = {
	uri: `at://${did}/ing.dasl.masl/page`,
	cid: 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
};
const record = {
	...pin,
	value: { $type: 'ing.dasl.masl', tile: { name: 'Dinner', categories: ['event-invitation'] } }
};
beforeEach(() => {
	vi.resetAllMocks();
	vi.stubEnv('VITE_EVENT_TILES', '1');
	vi.stubEnv('VITE_EVENT_TILE_CREATORS', did);
	mocks.request.mockReturnValue({ locals: { did, client: { get: mocks.get, post: mocks.post } } });
});
afterEach(() => vi.unstubAllEnvs());
it('scans past untagged and empty pages and only returns tagged templates from this account', async () => {
	mocks.get
		.mockResolvedValueOnce({
			ok: true,
			data: {
				records: [
					{ ...record, value: { $type: 'ing.dasl.masl', tile: { name: 'Not a template' } } }
				],
				cursor: 'second'
			}
		})
		.mockResolvedValueOnce({ ok: true, data: { records: [], cursor: 'third' } })
		.mockResolvedValueOnce({
			ok: true,
			data: {
				records: [record, { ...record, uri: pin.uri.replace('host', 'away') }],
				cursor: 'last'
			}
		});
	expect(await ownPages({ did })).toMatchObject({
		choices: [{ ...pin, name: 'Dinner' }],
		cursor: 'last',
		allowed: false
	});
	expect(mocks.get.mock.calls.map(([, input]) => input.params.cursor)).toEqual([
		undefined,
		'second',
		'third'
	]);
});
it('checks the live preset without host credentials, refusing an old player or unknown publisher', async () => {
	const preset = { ...pin, uri: pin.uri.replace(did, 'did:plc:b63bmauox6z5rbibwrhxrdnw') };
	const input = { did, pin: preset, rkey: 'garden', cid: 'original', privateEvent: true };
	await expect(
		saveDesign({ ...input, pin: { ...pin, uri: pin.uri.replace('host', 'away') } })
	).rejects.toMatchObject({ status: 400 });
	mocks.kit.TILE_TRUSTED_PUBLISHER_VERSION = 0;
	await expect(saveDesign(input)).rejects.toMatchObject({ status: 403 });
	mocks.kit.TILE_TRUSTED_PUBLISHER_VERSION = 1;
	expect(mocks.verify).not.toHaveBeenCalled();
	mocks.verify.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
	await expect(saveDesign(input)).rejects.toMatchObject({ status: 409 });
	await saveDesign(input);
	expect(mocks.savePrivate).toHaveBeenCalledExactlyOnceWith({ did }, 'garden', 'original', preset);
	expect(mocks.get).not.toHaveBeenCalled();
	expect(mocks.post).not.toHaveBeenCalled();
});
it('never upgrades a stale pin or accepts an untagged new selection', async () => {
	const input = { did, pin, rkey: 'garden', cid: 'original', privateEvent: true };
	mocks.get
		.mockResolvedValueOnce({ ok: true, data: { ...record, cid: 'new' } })
		.mockResolvedValueOnce({
			ok: true,
			data: { ...record, value: { $type: 'ing.dasl.masl', tile: {} } }
		});
	await expect(saveDesign(input)).rejects.toMatchObject({ status: 409 });
	await expect(saveDesign(input)).rejects.toMatchObject({ status: 409 });
	expect(mocks.savePrivate).not.toHaveBeenCalled();
	expect(mocks.post).not.toHaveBeenCalled();
});
