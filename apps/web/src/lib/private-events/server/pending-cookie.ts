// The pending invitation's cookie: its name and flags, apart from what proves it
// (./invite-store.ts) and what sets it (./invites.ts), so the request hook can clear it at
// sign-out without loading either.
import { dev } from '$app/env';

export const RECEIPT_COOKIE = dev ? 'guest_receipt' : '__Host-guest_receipt';
export const PENDING_COOKIE = dev ? 'invite_pending' : '__Host-invite_pending';

/** The same when it is set and when it is deleted. */
export const PENDING_COOKIE_FLAGS = {
	path: '/',
	httpOnly: true,
	secure: !dev,
	sameSite: 'lax'
} as const;

/** A `set-cookie` value that removes it, for a response the framework adds no cookies to. */
export function clearedPendingCookie(cookies: {
	serialize(name: string, value: string, options: Record<string, unknown>): string;
}): string {
	return cookies.serialize(PENDING_COOKIE, '', { ...PENDING_COOKIE_FLAGS, maxAge: 0 });
}
