import { render } from 'svelte/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVENT_COLLECTION, privateEventPath, privateEventSpace } from '#lib/private-events/ids.js';
import { GUEST_SCOPE, HOST_SCOPE } from '#lib/private-events/scopes.js';

const HOST = 'did:plc:hosthosthosthosthosthost';
const GUEST = 'did:plc:guestguestguestguestgues';
const RKEY = '3lzzzzzzzzzzz';
const PATH = privateEventPath(HOST, RKEY);
const NAME = 'Dinner at the secret place';
const RECORD = {
	$type: EVENT_COLLECTION,
	name: NAME,
	createdAt: '2026-11-04T00:00:00.000Z',
	startsAt: '2026-11-07T00:00:00.000Z'
};

const setHeaders = vi.fn();
const reader = { get: vi.fn(), writers: vi.fn(), list: vi.fn() };
const denied = new Error('access revoked');
const credentialSpaceReader = vi.fn(() => reader);
vi.mock('#lib/spaces/server/space-read.js', async (actual) => ({
	...(await actual<typeof import('#lib/spaces/server/space-read.js')>()),
	credentialSpaceReader: () => credentialSpaceReader(),
	isSpaceAccessDenied: (e: unknown) => e === denied
}));
vi.mock('#lib/actor.js', () => ({ getActor: async (actor: string) => actor, actorToDid: vi.fn() }));
const publicProfile = vi.fn<(did: string) => Promise<Record<string, unknown> | null>>(
	async () => null
);
vi.mock('#lib/private-events/server/people.js', () => ({
	verifiedHandle: async (did: string) => `${did.split(':').at(-1)}.example.com`,
	publicProfiles: async (dids: string[]) => {
		const found = await Promise.all(
			dids.map(async (did) => [did, await publicProfile(did)] as const)
		);
		return new Map(found.filter(([, profile]) => profile !== null));
	}
}));
vi.mock('#lib/private-events/server/spaces-server.js', () => ({ spacesServer: () => null }));
vi.mock('#lib/private-events/private-events.remote', () => ({
	addGuest: vi.fn(),
	removeGuest: vi.fn(),
	rsvpToPrivateEvent: vi.fn(),
	cancelPrivateRsvp: vi.fn()
}));
vi.mock('#lib/atproto/auth.svelte.js', () => ({ user: { isLoggedIn: true, did: GUEST } }));
vi.mock('#lib/components/LoginModal.svelte', () => ({ atProtoLoginModalState: { show: vi.fn() } }));
vi.mock('$app/state', () => ({ page: { url: new URL(`https://atmo.example.com${PATH}`) } }));

const route = await import('./+page.server');
const management = await import('./guests/+page.server');
const custom = await import('./page/+page.server');
const { default: EventPage } = await import('./+page.svelte');

function request(
	did: string | null,
	scope: string,
	url = `https://atmo.example.com${PATH}`,
	answers: Record<string, unknown> = {}
) {
	const session = did && {
		did,
		getTokenInfo: async () => ({ scope }),
		handle: async () => Response.json(answers)
	};
	return {
		params: { actor: HOST, rkey: RKEY },
		locals: { session },
		url: new URL(url),
		setHeaders
	} as never;
}

const load = (event: never) => route.load(event) as Promise<Record<string, unknown>>;
const page = (data: unknown) => render(EventPage, { props: { data } as never }).body;

/** The host's space holds this event and nothing else. */
function spaceHolds(value: Record<string, unknown>) {
	return async ({ collection }: { collection: string }) =>
		collection === EVENT_COLLECTION
			? {
					uri: `${privateEventSpace(HOST, RKEY)}/${HOST}/${EVENT_COLLECTION}/${RKEY}`,
					cid: 'cid',
					collection,
					rkey: RKEY,
					value
				}
			: null;
}

beforeEach(() => {
	publicProfile.mockReset();
	publicProfile.mockResolvedValue(null);
	credentialSpaceReader.mockClear();
	reader.get.mockReset();
	reader.list.mockReset();
	reader.writers.mockReset();
	reader.writers.mockResolvedValue([]);
	reader.get.mockImplementation(spaceHolds(RECORD));
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('host management', () => {
	it.each([
		[null, ''],
		[GUEST, GUEST_SCOPE],
		[HOST, GUEST_SCOPE]
	] as const)('conceals the guest list from %s without host access', async (did, scope) => {
		await expect(management.load(request(did, scope))).rejects.toMatchObject({ status: 404 });
		expect(setHeaders).toHaveBeenCalledWith({ 'cache-control': 'no-store' });
		expect(reader.get).not.toHaveBeenCalled();
	});
	it('only reads pending members and active links on the dedicated page', async () => {
		const event = request(HOST, HOST_SCOPE, undefined, {
			members: [{ did: GUEST }, { did: GUEST }]
		});
		const native = await load(event);
		expect(native).not.toHaveProperty('inviteLinks');
		expect(native).not.toHaveProperty('guests');
		const guests = await management.load(event);
		expect(guests.guests).toMatchObject([{ did: GUEST, answer: null }]);
		expect(guests).toHaveProperty('inviteLinks');
	});
});

describe('native member reply access', () => {
	beforeEach(() => {
		vi.stubEnv('VITE_GUEST_RESPONSES', '1');
		vi.stubEnv('VITE_PRIVATE_INVITATION_HOST', HOST);
	});
	afterEach(() => vi.unstubAllEnvs());
	it('marks a partial list without reading past a missing host grant', async () => {
		expect(await load(request(HOST, HOST_SCOPE))).toMatchObject({ named: [], answersUnread: true });
		expect(reader.list).not.toHaveBeenCalled();
	});
	it('distinguishes removal from a transient failure and suppresses partial reply lists', async () => {
		reader.list
			.mockRejectedValueOnce(denied)
			.mockRejectedValueOnce(new Error('offline'))
			.mockResolvedValueOnce({ records: [], cutOff: true });
		await expect(load(request(GUEST, GUEST_SCOPE))).rejects.toMatchObject({ status: 404 });
		for (let i = 0; i < 2; i++)
			expect(await load(request(GUEST, GUEST_SCOPE))).toMatchObject({
				named: [],
				answersUnread: true
			});
	});
	it('does not read names for denied visitors or a host outside the pilot', async () => {
		await load(request(null, ''));
		await load(request(GUEST, 'atproto'));
		reader.get.mockResolvedValueOnce(null);
		await expect(load(request(GUEST, GUEST_SCOPE))).rejects.toMatchObject({ status: 404 });
		vi.stubEnv('VITE_GUEST_RESPONSES', '0');
		await load(request(GUEST, GUEST_SCOPE));
		expect(reader.list).not.toHaveBeenCalled();
	});
});

describe('the private member invitation', () => {
	beforeEach(() => {
		vi.stubEnv('VITE_EVENT_TILES', '1');
		vi.stubEnv('VITE_PRIVATE_EVENT_TILES', '1');
		vi.stubEnv('VITE_EVENT_TILE_CREATORS', HOST);
	});
	afterEach(() => vi.unstubAllEnvs());
	it('offers custom links only for a valid pin and a compatible player', async () => {
		const cid = 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
		const record = await spaceHolds({
			...RECORD,
			atmoPage: { uri: `at://${HOST}/ing.dasl.masl/page`, cid }
		})({ collection: EVENT_COLLECTION });
		const supported =
			Reflect.get(await import('@atmo-dev/kit/tiles'), 'TILE_TRUSTED_EVENT_VERSION') === 1;
		reader.get.mockResolvedValueOnce({ ...record, cid });
		const native = await load(request(GUEST, GUEST_SCOPE));
		expect(native.customInvitation).toBe(supported);
		expect(page(native).includes('Open invitation')).toBe(supported);
		expect((await load(request(GUEST, GUEST_SCOPE))).customInvitation).toBe(false);
	});
	it('does not disclose the event without current access', async () => {
		expect(await custom.load(request(null, ''))).toEqual({
			view: 'signed-out',
			pageTitle: 'Private event'
		});
		expect(await custom.load(request(GUEST, 'atproto'))).toMatchObject({ view: 'grant' });
		expect(reader.get).not.toHaveBeenCalled();
		reader.get.mockResolvedValueOnce(null);
		await expect(custom.load(request(GUEST, GUEST_SCOPE))).rejects.toMatchObject({
			status: 303,
			location: PATH
		});
		expect(reader.writers).not.toHaveBeenCalled();
	});
	it('serves a generic title and a live, narrow presentation without SSR event markup', async () => {
		const cid = 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
		const record = await spaceHolds({
			...RECORD,
			atmoPage: { uri: `at://${HOST}/ing.dasl.masl/page`, cid }
		})({ collection: EVENT_COLLECTION });
		reader.get.mockResolvedValueOnce({ ...record, cid });
		const data = await custom.load(request(GUEST, GUEST_SCOPE));
		expect(data).toMatchObject({
			view: 'presentation',
			pageTitle: 'Private event',
			eventViewport: true,
			presentation: { value: { name: NAME } }
		});
		expect(data).not.toHaveProperty('caller');
		expect(reader.writers).not.toHaveBeenCalled();
		expect(setHeaders).toHaveBeenCalledWith({ 'cache-control': 'no-store' });
		const component = await import('./page/+page.svelte');
		const { body, head } = render(component.default, { props: { data } as never });
		expect(body + head).not.toContain(NAME);
	});
});

describe('a description written in Markdown', () => {
	it('is formatted the way a public event page formats it, with HTML kept as text', async () => {
		const description = '## Plan\n\nBring **snacks** <script>x</script>';
		reader.get.mockImplementation(spaceHolds({ ...RECORD, description }));
		const data = await load(
			request(HOST, HOST_SCOPE, `https://atmo.example.com${PATH}`, { members: [] })
		);
		const body = page(data).replace(/<!--.*?-->/g, '');
		expect(body).toMatch(/<h3[^>]*>Plan<\/h3>/);
		expect(body).toMatch(/<strong[^>]*>snacks<\/strong>/);
		expect(body).not.toContain('**snacks**');
		expect(body).toContain('&lt;script>x&lt;/script>');
	});
});

describe('a host whose guests’ answers could not be read', () => {
	it('is told so, rather than that nobody has answered', async () => {
		reader.writers.mockRejectedValue(new Error('503'));
		const answers = { members: [{ did: GUEST }] };
		const data = await load(request(HOST, HOST_SCOPE, `https://atmo.example.com${PATH}`, answers));
		const body = page(data);
		expect(body).toContain('data-testid="answers-unread"');
		expect(body).not.toContain('hasn&#39;t answered');
		expect(body).not.toContain("hasn't answered");
	});
});

describe('a private event’s picture', () => {
	it('loads from atmo’s own route, never a public CDN', async () => {
		const cid = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
		const content = { $type: 'blob', ref: { $link: cid }, mimeType: 'image/png', size: 10 };
		reader.get.mockImplementation(
			spaceHolds({ ...RECORD, media: [{ role: 'thumbnail', content }] })
		);
		const data = await load(request(GUEST, GUEST_SCOPE));
		const body = page(data);
		const sources = [...body.matchAll(/<img[^>]*\ssrc="([^"]+)"/g)].map((m) => m[1]);
		expect(sources).toContain(`/p/${encodeURIComponent(HOST)}/private/${RKEY}/picture/${cid}`);
		expect(body).not.toContain('cdn.bsky.app');
	});
});

describe('a private event’s page, to search engines', () => {
	it.each([
		['event', () => request(HOST, HOST_SCOPE, undefined, { members: [] })],
		['signed-out', () => request(null, '')],
		['grant', () => request(GUEST, 'atproto')]
	])('asks not to be indexed in its %s view', async (view, asked) => {
		const data = await load(asked());
		expect(data).toMatchObject({ view });
		const { head } = render(EventPage, { props: { data } as never });
		expect(head).toMatch(/<meta name="robots" content="noindex"/);
	});
});

describe('coming back from asking for the permission, without it', () => {
	it('tells the person who asked that their server said no, and offers anyone else the ask', async () => {
		const back = `https://atmo.example.com${PATH}?asked=${GUEST}`;
		expect(await load(request(GUEST, 'atproto', back))).toMatchObject({
			view: 'grant',
			access: 'refused'
		});
		expect(await load(request(HOST, GUEST_SCOPE, back))).toMatchObject({
			view: 'grant',
			access: 'ask'
		});
	});
});

describe('the host', () => {
	it('shows by their public name and avatar, as on a public event', async () => {
		publicProfile.mockImplementation(async (did) =>
			did === HOST
				? { displayName: 'Host Person', avatar: { ref: { $link: 'bafkreihost' } } }
				: null
		);
		reader.get.mockImplementation(spaceHolds(RECORD));
		const data = await load(
			request(HOST, HOST_SCOPE, `https://atmo.example.com${PATH}`, { members: [] })
		);

		expect(data.hostProfile).toMatchObject({
			displayName: 'Host Person',
			avatar: expect.stringContaining(`${HOST}/bafkreihost`)
		});
		expect(page(data)).toContain('Host Person');
	});
});
