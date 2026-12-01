import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	login: vi.fn<
		(handle: string, options: { returnTo?: string } & Record<string, unknown>) => Promise<void>
	>(async () => {}),
	signup: vi.fn(async () => {}),
	logout: vi.fn(async () => {}),
	requestPermissions: vi.fn(async () => {}),
	page: { data: {} as Record<string, unknown> },
	resolveHandle: vi.fn<(options: { handle: string }) => Promise<string>>(
		async () => 'did:plc:alice'
	)
}));
vi.mock('@svelte-atproto/oauth/client', () => mocks);
vi.mock('@svelte-atproto/oauth/helper', () => ({ resolveHandle: mocks.resolveHandle }));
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
import { JOIN_SCOPES } from '../groups/scopes';
import { groupAccess } from '../groups/permissions-asked';

beforeEach(() => {
	vi.clearAllMocks();
	mocks.page.data = {};
	vi.stubGlobal('location', new URL('https://atmo.rsvp/groups/did:plc:group?tab=events'));
});
afterEach(() => vi.unstubAllGlobals());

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
	it("includes the group permissions in a sign-in started from a group's Sign in to join", async () => {
		await login('alice.test', { groups: true, scopes: [blueskyPostingScope] });
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith(
			'alice.test',
			expect.objectContaining({
				scope: [...requiredScopes, blueskyPostingScope, ...JOIN_SCOPES],
				saveReturnTo: true
			})
		);
		await signup({ groups: true });
		expect(mocks.signup).toHaveBeenCalledExactlyOnceWith({
			scope: [...requiredScopes, ...HOST_SCOPES, blueskyPostingScope, ...JOIN_SCOPES],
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

describe("the sign-in a group's Sign in to join starts", () => {
	const ALICE = 'did:plc:alice';
	const GROUP_PAGE = 'https://atmo.rsvp/groups/did:plc:group?tab=events';
	/** What the group's page makes of where the sign-in comes back to, for the account it let in:
	 *  `refused` is the notice that their server did not give atmo the group permissions. */
	function backAs(did: string) {
		return groupAccess(new URL(returnTo() ?? GROUP_PAGE, GROUP_PAGE), did);
	}
	const returnTo = (call = 0) => mocks.login.mock.calls[call]?.[1].returnTo;

	it('comes back marked as the group trip does, so a server that dropped them is told so at once', async () => {
		await login('alice.test', { groups: true });
		expect(backAs(ALICE)).toBe('refused');
		expect(mocks.resolveHandle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ handle: 'alice.test' })
		);
		expect(returnTo()).toBe('/groups/did:plc:group?tab=events&asked=did%3Aplc%3Aalice');
	});
	it('takes the account picked in the log-in as it is, and a DID typed in', async () => {
		await login('alice.test', { groups: true, did: ALICE });
		await login('did:plc:alice', { groups: true });
		expect(mocks.resolveHandle).not.toHaveBeenCalled();
		expect([returnTo(0), returnTo(1)]).toEqual([
			'/groups/did:plc:group?tab=events&asked=did%3Aplc%3Aalice',
			'/groups/did:plc:group?tab=events&asked=did%3Aplc%3Aalice'
		]);
	});
	it('tells only that account: another let in by it, or later on this tab, is offered the trip', async () => {
		await login('alice.test', { groups: true });
		expect(backAs('did:plc:bob')).toBe('ask');
	});
	it('comes back unmarked when the account cannot be found, and still logs in', async () => {
		mocks.resolveHandle.mockRejectedValueOnce(new Error('no such handle'));
		await login('nobody.test', { groups: true });
		expect(mocks.login).toHaveBeenCalledOnce();
		expect(returnTo()).toBeUndefined();
	});
	it('leaves an ordinary log-in unmarked, so it shows no notice', async () => {
		await login('alice.test');
		expect(returnTo()).toBeUndefined();
		expect(backAs(ALICE)).toBe('ask');
		expect(mocks.resolveHandle).not.toHaveBeenCalled();
	});
});
