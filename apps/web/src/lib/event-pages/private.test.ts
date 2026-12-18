import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVENT_COLLECTION, eventSpace, eventUri, singleEvent } from '../private-events/ids';
import { pageScopes } from './folder';
import { privatePresentation } from './private';
import { privateBridge, publicHost } from './player';
import { presetPublisher } from './page';

vi.mock('@atmo-dev/kit/tiles', () => ({
	TILE_ATPROTO_VERSION: 1,
	TILE_TRUSTED_EVENT_VERSION: undefined
}));
const host = 'did:plc:hosthosthosthosthosthost';
const account = 'did:plc:guestguestguestguestgues';
const address = singleEvent(host, 'dinner');
const cid = 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const ref = { uri: `at://${host}/ing.dasl.masl/page`, cid };
const event = {
	$type: EVENT_COLLECTION,
	name: 'Dinner',
	startsAt: '2030-07-12T18:00:00Z',
	did: host,
	rkey: 'dinner',
	uri: eventUri(address),
	cid,
	atmoPage: ref,
	locations: [{ street: 'Road', blob: 'private' }, { street: 'another' }],
	media: [{ secret: 'hidden' }],
	additionalData: { guests: [account] },
	hostProfile: { account },
	link: 'private'
};
const read = (override = {}) =>
	privatePresentation({ ...event, ...override } as never, host, address.rkey);

describe('trusted private invitation', () => {
	beforeEach(() => {
		vi.stubEnv('VITE_EVENT_TILES', '1');
		vi.stubEnv('VITE_PRIVATE_EVENT_TILES', '1');
		vi.stubEnv('VITE_EVENT_TILE_CREATORS', host);
	});
	afterEach(() => vi.unstubAllEnvs());
	it('does not widen the private pilot when another public creator is allowed', () => {
		vi.stubEnv('VITE_EVENT_TILE_CREATORS', `${host},${account}`);
		expect(read()).not.toBeNull();
		vi.stubEnv('VITE_PRIVATE_INVITATION_HOST', account);
		expect(read()).toBeNull();
	});
	it('binds a preset separately without changing event, Space or RSVP authority', () => {
		const page = read({ atmoPage: { ...ref, uri: ref.uri.replace(host, presetPublisher) } })!;
		const policy = privateBridge(page, { account, profile: null, rsvp: null }, vi.fn(), vi.fn());
		expect(policy).toMatchObject({
			trustedEventAuthor: host,
			trustedTilePublisher: presetPublisher,
			params: { record: event.uri, space: page.space }
		});
		expect(policy.write).toMatchObject({ space: page.space });
		expect(privateBridge(read()!, null, vi.fn(), vi.fn())).not.toHaveProperty(
			'trustedTilePublisher'
		);
	});

	it('refuses disabled rollout, unsupported Kit and mismatched records or pins', async () => {
		vi.stubEnv('VITE_EVENT_TILE_DOMAIN', 'load.plus.localhost:12345');
		expect(await publicHost(host, true)).toBeNull();
		for (const override of [
			{ did: account },
			{ rkey: 'other' },
			{ uri: event.uri.replace(host, account) },
			{ uri: event.uri.replace(`/${host}/${EVENT_COLLECTION}`, `/${account}/${EVENT_COLLECTION}`) },
			{ cid: 'fake' },
			{ $type: 'other' },
			{ atmoPage: { ...ref, uri: ref.uri.replace(host, account) } },
			{ atmoPage: { ...ref, cid: 'fake' } }
		])
			expect(read(override)).toBeNull();
		vi.stubEnv('VITE_PRIVATE_EVENT_TILES', '0');
		expect(read()).toBeNull();
	});
	it('projects only template text; guest access opens native UI and never writes', async () => {
		const join = vi.fn(async () => 'deferred' as const);
		const save = vi.fn();
		const page = read()!;
		const policy = privateBridge(page, null, join, save);
		expect(policy).toMatchObject({
			network: 'standard',
			trustedEventAuthor: host,
			access: 'context'
		});
		expect(policy.params).toEqual({
			record: event.uri,
			space: eventSpace(address),
			cid,
			rsvp: null,
			rsvpRkey: 'dinner',
			value: {
				$type: EVENT_COLLECTION,
				name: 'Dinner',
				startsAt: event.startsAt,
				locations: [{ street: 'Road' }]
			}
		});
		expect(policy).not.toHaveProperty('write');
		expect(policy).not.toHaveProperty('account');
		expect(policy.signIn?.scope).toEqual(pageScopes[1]);
		expect(join).not.toHaveBeenCalled();
		await policy.signIn!.prompt(new AbortController().signal);
		expect(join).toHaveBeenCalledOnce();
		expect(save).not.toHaveBeenCalled();
		const member = privateBridge(page, { account, profile: null, rsvp: null }, join, save);
		expect(member.params).toEqual(policy.params);
		expect(member).not.toHaveProperty('signIn');
		expect(member.write).toMatchObject({ space: eventSpace(address), rkey: 'dinner' });
	});
});
