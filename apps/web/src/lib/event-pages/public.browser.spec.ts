import { beforeEach, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
import { EVENT_COLLECTION, RSVP_COLLECTION } from '../private-events/ids';
import { presetPublisher } from './page';
import { publicRsvpScope } from './folder';
import PublicPage from './PublicPage.svelte';

const mounted = vi.hoisted(() => vi.fn());
vi.mock('./player', async (original) => ({
	...(await original<typeof import('./player')>()),
	publicHost: async () => ({
		Player: (_anchor: unknown, props: { atproto: unknown }) => mounted(props.atproto),
		host: { stopAll: vi.fn() }
	})
}));
vi.mock('../contrail', () => ({ notifyContrailOfUpdate: vi.fn() }));
vi.mock('../components/LoginModal.svelte', () => ({ default: vi.fn() }));

const did = 'did:plc:hosthosthosthosthosthost';
const cid = 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const event = { uri: `at://${did}/${EVENT_COLLECTION}/dinner`, cid };
const selection = { uri: `at://${presetPublisher}/ing.dasl.masl/page`, cid };
const cover = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const media = (role: string, link: string) => ({
	role,
	alt: 'Photo',
	content: { $type: 'blob', ref: { $link: link }, mimeType: 'image/png', size: 12 }
});
const value = {
	$type: EVENT_COLLECTION,
	name: 'Dinner',
	startsAt: '2020-07-12T18:00:00Z',
	endsAt: '2020-07-12T20:00:00Z',
	media: [
		media('flyer', 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy'),
		media('thumbnail', cover)
	],
	theme: { accentColor: 'blue', name: 'minimal' },
	locations: [{ name: 'First' }, { name: 'Second' }],
	additionalData: { extension: 'public' },
	atmoPage: selection
};
const props = { did, event, selection, value, initial: null, onexit: vi.fn(), onanswer: vi.fn() };
beforeEach(() => vi.clearAllMocks());

it.each([undefined, 'did:plc:guestguestguestguestgues'])(
	'keeps the original public record and past-event RSVP policy for account %s',
	async (account) => {
		await render(PublicPage, { ...props, account });
		await expect.poll(() => mounted).toHaveBeenCalled();
		const policy = mounted.mock.calls[0][0];
		expect(policy.params.value).toStrictEqual(value);
		expect(policy.blob).toMatchObject({ uri: event.uri, recordCid: cid, cid: cover });
		if (account) expect(policy.write.collection).toBe(RSVP_COLLECTION);
		else expect(policy.signIn.scope).toBe(publicRsvpScope);
	}
);

it('never mounts the public player for a private record', async () => {
	await render(PublicPage, { ...props, value: { ...value, visibility: 'private' } });
	expect(props.onexit).toHaveBeenCalledOnce();
	expect(mounted).not.toHaveBeenCalled();
});
