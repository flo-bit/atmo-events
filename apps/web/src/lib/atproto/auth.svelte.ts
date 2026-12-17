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
	logout as oauthLogout,
	signup as oauthSignup,
	requestPermissions
} from '@svelte-atproto/oauth/client';
import {
	arrival,
	clearAttempt,
	nextRetry,
	optionalPermissions,
	rejectedForScope,
	rememberAttempt,
	requiredScopesFor,
	takeAttempt,
	withoutAuthError,
	type LoginAttempt
} from './login-retry';
import {
	ALLOW_SIGNUP,
	LOGOUT_PATH,
	REDIRECT_TO_LAST_PAGE_ON_LOGIN,
	getLoginScopes,
	blueskyPostingScope,
	type LoginContext
} from './settings';
import { signInReturnTo } from '../groups/ask-access';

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
	get reporting() {
		return page.data?.reporting;
	},
	get canPostToBluesky() {
		return page.data?.canPostToBluesky === true;
	}
};

/** Signs out, at the address the server takes a sign-out at. Rejects when it did not work. */
export function logout() {
	return oauthLogout({ logoutPath: LOGOUT_PATH });
}

/** Starts a sign-in (or, without a handle, a sign-up) and navigates to the person's server. */
function begin(handle: string | undefined, scope: string[], returnTo: string) {
	const options = { scope, saveReturnTo: REDIRECT_TO_LAST_PAGE_ON_LOGIN, returnTo };
	return handle === undefined ? oauthSignup(options) : oauthLogin(handle, options);
}

/** Starts it and, if the server rejects the request for its scopes at once, starts it again with
 *  less (`nextRetry`): the required permissions only, then, for a group's sign-in, without the
 *  group permissions. */
async function start(
	handle: string | undefined,
	scope: string[],
	context: LoginContext,
	returnTo?: string
) {
	const attempt: LoginAttempt = {
		...(handle === undefined ? {} : { handle }),
		meetings: context.meetings === true,
		groups: context.groups === true,
		// What the page itself needs is not optional, though a permission it shares a scope with is:
		// a group's sign-in asks for private events' guest scope, which members-only events take.
		optional: optionalPermissions(scope.filter((s) => !requiredScopesFor(context).includes(s))),
		// The address bar's page, as the OAuth library takes it by default, but not as it is: it may
		// still carry an earlier attempt's error. A group's "Sign in to join" names its own.
		returnTo: returnTo ?? withoutAuthError(new URL(location.href)),
		retried: false,
		at: Date.now()
	};
	// Kept for the page they come back to: the server may only reject it there.
	rememberAttempt(attempt);
	try {
		let current = attempt;
		let asked = scope;
		for (;;) {
			try {
				await begin(handle, asked, attempt.returnTo);
				return;
			} catch (error) {
				const next = rejectedForScope(error) ? nextRetry(current) : null;
				if (!next) throw error;
				current = next.attempt;
				asked = next.scope;
				rememberAttempt(current);
			}
		}
	} catch (error) {
		// Nothing is under way any more, so there is nothing for a later page to resume or report.
		clearAttempt();
		throw error;
	}
}

/** A line for the person: an alert when something failed. */
export interface LoginNotice {
	text: string;
	alert: boolean;
}

const SIGN_IN_FAILED: LoginNotice = { text: 'Could not sign in. Try again.', alert: true };

/** Call once on arriving at a page. Except on custom invitations, a sign-in rejected for its
 *  scopes is started again with less (`nextRetry`). Resolves to a line to show: that a sign-in
 *  failed, or what someone now signed in could not be asked for. Else null. */
export async function resumeLogin(
	url: URL,
	signedIn: boolean,
	{ invitation = false }: { invitation?: boolean } = {}
): Promise<LoginNotice | null> {
	const attempt = takeAttempt();
	// Custom invitations show feedback only for the sign-in this tab started here.
	// Returning to one never launches another authorization without a fresh gesture.
	if (invitation && attempt?.returnTo !== withoutAuthError(url)) return null;
	const next = arrival(url, signedIn, attempt);
	if (next.kind === 'reduced') return { text: next.notice, alert: false };
	if (next.kind === 'failed' || (invitation && next.kind === 'retry')) return SIGN_IN_FAILED;
	if (next.kind !== 'retry') return null;
	// As `start` does: a retry its server rejects at once for its scopes goes on to the next.
	let current = next.attempt;
	for (;;) {
		const retry = nextRetry(current);
		if (!retry) {
			clearAttempt();
			return SIGN_IN_FAILED;
		}
		current = { ...retry.attempt, at: Date.now() };
		rememberAttempt(current);
		try {
			await begin(current.handle, retry.scope, current.returnTo);
			return null;
		} catch (error) {
			if (!rejectedForScope(error)) {
				clearAttempt();
				return SIGN_IN_FAILED;
			}
		}
	}
}

/** `did` is the account picked in the log-in, when it was picked rather than typed. */
export async function login(
	handle: string,
	options?: LoginContext & { scopes?: readonly string[]; did?: string }
) {
	let normalized = handle.trim().replace(/^@/, '');
	if (!normalized.startsWith('did:') && !normalized.includes('.') && normalized.length > 3) {
		normalized += '.bsky.social';
	}
	const returnTo = options?.groups ? await signInReturnTo(options.did ?? normalized) : undefined;
	return start(normalized, getLoginScopes(options?.scopes, options), options ?? {}, returnTo);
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
