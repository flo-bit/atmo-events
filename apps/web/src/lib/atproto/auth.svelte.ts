import type { AppBskyActorDefs } from '@atcute/bluesky';
import type { Did } from '@atcute/lexicons';
import {
	PREFERRED_CLIENT_COLLECTION,
	PREFERRED_CLIENT_SCOPE,
	type PreferredSocialClient
} from '@atmo-dev/kit/social';
import { page } from '$app/state';
import { preferredClientCache } from './preferred-client.svelte';
import { CONNECTION_SCOPE, connectionCapability } from '../meet/connection';
import { HOST_SCOPES } from '../private-events/scopes';
import {
	login as oauthLogin,
	signup as oauthSignup,
	requestPermissions
} from '@svelte-atproto/oauth/client';
export { logout } from '@svelte-atproto/oauth/client';
import {
	arrival,
	mayRetry,
	optionalPermissions,
	rejectedForScope,
	rememberAttempt,
	requiredScopesFor,
	takeAttempt,
	type LoginAttempt
} from './login-retry';
import {
	ALLOW_SIGNUP,
	REDIRECT_TO_LAST_PAGE_ON_LOGIN,
	getLoginScopes,
	blueskyPostingScope,
	type LoginContext
} from './settings';

export const user = {
	get profile() {
		return (page.data?.profile as AppBskyActorDefs.ProfileViewDetailed | null) ?? null;
	},
	get isLoggedIn() {
		return !!page.data?.did;
	},
	get did() {
		return (page.data?.did as Did | null) ?? null;
	},
	get preferredSocialClient(): PreferredSocialClient | null {
		return preferredClientCache.value(user.did);
	},
	get canPostToBluesky() {
		return page.data?.canPostToBluesky === true;
	}
};

/** Starts a sign-in (or, without a handle, a sign-up) and navigates to the person's server. */
function begin(handle: string | undefined, scope: string[], returnTo?: string) {
	const options = {
		scope,
		saveReturnTo: REDIRECT_TO_LAST_PAGE_ON_LOGIN,
		...(returnTo ? { returnTo } : {})
	};
	return handle === undefined ? oauthSignup(options) : oauthLogin(handle, options);
}

/** Starts it and, if the server rejects the request for its scopes at once, starts it one more
 *  time with the required permissions only. Never a third time. */
async function start(handle: string | undefined, scope: string[], context: LoginContext) {
	const attempt: LoginAttempt = {
		...(handle === undefined ? {} : { handle }),
		meetings: context.meetings === true,
		optional: optionalPermissions(scope),
		retried: false,
		at: Date.now()
	};
	// Kept for the page they come back to: the server may only reject it there.
	rememberAttempt(attempt);
	try {
		await begin(handle, scope);
	} catch (error) {
		if (!rejectedForScope(error) || !mayRetry(attempt)) throw error;
		rememberAttempt({ ...attempt, retried: true });
		await begin(handle, requiredScopesFor(context));
	}
}

/** Call once on arriving at a page. A sign-in that came back rejected for its scopes is started
 *  again with the required permissions only, once. Resolves to a line to show the person when
 *  they are now signed in with less than they asked for, else null. */
export async function resumeLogin(url: URL, signedIn: boolean): Promise<string | null> {
	const next = arrival(url, signedIn, takeAttempt());
	if (next.kind === 'reduced') return next.notice;
	if (next.kind !== 'retry') return null;
	const { attempt, returnTo } = next;
	rememberAttempt({ ...attempt, retried: true, at: Date.now() });
	await begin(attempt.handle, requiredScopesFor({ meetings: attempt.meetings }), returnTo);
	return null;
}

export function login(handle: string, options?: LoginContext & { scopes?: readonly string[] }) {
	let normalized = handle.trim().replace(/^@/, '');
	if (!normalized.startsWith('did:') && !normalized.includes('.') && normalized.length > 3) {
		normalized += '.bsky.social';
	}
	return start(normalized, getLoginScopes(options?.scopes, options), options ?? {});
}

/** Incrementally authorize this setting without dropping any prior request tokens. */
export function authorizePreferredSocialClient() {
	return requestPermissions(PREFERRED_CLIENT_SCOPE, {
		requirements: [
			{ type: 'repo', collection: PREFERRED_CLIENT_COLLECTION, action: 'create' },
			{ type: 'repo', collection: PREFERRED_CLIENT_COLLECTION, action: 'update' }
		],
		saveReturnTo: true
	});
}

/** Existing sessions can add meeting writes without another ordinary login. */
export function authorizeMeetings() {
	return requestPermissions(CONNECTION_SCOPE, {
		requirements: [connectionCapability],
		saveReturnTo: true
	});
}

/** Without a selection, asks for every optional permission, as the dialog does by default. */
export function signup(options?: LoginContext & { scopes?: readonly string[] }) {
	if (!ALLOW_SIGNUP) throw new Error('Signup is not enabled');
	return start(
		undefined,
		getLoginScopes(options?.scopes ?? [...HOST_SCOPES, blueskyPostingScope], options),
		options ?? {}
	);
}
