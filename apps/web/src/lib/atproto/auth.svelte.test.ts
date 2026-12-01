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
	user,
	authorizePreferredSocialClient,
	authorizeMeetings
} from './auth.svelte';
import { CONNECTION_SCOPE, connectionCapability } from '../meet/connection';
import { PREFERRED_CLIENT_COLLECTION, PREFERRED_CLIENT_SCOPE } from '@atmo-dev/kit/social';
import { blueskyPostingScope, requiredScopes } from './settings';
import { HOST_SCOPES } from '../private-events/scopes';
import { preferredClientCache } from './preferred-client.svelte';

beforeEach(() => {
	vi.clearAllMocks();
	mocks.page.data = {};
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
