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
	ALLOW_SIGNUP,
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
	get canPostToBluesky() {
		return page.data?.canPostToBluesky === true;
	}
};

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
	return oauthLogin(normalized, {
		scope: getLoginScopes(options?.scopes, options),
		saveReturnTo: REDIRECT_TO_LAST_PAGE_ON_LOGIN,
		...(returnTo ? { returnTo } : {})
	});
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
	return oauthSignup({
		scope: getLoginScopes(options?.scopes ?? [...HOST_SCOPES, blueskyPostingScope], options),
		saveReturnTo: REDIRECT_TO_LAST_PAGE_ON_LOGIN
	});
}
