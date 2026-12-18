import { afterEach, expect, it, vi } from 'vitest';
import type { Client } from '@atcute/client';
import { EVENT_COLLECTION } from '../private-events/ids';
import { savePublicDesign } from './design.server';

const did = 'did:plc:hosthosthosthosthosthost';
const pin = {
	uri: `at://${did}/ing.dasl.masl/page`,
	cid: 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
};
const post = vi.fn(async () => ({ ok: true, data: { cid: 'updated' } }));
const value = {
	$type: EVENT_COLLECTION,
	name: 'Garden',
	startsAt: '2027-01-01T12:00:00Z',
	extension: { note: 'preserve' }
};
const client = {
	get: async () => ({
		ok: true,
		data: { uri: `at://${did}/${EVENT_COLLECTION}/garden`, cid: 'original', value }
	}),
	post
} as unknown as Client;

afterEach(() => {
	vi.unstubAllEnvs();
	vi.clearAllMocks();
});

it('only patches the template of an existing event using the live CID as a swap guard', async () => {
	await expect(savePublicDesign(client, did, 'garden', 'original', pin)).rejects.toMatchObject({
		status: 404
	});
	vi.stubEnv('VITE_EVENT_TILES', '1');
	vi.stubEnv('VITE_EVENT_TILE_CREATORS', did);
	await expect(savePublicDesign(client, did, 'garden', 'old', pin)).rejects.toMatchObject({
		status: 409
	});
	await expect(savePublicDesign(client, did, 'another', 'original', null)).rejects.toMatchObject({
		status: 404
	});
	await expect(
		savePublicDesign(client, did, 'garden', 'original', {
			...pin,
			uri: pin.uri.replace('host', 'away')
		})
	).rejects.toMatchObject({ status: 400 });
	expect(post).not.toHaveBeenCalled();
	await expect(savePublicDesign(client, did, 'garden', 'original', pin)).resolves.toBe('updated');
	expect(post).toHaveBeenCalledWith('com.atproto.repo.putRecord', {
		input: {
			collection: EVENT_COLLECTION,
			repo: did,
			rkey: 'garden',
			swapRecord: 'original',
			record: { ...value, atmoPage: pin }
		}
	});
});
