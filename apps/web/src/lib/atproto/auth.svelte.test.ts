import { beforeEach, describe, expect, it, vi } from 'vitest';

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
	resumeLogin,
	user,
	authorizePreferredSocialClient,
	authorizeMeetings
} from './auth.svelte';
import { LOGOUT_PATH } from './settings';
import { CONNECTION_SCOPE, connectionCapability } from '../meet/connection';
import { PREFERRED_CLIENT_COLLECTION, PREFERRED_CLIENT_SCOPE } from '@atmo-dev/kit/social';
import { blueskyPostingScope, requiredScopes } from './settings';
import {
	GUEST_RESPONSE_SCOPE,
	GUEST_SCOPE,
	HOST_SCOPE,
	HOST_SCOPES
} from '../private-events/scopes';
import { preferredClientCache } from './preferred-client.svelte';
import { JOIN_SCOPES } from '../groups/scopes';
import { groupAccess } from '../groups/permissions-asked';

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
	vi.stubGlobal('location', { href: 'https://atmo.rsvp/events' });
});

const EVENTS = new URL('https://atmo.rsvp/events');
const reduced = {
	text: 'Private events and Bluesky posts could not be requested.',
	alert: false
};
const failed = { text: 'Could not sign in. Try again.', alert: true };
const to = { saveReturnTo: true, returnTo: '/events' };

describe('a sign-in the server rejects for its scopes', () => {
	const full = [...requiredScopes, ...HOST_SCOPES, blueskyPostingScope];

	it('is started once more with the required permissions only, when rejected at once', async () => {
		mocks.login.mockRejectedValueOnce(invalidScope());
		await login('alice.test', { scopes: full });
		expect(mocks.login.mock.calls).toEqual([
			['alice.test', { scope: full, ...to }],
			['alice.test', { scope: requiredScopes, ...to }]
		]);
		// Signed in after that retry: one line about what is missing, once.
		expect(await resumeLogin(EVENTS, true)).toEqual(reduced);
		expect(await resumeLogin(EVENTS, true)).toBeNull();
	});
	it('gives up when the retry is rejected too, and leaves nothing behind', async () => {
		mocks.login.mockRejectedValue(invalidScope());
		await expect(login('alice.test', { scopes: full })).rejects.toThrow(
			'Unable to start authorization'
		);
		expect(mocks.login).toHaveBeenCalledTimes(2);
		expect(tab.size).toBe(0);
		// Signing in some other way afterwards is not a sign-in with less than asked for.
		expect(await resumeLogin(EVENTS, true)).toBeNull();
		expect(mocks.login).toHaveBeenCalledTimes(2);
	});
	it('leaves nothing behind when the retry fails for another reason', async () => {
		mocks.login.mockRejectedValueOnce(invalidScope());
		mocks.login.mockRejectedValueOnce(new Error('user aborted the login request'));
		await expect(login('alice.test', { scopes: full })).rejects.toThrow('user aborted');
		expect(tab.size).toBe(0);
		expect(await resumeLogin(EVENTS, true)).toBeNull();
	});
	it('is not retried when only required permissions were asked for', async () => {
		mocks.login.mockRejectedValue(invalidScope());
		await expect(login('alice.test', { meetings: true })).rejects.toThrow();
		expect(mocks.login).toHaveBeenCalledOnce();
		expect(tab.size).toBe(0);
	});
	it('is not retried for another failure, which leaves nothing for a later page to resume', async () => {
		mocks.login.mockRejectedValue(Object.assign(new Error('nope'), { code: 'invalid_request' }));
		await expect(login('alice.test', { scopes: full })).rejects.toThrow('nope');
		expect(mocks.login).toHaveBeenCalledOnce();
		expect(tab.size).toBe(0);
		// An address made to look like a rejection starts nothing; it only reads as a failed sign-in.
		expect(await resumeLogin(REJECTED, false)).toEqual(failed);
		expect(await resumeLogin(EVENTS, true)).toBeNull();
		expect(mocks.login).toHaveBeenCalledOnce();
	});
	it('reports a rejected invitation sign-in once without restarting it', async () => {
		await login('alice.test', { scopes: full });
		expect(await resumeLogin(REJECTED, false, { invitation: true })).toEqual(failed);
		expect(await resumeLogin(REJECTED, false, { invitation: true })).toBeNull();
		expect(mocks.login).toHaveBeenCalledOnce();
	});
	it('only reports reduced permissions on the invitation that started sign-in', async () => {
		for (const [url, notice] of [
			[EVENTS, reduced],
			[new URL('/other', EVENTS), null]
		] as const) {
			mocks.login.mockRejectedValueOnce(invalidScope());
			await login('alice.test', { scopes: full });
			expect(await resumeLogin(url, true, { invitation: true })).toEqual(notice);
			expect(await resumeLogin(url, true, { invitation: true })).toBeNull();
		}
	});
	it('is started once more from the page they come back to, when rejected at their server', async () => {
		await login('alice.test', { meetings: true, scopes: full });
		expect(await resumeLogin(REJECTED, false)).toBeNull();
		expect(mocks.login).toHaveBeenLastCalledWith('alice.test', {
			scope: [...requiredScopes, CONNECTION_SCOPE],
			...to
		});
		expect(mocks.login).toHaveBeenCalledTimes(2);
		// Rejected again: nothing more is started, however often the page is opened.
		expect(await resumeLogin(REJECTED, false)).toEqual(failed);
		expect(await resumeLogin(REJECTED, false)).toEqual(failed);
		expect(mocks.login).toHaveBeenCalledTimes(2);
	});
	it('is not started again from another page than the one it comes back to', async () => {
		await login('alice.test', { scopes: full });
		const elsewhere = new URL(
			'https://atmo.rsvp/create?error=auth_failed&error_code=invalid_scope'
		);
		expect(await resumeLogin(elsewhere, false)).toEqual(failed);
		expect(mocks.login).toHaveBeenCalledOnce();
	});
	it('says the sign-in failed, and leaves nothing behind, when that retry cannot be started', async () => {
		await login('alice.test', { scopes: full });
		mocks.login.mockRejectedValueOnce(invalidScope());
		expect(await resumeLogin(REJECTED, false)).toEqual(failed);
		expect(mocks.login).toHaveBeenCalledTimes(2);
		expect(tab.size).toBe(0);
		expect(await resumeLogin(EVENTS, true)).toBeNull();
	});
	it('does the same for a sign-up', async () => {
		mocks.signup.mockRejectedValueOnce(invalidScope());
		await signup();
		expect(mocks.signup.mock.calls).toEqual([
			[{ scope: full, ...to }],
			[{ scope: requiredScopes, ...to }]
		]);
		expect(mocks.login).not.toHaveBeenCalled();

		tab.clear();
		mocks.signup.mockClear();
		await signup();
		await resumeLogin(REJECTED, false);
		expect(mocks.signup).toHaveBeenLastCalledWith({ scope: requiredScopes, ...to });
		expect(mocks.signup).toHaveBeenCalledTimes(2);
	});
	it('says nothing after an ordinary sign-in', async () => {
		await login('alice.test', { scopes: full });
		expect(await resumeLogin(EVENTS, true)).toBeNull();
		expect(mocks.login).toHaveBeenCalledOnce();
	});
});

describe('a sign-in started on a page that still shows an earlier failure', () => {
	it('comes back to the page without that failure in its address', async () => {
		vi.stubGlobal('location', {
			href: 'https://atmo.rsvp/events?tag=x&error=auth_failed&error_code=invalid_scope'
		});
		await login('alice.test');
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith('alice.test', {
			scope: requiredScopes,
			saveReturnTo: true,
			returnTo: '/events?tag=x'
		});
	});
});

describe('arriving after a sign-in that failed', () => {
	it('says so, also without an attempt of this tab', async () => {
		expect(await resumeLogin(new URL('https://atmo.rsvp/?error=auth_failed'), false)).toEqual(
			failed
		);
	});
	it('says nothing when they said no at their server', async () => {
		const denied = new URL('https://atmo.rsvp/?error=auth_denied&error_code=access_denied');
		expect(await resumeLogin(denied, false)).toBeNull();
	});
});

describe('OAuth client integration', () => {
	it('includes meeting permission in the initial login and preserves the scanned return URL flow', async () => {
		await login('alice.test', { meetings: true, scopes: [blueskyPostingScope, CONNECTION_SCOPE] });
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith('alice.test', {
			scope: [...requiredScopes, blueskyPostingScope, CONNECTION_SCOPE],
			saveReturnTo: true,
			returnTo: '/events'
		});
		expect(mocks.requestPermissions).not.toHaveBeenCalled();
	});
	it('retains meeting permission even if optional Bluesky posting is turned off', async () => {
		await login('alice.test', { meetings: true, scopes: [] });
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith('alice.test', {
			scope: [...requiredScopes, CONNECTION_SCOPE],
			saveReturnTo: true,
			returnTo: '/events'
		});
	});
	it('also includes meeting permission when creating an account from Meet', async () => {
		await signup({ meetings: true });
		expect(mocks.signup).toHaveBeenCalledExactlyOnceWith({
			scope: [...requiredScopes, ...HOST_SCOPES, blueskyPostingScope, CONNECTION_SCOPE],
			saveReturnTo: true,
			returnTo: '/events'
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
			saveReturnTo: true,
			returnTo: '/events'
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
			saveReturnTo: true,
			returnTo: '/events'
		});
	});
	it('passes an explicit optional selection without changing a DID', async () => {
		await login('did:plc:alice', { scopes: [blueskyPostingScope] });
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith('did:plc:alice', {
			scope: [...requiredScopes, blueskyPostingScope],
			saveReturnTo: true,
			returnTo: '/events'
		});
	});
	it('keeps reply access on ordinary sign-in with a saved hosting selection but not guest-only login', async () => {
		const saved = [HOST_SCOPE, GUEST_SCOPE];
		const expected =
			import.meta.env.VITE_GUEST_RESPONSES === '1' ? [...saved, GUEST_RESPONSE_SCOPE] : saved;
		await login('alice.test', { scopes: saved });
		expect(mocks.login).toHaveBeenLastCalledWith(
			'alice.test',
			expect.objectContaining({ scope: [...requiredScopes, ...expected] })
		);
		await login('alice.test', { scopes: [GUEST_SCOPE, GUEST_RESPONSE_SCOPE] });
		expect(mocks.login).toHaveBeenLastCalledWith(
			'alice.test',
			expect.objectContaining({ scope: [...requiredScopes, GUEST_SCOPE] })
		);
		expect(mocks.requestPermissions).not.toHaveBeenCalled();
	});
	it('never requests reporting at login or signup even if supplied as a selection', async () => {
		const scopes = [
			'rpc?aud=did:web:mod.example.com%23atmo_mod&lxm=tools.atmo.moderation.createReport',
			'space:tools.atmo.moderation.intake?authority=did:plc:yk5bfk7xzezvcoyfr36wv2r3&skey=self&collection=tools.atmo.moderation.appeal&collection=tools.atmo.moderation.report&action=create'
		];
		await login('alice.test', { scopes });
		await signup({ scopes });
		expect(mocks.login).toHaveBeenCalledWith(
			'alice.test',
			expect.objectContaining({ scope: requiredScopes })
		);
		expect(mocks.signup).toHaveBeenCalledWith(expect.objectContaining({ scope: requiredScopes }));
		expect(mocks.requestPermissions).not.toHaveBeenCalled();
	});
	it('requests ordinary signup scopes without the optional moderator grant', async () => {
		await signup();
		expect([...requiredScopes, ...HOST_SCOPES, blueskyPostingScope]).not.toContain(
			PREFERRED_CLIENT_SCOPE
		);
		expect(mocks.requestPermissions).not.toHaveBeenCalled();
		expect(mocks.signup).toHaveBeenCalledExactlyOnceWith({
			scope: [...requiredScopes, ...HOST_SCOPES, blueskyPostingScope],
			saveReturnTo: true,
			returnTo: '/events'
		});
	});
	it('signs up with only the permissions chosen', async () => {
		await signup({ scopes: [...requiredScopes, blueskyPostingScope] });
		expect(mocks.signup).toHaveBeenCalledExactlyOnceWith({
			scope: [...requiredScopes, blueskyPostingScope],
			saveReturnTo: true,
			returnTo: '/events'
		});
	});
	it('logs in with private events when they are chosen', async () => {
		await login('alice.test', { scopes: [...requiredScopes, ...HOST_SCOPES] });
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith('alice.test', {
			scope: [...requiredScopes, ...HOST_SCOPES],
			saveReturnTo: true,
			returnTo: '/events'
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
	it('posts a sign-out to the address the request hook answers it at', async () => {
		await logout();
		expect(mocks.logout).toHaveBeenCalledExactlyOnceWith({ logoutPath: LOGOUT_PATH });
		expect(LOGOUT_PATH).toBe('/oauth/logout');
	});
});

describe("the sign-in a group's Sign in to join starts", () => {
	const ALICE = 'did:plc:alice';
	const GROUP_PAGE = 'https://atmo.rsvp/groups/did:plc:group?tab=events';
	const UNMARKED = '/groups/did:plc:group?tab=events';
	beforeEach(() => {
		vi.stubGlobal('location', new URL(GROUP_PAGE));
	});
	/** What the group's page makes of where the sign-in comes back to, for the account it let in:
	 *  `refused` is the notice that their server did not give atmo the group permissions. */
	function backAs(did: string) {
		return groupAccess(new URL(returnTo() ?? GROUP_PAGE, GROUP_PAGE), did);
	}
	const returnTo = (call = 0) => mocks.login.mock.calls[call]?.[1].returnTo;

	it('keeps the group permissions when the server rejects optional scopes on return', async () => {
		await login(ALICE, { groups: true, scopes: [blueskyPostingScope] });
		const rejected = new URL(returnTo() ?? GROUP_PAGE, GROUP_PAGE);
		rejected.searchParams.set('error', 'auth_failed');
		rejected.searchParams.set('error_code', 'invalid_scope');

		expect(await resumeLogin(rejected, false)).toBeNull();
		expect(mocks.login).toHaveBeenNthCalledWith(2, ALICE, {
			scope: [...requiredScopes, ...JOIN_SCOPES],
			saveReturnTo: true,
			returnTo: returnTo()
		});
	});

	/** Where a try comes back to, as the server sends it back after rejecting it for its scopes. */
	const rejectedAt = (call: number) => {
		const url = new URL(returnTo(call) ?? GROUP_PAGE, GROUP_PAGE);
		url.searchParams.set('error', 'auth_failed');
		url.searchParams.set('error_code', 'invalid_scope');
		return url;
	};
	const scopes = () => mocks.login.mock.calls.map((call) => call[1].scope);

	it('signs in without the group permissions when the server rejects them too, at once', async () => {
		mocks.login.mockRejectedValueOnce(invalidScope());
		await login(ALICE, { groups: true });
		expect(scopes()).toEqual([[...requiredScopes, ...JOIN_SCOPES], requiredScopes]);
		// Back on the group's page, which says their server did not give atmo the group permissions.
		expect(returnTo(1)).toBe(returnTo(0));
		expect(backAs(ALICE)).toBe('refused');
		expect(await resumeLogin(new URL(returnTo(1)!, GROUP_PAGE), true)).toBeNull();
	});

	it('drops the optional permissions first, then the group ones, and never tries a fourth time', async () => {
		mocks.login.mockRejectedValue(invalidScope());
		await expect(login(ALICE, { groups: true, scopes: [blueskyPostingScope] })).rejects.toThrow(
			'Unable to start authorization'
		);
		expect(scopes()).toEqual([
			[...requiredScopes, blueskyPostingScope, ...JOIN_SCOPES],
			[...requiredScopes, ...JOIN_SCOPES],
			requiredScopes
		]);
		expect(tab.size).toBe(0);
	});

	it('does the same from the page it comes back to, when rejected at their server', async () => {
		await login(ALICE, { groups: true, scopes: [blueskyPostingScope] });
		expect(await resumeLogin(rejectedAt(0), false)).toBeNull();
		expect(await resumeLogin(rejectedAt(1), false)).toBeNull();
		expect(scopes().slice(1)).toEqual([[...requiredScopes, ...JOIN_SCOPES], requiredScopes]);
		expect(returnTo(2)).toBe(returnTo(0));
		// Rejected a third time: nothing more is started.
		expect(await resumeLogin(rejectedAt(2), false)).toEqual(failed);
		expect(mocks.login).toHaveBeenCalledTimes(3);
	});

	it('goes on to the last try when a retry from the page is rejected at once too', async () => {
		await login(ALICE, { groups: true, scopes: [blueskyPostingScope] });
		mocks.login.mockRejectedValueOnce(invalidScope());
		expect(await resumeLogin(rejectedAt(0), false)).toBeNull();
		expect(scopes().slice(1)).toEqual([[...requiredScopes, ...JOIN_SCOPES], requiredScopes]);
		expect(returnTo(2)).toBe(returnTo(0));
	});

	it('is retried when it was started on the page while it still showed an earlier failure', async () => {
		vi.stubGlobal('location', new URL(`${GROUP_PAGE}&error=auth_failed&error_code=access_denied`));
		await login(ALICE, { groups: true, scopes: [blueskyPostingScope] });
		expect(returnTo()).not.toContain('error');
		expect(await resumeLogin(rejectedAt(0), false)).toBeNull();
		expect(mocks.login).toHaveBeenCalledTimes(2);
	});

	it('says only what optional permission is missing once signed in without the group ones', async () => {
		await login(ALICE, { groups: true, scopes: [blueskyPostingScope] });
		await resumeLogin(rejectedAt(0), false);
		await resumeLogin(rejectedAt(1), false);
		expect(await resumeLogin(new URL(returnTo(2)!, GROUP_PAGE), true)).toEqual({
			text: 'Bluesky posts could not be requested.',
			alert: false
		});
	});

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
		expect(returnTo()).toBe(UNMARKED);
	});
	it('leaves an ordinary log-in unmarked, so it shows no notice', async () => {
		await login('alice.test');
		expect(returnTo()).toBe(UNMARKED);
		expect(backAs(ALICE)).toBe('ask');
		expect(mocks.resolveHandle).not.toHaveBeenCalled();
	});
});
