import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';

const restoreSession = vi.fn();
vi.mock('#lib/atproto/server/oauth.js', () => ({
	getAuth: () => ({ api: { restoreSession, getGrantInfo: vi.fn() } })
}));

const { load } = await import('./+page.server');

const GUEST = 'did:plc:guestguestguestguestgues';
const ID = 'aaaaaaaaaaaaaaaaaaaaaa';

function request(did: string | null, search = '') {
	const setHeaders = vi.fn();
	const url = new URL(`https://atmo.example/invite/${ID}${search}`);
	return { event: { locals: { did }, url, setHeaders, params: { id: ID } } as never, setHeaders };
}

beforeEach(() => {
	vi.resetAllMocks();
	// Any use of the links' database would throw.
	Object.assign(env, { INVITES_DB: undefined });
});

describe('the GET of an invite link’s page', () => {
	it('looks nothing up and restores no one: the same answer for every id', () => {
		const { event, setHeaders } = request(null);
		expect(load(event)).toEqual({
			pageTitle: 'Invitation',
			noPreview: true,
			access: null,
			spacesServer: null
		});
		expect(setHeaders).toHaveBeenCalledExactlyOnceWith({ 'cache-control': 'private, no-store' });
		expect(restoreSession).not.toHaveBeenCalled();
	});

	it('tells someone signed in only whether they were just asked for private events', () => {
		expect(load(request(GUEST).event)).toMatchObject({ access: 'ask' });
		expect(load(request(GUEST, `?asked=${GUEST}`).event)).toMatchObject({ access: 'refused' });
		// An address passed on by someone else offers the ask.
		expect(load(request(GUEST, '?asked=did:plc:someoneelse').event)).toMatchObject({
			access: 'ask'
		});
	});
});
