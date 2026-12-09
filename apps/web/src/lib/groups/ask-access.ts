// Sends the person to their own server to let atmo act for them in groups, and back to the page
// they are on, with their DID in the address so the page can tell what their server answered.
import type { Handle } from '@atcute/lexicons';
import { isDid } from '@atcute/lexicons/syntax';
import { requestPermissions } from '@svelte-atproto/oauth/client';
import { resolveHandle } from '@svelte-atproto/oauth/helper';
import { withoutAuthError } from '#lib/atproto/login-retry.js';
import { atprotoNetwork } from '#lib/atproto/network.js';
import { JOIN_SCOPES } from './scopes';
import { askedReturnTo } from './permissions-asked';

export async function askGroupAccess(did: string): Promise<void> {
	const back = location.pathname + location.search;
	await requestPermissions([...JOIN_SCOPES], { returnTo: askedReturnTo(back, did) });
}

/** Where the sign-in a group's "Sign in to join" starts comes back to, which asks for the group
 *  permissions too: marked as above for the account signing in, so a server that drops them is
 *  told so on that first return, not after a second trip. Unmarked when the account isn't found.
 *  Without an earlier attempt's error, as every sign-in's return is, so a retry knows it. */
export async function signInReturnTo(account: string): Promise<string | undefined> {
	try {
		const did = isDid(account)
			? account
			: await resolveHandle({ handle: account as Handle, network: atprotoNetwork() });
		return askedReturnTo(withoutAuthError(new URL(location.href)), did);
	} catch {
		return undefined;
	}
}
