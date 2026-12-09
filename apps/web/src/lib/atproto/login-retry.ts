// A sign-in that the person's server rejects for its scopes (`invalid_scope`) is tried once more
// with the required permissions only. A server that knows about private events but cannot resolve
// their declaration refuses the whole request, and nobody could sign in there otherwise.
//
// A group's "Sign in to join" counts the group permissions as required. If the server rejects
// those too, the last try leaves them out: the person is signed in, and the group's page they
// come back to says their server did not give atmo the group permissions (./ask-access.ts marks
// the return for that). So at most two retries, never a third.
//
// The rejection arrives in one of two ways: at once, as `code` on the error from starting the
// sign-in, or after a trip to the server, as `?error=auth_failed&error_code=invalid_scope` on the
// page the person comes back to. The attempt is kept in this tab's sessionStorage in between: who,
// what was asked for, where it comes back to, and whether the one retry is spent. It is removed
// when read, and when a sign-in could not be started.
import { getLoginScopes, loginPermissions, type LoginContext } from './settings.ts';

const KEY = 'atmo:login-attempt';
/** Longer than an authorization flow lives (10 minutes), and no longer than needed. */
const MAX_AGE_MS = 15 * 60_000;

export interface LoginAttempt {
	/** Absent for a sign-up. */
	handle?: string;
	meetings: boolean;
	groups?: boolean;
	/** Labels of the optional permissions asked for; empty when there were none. */
	optional: string[];
	/** The page it comes back to, without an earlier attempt's error (`withoutAuthError`). */
	returnTo: string;
	/** The one retry is spent. */
	retried: boolean;
	/** The last retry, without the group permissions, is spent. */
	withoutGroups?: boolean;
	at: number;
}

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Absent where there is no browser, and when the browser refuses storage. */
function tabStorage(): Storage | undefined {
	try {
		return globalThis.sessionStorage;
	} catch {
		return undefined;
	}
}

/** The optional permissions in a requested scope, by the names the login dialog gives them. */
export function optionalPermissions(scope: readonly string[]): string[] {
	return loginPermissions
		.filter((p) => !p.required && p.scopes.some((s) => scope.includes(s)))
		.map((p) => p.label);
}

export function rememberAttempt(attempt: LoginAttempt, storage = tabStorage()): void {
	try {
		storage?.setItem(KEY, JSON.stringify(attempt));
	} catch {
		// Without storage there is no retry after a trip to the server; the sign-in itself works.
	}
}

/** After a sign-in that could not be started: nothing is under way that a later page could resume. */
export function clearAttempt(storage = tabStorage()): void {
	try {
		storage?.removeItem(KEY);
	} catch {
		// Nothing was stored either.
	}
}

/** The attempt, once: reading it removes it, so nothing replays it. */
export function takeAttempt(now = Date.now(), storage = tabStorage()): LoginAttempt | null {
	try {
		const raw = storage?.getItem(KEY);
		storage?.removeItem(KEY);
		const value = raw ? (JSON.parse(raw) as Partial<LoginAttempt> | null) : null;
		if (
			!value ||
			(value.handle !== undefined && typeof value.handle !== 'string') ||
			typeof value.meetings !== 'boolean' ||
			(value.groups !== undefined && typeof value.groups !== 'boolean') ||
			(value.withoutGroups !== undefined && typeof value.withoutGroups !== 'boolean') ||
			typeof value.returnTo !== 'string' ||
			!Array.isArray(value.optional) ||
			value.optional.some((label) => typeof label !== 'string') ||
			typeof value.retried !== 'boolean' ||
			typeof value.at !== 'number' ||
			now - value.at > MAX_AGE_MS ||
			value.at > now
		)
			return null;
		return value as LoginAttempt;
	} catch {
		return null;
	}
}

/** The error a rejected start carries, per the OAuth library: `code` is the server's OAuth code. */
export function rejectedForScope(error: unknown): boolean {
	return (error as { code?: unknown } | null)?.code === 'invalid_scope';
}

/** What the retry asks for: the required permissions and the page's own. */
export function requiredScopesFor(context: LoginContext): string[] {
	return getLoginScopes([], context);
}

/** The next try with less, and the attempt to remember for it; null when none is left. First
 *  without the optional permissions, if any were asked for. Then, for a group's sign-in, without
 *  the group permissions too. */
export function nextRetry(
	attempt: LoginAttempt
): { attempt: LoginAttempt; scope: string[] } | null {
	if (!attempt.retried && attempt.optional.length > 0) {
		return { attempt: { ...attempt, retried: true }, scope: requiredScopesFor(attempt) };
	}
	if (attempt.groups && !attempt.withoutGroups) {
		return {
			attempt: { ...attempt, retried: true, withoutGroups: true },
			scope: requiredScopesFor({ ...attempt, groups: false })
		};
	}
	return null;
}

/** Whether an attempt may be tried again with less. */
export function mayRetry(attempt: LoginAttempt): boolean {
	return nextRetry(attempt) !== null;
}

/** A page's address without a failed attempt's error: where a sign-in started there comes back
 *  to. Always written the same way, so two of them can be compared. */
export function withoutAuthError(url: URL): string {
	const query = new URLSearchParams(url.search);
	query.delete('error');
	query.delete('error_code');
	const search = query.toString();
	return url.pathname + (search ? `?${search}` : '');
}

/** One short line for someone signed in with less than they asked for. */
export function reducedLoginNotice(optional: readonly string[]): string {
	const names = new Intl.ListFormat('en', { type: 'conjunction' }).format(optional);
	return `${names} could not be requested.`;
}

export type Arrival =
	| { kind: 'none' }
	/** Signed in after the retry: say what is missing. */
	| { kind: 'reduced'; notice: string }
	/** Rejected for its scopes, and not retried yet. */
	| { kind: 'retry'; attempt: LoginAttempt }
	/** A sign-in failed and is not tried again: say so. */
	| { kind: 'failed' };

/** What to do on arriving at a page, given the attempt this tab made (already taken). */
export function arrival(url: URL, signedIn: boolean, attempt: LoginAttempt | null): Arrival {
	if (signedIn) {
		// Wherever they landed: signing in from /login ends on their profile.
		return attempt?.retried && attempt.optional.length > 0
			? { kind: 'reduced', notice: reducedLoginNotice(attempt.optional) }
			: { kind: 'none' };
	}
	// `auth_denied` is the person saying no at their server, which needs no telling.
	if (url.searchParams.get('error') !== 'auth_failed') return { kind: 'none' };
	// Only this tab's own attempt, coming back to the page it left from: an address someone
	// passed on starts nothing.
	return attempt &&
		url.searchParams.get('error_code') === 'invalid_scope' &&
		withoutAuthError(url) === attempt.returnTo &&
		mayRetry(attempt)
		? { kind: 'retry', attempt }
		: { kind: 'failed' };
}
