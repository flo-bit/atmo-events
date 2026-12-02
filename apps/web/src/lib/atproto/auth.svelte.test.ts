import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	login: vi.fn(async () => {}),
	signup: vi.fn(async () => {}),
	logout: vi.fn(async () => {}),
	requestPermissions: vi.fn(async () => {}),
	page: { data: {} as Record<string, unknown> }
}));
vi.mock('@svelte-atproto/oauth/client', () => mocks);
vi.mock('$app/state', () => ({ page: mocks.page }));
import {
	login,
	signup,
	logout,
	resumeLogin,
	user,
	authorizePreferredSocialClient,
	authorizeMeetings
} from './auth.svelte';
import { CONNECTION_SCOPE, connectionCapability } from '../meet/connection';
import { PREFERRED_CLIENT_COLLECTION, PREFERRED_CLIENT_SCOPE } from '@atmo-dev/kit/social';
import { blueskyPostingScope, requiredScopes } from './settings';
import { HOST_SCOPES } from '../private-events/scopes';
import { preferredClientCache } from './preferred-client.svelte';

const tab = new Map<string, string>();
vi.stubGlobal('sessionStorage', {
	getItem: (key: string) => tab.get(key) ?? null,
	setItem: (key: string, value: string) => void tab.set(key, value),
	removeItem: (key: string) => void tab.delete(key)
});
const invalidScope = () =>
	Object.assign(new Error('Unable to start authorization'), { code: 'invalid_scope' });
const REJECTED = new URL('https://atmo.rsvp/events?error=auth_failed&error_code=invalid_scope');

beforeEach(() => {
	vi.resetAllMocks();
	tab.clear();
	mocks.page.data = {};
});

describe('a sign-in the server rejects for its scopes', () => {
	const full = [...requiredScopes, ...HOST_SCOPES, blueskyPostingScope];

	it('is started once more with the required permissions only, when rejected at once', async () => {
		mocks.login.mockRejectedValueOnce(invalidScope());
		await login('alice.test', { scopes: full });
		expect(mocks.login.mock.calls).toEqual([
			['alice.test', { scope: full, saveReturnTo: true }],
			['alice.test', { scope: requiredScopes, saveReturnTo: true }]
		]);
		// Signed in after that retry: one line about what is missing.
		expect(await resumeLogin(new URL('https://atmo.rsvp/events'), true)).toBe(
			'Private events and Bluesky posts could not be requested.'
		);
		expect(await resumeLogin(new URL('https://atmo.rsvp/events'), true)).toBeNull();
	});
	it('gives up when the retry is rejected too', async () => {
		mocks.login.mockRejectedValue(invalidScope());
		await expect(login('alice.test', { scopes: full })).rejects.toThrow(
			'Unable to start authorization'
		);
		expect(mocks.login).toHaveBeenCalledTimes(2);
		// Nor from the page they are left on.
		expect(await resumeLogin(REJECTED, false)).toBeNull();
		expect(mocks.login).toHaveBeenCalledTimes(2);
	});
	it('is not retried when only required permissions were asked for', async () => {
		mocks.login.mockRejectedValue(invalidScope());
		await expect(login('alice.test', { meetings: true })).rejects.toThrow();
		expect(mocks.login).toHaveBeenCalledOnce();
	});
	it('is not retried for another failure', async () => {
		mocks.login.mockRejectedValue(Object.assign(new Error('nope'), { code: 'invalid_request' }));
		await expect(login('alice.test', { scopes: full })).rejects.toThrow('nope');
		expect(mocks.login).toHaveBeenCalledOnce();
	});
	it('is started once more from the page they come back to, when rejected at their server', async () => {
		await login('alice.test', { meetings: true, scopes: full });
		expect(await resumeLogin(REJECTED, false)).toBeNull();
		expect(mocks.login).toHaveBeenLastCalledWith('alice.test', {
			scope: [...requiredScopes, CONNECTION_SCOPE],
			saveReturnTo: true,
			returnTo: '/events'
		});
		expect(mocks.login).toHaveBeenCalledTimes(2);
		// Rejected again: nothing more happens, however often the page is opened.
		expect(await resumeLogin(REJECTED, false)).toBeNull();
		expect(await resumeLogin(REJECTED, false)).toBeNull();
		expect(mocks.login).toHaveBeenCalledTimes(2);
	});
	it('does the same for a sign-up', async () => {
		mocks.signup.mockRejectedValueOnce(invalidScope());
		await signup();
		expect(mocks.signup.mock.calls).toEqual([
			[{ scope: full, saveReturnTo: true }],
			[{ scope: requiredScopes, saveReturnTo: true }]
		]);
		expect(mocks.login).not.toHaveBeenCalled();

		tab.clear();
		mocks.signup.mockClear();
		await signup();
		await resumeLogin(REJECTED, false);
		expect(mocks.signup).toHaveBeenLastCalledWith({
			scope: requiredScopes,
			saveReturnTo: true,
			returnTo: '/events'
		});
		expect(mocks.signup).toHaveBeenCalledTimes(2);
	});
	it('says nothing after an ordinary sign-in, and ignores an address nobody here signed in from', async () => {
		await login('alice.test', { scopes: full });
		expect(await resumeLogin(new URL('https://atmo.rsvp/events'), true)).toBeNull();
		expect(await resumeLogin(REJECTED, false)).toBeNull();
		expect(mocks.login).toHaveBeenCalledOnce();
	});
});

describe('OAuth client integration', () => {
	it('includes meeting permission in the initial login and preserves the scanned return URL flow', async () => {
		await login('alice.test', { meetings: true, scopes: [blueskyPostingScope, CONNECTION_SCOPE] });
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith('alice.test', {
			scope: [...requiredScopes, blueskyPostingScope, CONNECTION_SCOPE],
			saveReturnTo: true
		});
		expect(mocks.requestPermissions).not.toHaveBeenCalled();
	});
	it('retains meeting permission even if optional Bluesky posting is turned off', async () => {
		await login('alice.test', { meetings: true, scopes: [] });
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith('alice.test', {
			scope: [...requiredScopes, CONNECTION_SCOPE],
			saveReturnTo: true
		});
	});
	it('also includes meeting permission when creating an account from Meet', async () => {
		await signup({ meetings: true });
		expect(mocks.signup).toHaveBeenCalledExactlyOnceWith({
			scope: [...requiredScopes, ...HOST_SCOPES, blueskyPostingScope, CONNECTION_SCOPE],
			saveReturnTo: true
		});
	});
	it('progressively requests only permission to create meeting records', async () => {
		await authorizeMeetings();
		expect(mocks.requestPermissions).toHaveBeenCalledExactlyOnceWith(CONNECTION_SCOPE, {
			requirements: [connectionCapability],
			saveReturnTo: true
		});
	});
	it('requests only the additional client-selection permission using the incremental flow', async () => {
		await authorizePreferredSocialClient();
		expect(mocks.requestPermissions).toHaveBeenCalledExactlyOnceWith(PREFERRED_CLIENT_SCOPE, {
			requirements: [
				{ type: 'repo', collection: PREFERRED_CLIENT_COLLECTION, action: 'create' },
				{ type: 'repo', collection: PREFERRED_CLIENT_COLLECTION, action: 'update' }
			],
			saveReturnTo: true
		});
		expect(mocks.login).not.toHaveBeenCalled();
	});
	it('passes the required-only selection and return-path handling to the library', async () => {
		await login(' @alice ');
		expect(requiredScopes).not.toContain(PREFERRED_CLIENT_SCOPE);
		expect(mocks.requestPermissions).not.toHaveBeenCalled();
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith('alice.bsky.social', {
			scope: requiredScopes,
			saveReturnTo: true
		});
	});
	it('passes an explicit optional selection without changing a DID', async () => {
		await login('did:plc:alice', { scopes: [blueskyPostingScope] });
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith('did:plc:alice', {
			scope: [...requiredScopes, blueskyPostingScope],
			saveReturnTo: true
		});
	});
	it('requests ordinary signup scopes without the optional moderator grant', async () => {
		await signup();
		expect([...requiredScopes, ...HOST_SCOPES, blueskyPostingScope]).not.toContain(
			PREFERRED_CLIENT_SCOPE
		);
		expect(mocks.requestPermissions).not.toHaveBeenCalled();
		expect(mocks.signup).toHaveBeenCalledExactlyOnceWith({
			scope: [...requiredScopes, ...HOST_SCOPES, blueskyPostingScope],
			saveReturnTo: true
		});
	});
	it('signs up with only the permissions chosen', async () => {
		await signup({ scopes: [...requiredScopes, blueskyPostingScope] });
		expect(mocks.signup).toHaveBeenCalledExactlyOnceWith({
			scope: [...requiredScopes, blueskyPostingScope],
			saveReturnTo: true
		});
	});
	it('logs in with private events when they are chosen', async () => {
		await login('alice.test', { scopes: [...requiredScopes, ...HOST_SCOPES] });
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith('alice.test', {
			scope: [...requiredScopes, ...HOST_SCOPES],
			saveReturnTo: true
		});
	});
	it('does not infer posting permission from login', () => {
		mocks.page.data = { did: 'did:plc:alice' };
		expect(user.isLoggedIn).toBe(true);
		expect(user.canPostToBluesky).toBe(false);
		mocks.page.data.canPostToBluesky = true;
		expect(user.canPostToBluesky).toBe(true);
	});
	it('uses the browser preference only for its owning account', async () => {
		preferredClientCache.remember('did:plc:alice', { client: 'mu' });
		await preferredClientCache.load('did:plc:alice');
		mocks.page.data = { did: 'did:plc:alice' };
		expect(user.preferredSocialClient).toEqual({ client: 'mu' });
		mocks.page.data = { did: 'did:plc:bob' };
		expect(user.preferredSocialClient).toBeNull();
		mocks.page.data = {};
		expect(user.preferredSocialClient).toBeNull();
	});
	it('delegates revocation and cookie cleanup to the library', async () => {
		await logout();
		expect(mocks.logout).toHaveBeenCalledExactlyOnceWith();
	});
});
