import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';

const restoreSession = vi.fn();
vi.mock('#lib/atproto/server/oauth.js', () => ({
	getAuth: () => ({ api: { restoreSession, getGrantInfo: vi.fn() } })
}));

const { load } = await import('./+page.server');
const { load: custom } = await import('./page/+page.server');

const GUEST = 'did:plc:guestguestguestguestgues';
const ID = 'aaaaaaaaaaaaaaaaaaaaaa';

function request(search = '', id = ID) {
	const setHeaders = vi.fn();
	const url = new URL(`https://atmo.example/invite/${id}${search}`);
	return {
		event: { locals: { did: GUEST }, url, setHeaders, params: { id } } as never,
		setHeaders
	};
}

beforeEach(() => {
	vi.resetAllMocks();
	// Any use of the links' database would throw.
	Object.assign(env, { INVITES_DB: undefined });
});

describe('the GET of an invite link’s page', () => {
	it('looks nothing up and restores no one: the same answer for every id and visitor', () => {
		const { event, setHeaders } = request();
		expect(load(event)).toEqual({
			pageTitle: 'Invitation',
			ogTitle: "You're invited",
			pageDescription: 'A private event on atmo.rsvp.',
			ogImage: 'https://atmo.example/og-invite.png',
			spacesServer: null
		});
		expect(setHeaders).toHaveBeenCalledExactlyOnceWith({ 'cache-control': 'private, no-store' });
		expect(restoreSession).not.toHaveBeenCalled();
	});

	it('the custom GET only adds the shell flag, never any event or link data', () => {
		const { event, setHeaders } = request('/page');
		expect(custom(event)).toEqual({ ...load(request().event), eventViewport: false });
		expect(setHeaders).toHaveBeenCalledExactlyOnceWith({ 'cache-control': 'private, no-store' });
		expect(restoreSession).not.toHaveBeenCalled();
	});

	it('reads nothing about a person from its address', () => {
		expect(load(request(`?asked=${GUEST}`).event)).toEqual(load(request().event));
	});

	it('gives every link the same fixed preview, of no event', () => {
		const first = load(request().event);
		expect(load(request('', 'bbbbbbbbbbbbbbbbbbbbbb').event)).toEqual(first);
		expect(load(request('', 'not-an-id%00<>').event)).toEqual(first);
		expect(JSON.stringify(first)).not.toContain(ID);
	});
});
