// A sign-in that the person's server rejects for its scopes (`invalid_scope`) is tried once more
// with the required permissions only. A server that knows about private events but cannot resolve
// their declaration refuses the whole request, and nobody could sign in there otherwise.
//
// The rejection arrives in one of two ways: at once, as `code` on the error from starting the
// sign-in, or after a trip to the server, as `?error=auth_failed&error_code=invalid_scope` on the
// page the person comes back to. The attempt is kept in this tab's sessionStorage in between: who,
// what was asked for, and whether the one retry is spent.
import { getLoginScopes, loginPermissions, type LoginContext } from './settings.ts';

const KEY = 'atmo:login-attempt';
/** Longer than an authorization flow lives (10 minutes), and no longer than needed. */
const MAX_AGE_MS = 15 * 60_000;

export interface LoginAttempt {
	/** Absent for a sign-up. */
	handle?: string;
	meetings: boolean;
	/** Labels of the optional permissions asked for; empty when there were none. */
	optional: string[];
	/** The one retry is spent. */
	retried: boolean;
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

/** Whether an attempt may be tried again with less: only once, and only if it asked for more. */
export function mayRetry(attempt: LoginAttempt): boolean {
	return !attempt.retried && attempt.optional.length > 0;
}

/** What the retry asks for: the required permissions, and the page's own (meetings). */
export function requiredScopesFor(context: LoginContext): string[] {
	return getLoginScopes([], context);
}

/** Where the retry comes back to: the page, without the failed attempt's error. */
export function withoutAuthError(url: URL): string {
	const clean = new URL(url);
	clean.searchParams.delete('error');
	clean.searchParams.delete('error_code');
	return clean.pathname + clean.search;
}

/** One short line for someone signed in with less than they asked for. */
export function reducedLoginNotice(optional: readonly string[]): string {
	return `${optional.join(' and ')} could not be requested.`;
}

export type Arrival =
	| { kind: 'none' }
	/** Signed in after the retry: say what is missing. */
	| { kind: 'reduced'; notice: string }
	/** Rejected for its scopes, and not retried yet. */
	| { kind: 'retry'; attempt: LoginAttempt; returnTo: string };

/** What to do on arriving at a page, given the attempt this tab made (already taken). */
export function arrival(url: URL, signedIn: boolean, attempt: LoginAttempt | null): Arrival {
	if (!attempt) return { kind: 'none' };
	if (signedIn) {
		return attempt.retried && attempt.optional.length > 0
			? { kind: 'reduced', notice: reducedLoginNotice(attempt.optional) }
			: { kind: 'none' };
	}
	if (url.searchParams.get('error_code') !== 'invalid_scope' || !mayRetry(attempt)) {
		return { kind: 'none' };
	}
	return { kind: 'retry', attempt, returnTo: withoutAuthError(url) };
}
