import { describe, expect, it } from 'vitest';
import {
	arrival,
	clearAttempt,
	mayRetry,
	optionalPermissions,
	rejectedForScope,
	rememberAttempt,
	requiredScopesFor,
	takeAttempt,
	withoutAuthError,
	type LoginAttempt
} from './login-retry';
import { blueskyPostingScope, requiredScopes } from './settings';
import { CONNECTION_SCOPE } from '../meet/connection';
import { HOST_SCOPES } from '../private-events/scopes';

function storage(initial?: string) {
	const items = new Map<string, string>(initial ? [['atmo:login-attempt', initial]] : []);
	return {
		items,
		getItem: (key: string) => items.get(key) ?? null,
		setItem: (key: string, value: string) => void items.set(key, value),
		removeItem: (key: string) => void items.delete(key)
	};
}
const NOW = 1_800_000_000_000;
const attempt = (over: Partial<LoginAttempt> = {}): LoginAttempt => ({
	handle: 'alice.test',
	meetings: false,
	optional: ['Private events'],
	returnTo: '/events?tag=x',
	retried: false,
	at: NOW,
	...over
});
const at = (path: string) => new URL(path, 'https://atmo.rsvp');
const REJECTED = '/events?tag=x&error=auth_failed&error_code=invalid_scope';

describe('what a sign-in asked for beyond the required permissions', () => {
	it('names private events and Bluesky posts as the login dialog does', () => {
		expect(optionalPermissions([...requiredScopes, ...HOST_SCOPES, blueskyPostingScope])).toEqual([
			'Private events',
			'Bluesky posts'
		]);
		expect(optionalPermissions([...requiredScopes, HOST_SCOPES[1]])).toEqual(['Private events']);
	});
	it('is nothing for the required permissions, with or without meetings', () => {
		expect(optionalPermissions(requiredScopes)).toEqual([]);
		expect(optionalPermissions([...requiredScopes, CONNECTION_SCOPE])).toEqual([]);
	});
});

describe('the retry request', () => {
	it('asks for the required permissions only, keeping what the page itself needs', () => {
		expect(requiredScopesFor({})).toEqual(requiredScopes);
		expect(requiredScopesFor({ meetings: true })).toEqual([...requiredScopes, CONNECTION_SCOPE]);
	});
	it('recognizes only the invalid_scope code', () => {
		expect(rejectedForScope(Object.assign(new Error('x'), { code: 'invalid_scope' }))).toBe(true);
		expect(rejectedForScope(Object.assign(new Error('x'), { code: 'invalid_request' }))).toBe(
			false
		);
		expect(rejectedForScope(new Error('invalid_scope'))).toBe(false);
		expect(rejectedForScope(null)).toBe(false);
	});
	it('is allowed once, and only when optional permissions were asked for', () => {
		expect(mayRetry(attempt())).toBe(true);
		expect(mayRetry(attempt({ retried: true }))).toBe(false);
		expect(mayRetry(attempt({ optional: [] }))).toBe(false);
	});
	it('comes back to the same page without the failed attempt’s error', () => {
		expect(withoutAuthError(at(REJECTED))).toBe('/events?tag=x');
		expect(withoutAuthError(at('/?error=auth_failed&error_code=invalid_scope'))).toBe('/');
	});
	it('writes a page’s address the same way with and without the error', () => {
		for (const path of [
			'/events?q=a+b&tag=%C3%A9',
			'/p/alice.test/e/3k?asked=did%3Aplc%3Aa',
			'/'
		]) {
			const back = at(path);
			back.searchParams.set('error', 'auth_failed');
			back.searchParams.set('error_code', 'invalid_scope');
			expect(withoutAuthError(back)).toBe(withoutAuthError(at(path)));
		}
	});
});

describe('the remembered attempt', () => {
	it('is read once', () => {
		const store = storage();
		rememberAttempt(attempt(), store);
		expect(takeAttempt(NOW + 1000, store)).toEqual(attempt());
		expect(takeAttempt(NOW + 1000, store)).toBeNull();
	});
	it('is dropped when old, from the future, or not what was stored', () => {
		expect(takeAttempt(NOW + 16 * 60_000, storage(JSON.stringify(attempt())))).toBeNull();
		expect(takeAttempt(NOW - 1, storage(JSON.stringify(attempt())))).toBeNull();
		for (const bad of [
			'{',
			'null',
			'[]',
			JSON.stringify({ ...attempt(), retried: 'no' }),
			JSON.stringify({ ...attempt(), optional: [1] }),
			JSON.stringify({ ...attempt(), handle: 5 }),
			JSON.stringify({ ...attempt(), returnTo: undefined })
		]) {
			const store = storage(bad);
			expect(takeAttempt(NOW, store)).toBeNull();
			expect(store.items.size).toBe(0);
		}
	});
	it('can be dropped without being read', () => {
		const store = storage();
		rememberAttempt(attempt({ retried: true }), store);
		clearAttempt(store);
		expect(takeAttempt(NOW, store)).toBeNull();
	});
	it('does not break a sign-in when the browser has no storage', () => {
		const broken = {
			getItem: () => {
				throw new Error('denied');
			},
			setItem: () => {
				throw new Error('denied');
			},
			removeItem: () => {
				throw new Error('denied');
			}
		};
		expect(() => rememberAttempt(attempt(), broken)).not.toThrow();
		expect(takeAttempt(NOW, broken)).toBeNull();
		expect(() => clearAttempt(broken)).not.toThrow();
		expect(() => rememberAttempt(attempt(), undefined)).not.toThrow();
	});
});

describe('arriving at a page', () => {
	const none = { kind: 'none' };
	const failed = { kind: 'failed' };

	it('retries a sign-in the server rejected for its scopes', () => {
		expect(arrival(at(REJECTED), false, attempt())).toEqual({ kind: 'retry', attempt: attempt() });
	});
	it('never retries a second time, and says the sign-in failed', () => {
		expect(arrival(at(REJECTED), false, attempt({ retried: true }))).toEqual(failed);
	});
	it('does not retry when nothing optional was asked for', () => {
		expect(arrival(at(REJECTED), false, attempt({ optional: [] }))).toEqual(failed);
	});
	it('retries only on the page the attempt comes back to', () => {
		for (const elsewhere of [
			'/events?error=auth_failed&error_code=invalid_scope',
			'/create?tag=x&error=auth_failed&error_code=invalid_scope',
			'/?error=auth_failed&error_code=invalid_scope'
		]) {
			expect(arrival(at(elsewhere), false, attempt())).toEqual(failed);
		}
	});
	it('does not retry on the scope code alone, without the failed outcome', () => {
		expect(arrival(at('/events?tag=x&error_code=invalid_scope'), false, attempt())).toEqual(none);
		expect(
			arrival(at('/events?tag=x&error=auth_denied&error_code=invalid_scope'), false, attempt())
		).toEqual(none);
	});
	it('says so when a sign-in failed for another reason, or without an attempt of this tab', () => {
		expect(arrival(at('/?error=auth_failed'), false, attempt({ returnTo: '/' }))).toEqual(failed);
		expect(
			arrival(at('/events?tag=x&error=auth_failed&error_code=invalid_request'), false, attempt())
		).toEqual(failed);
		expect(arrival(at(REJECTED), false, null)).toEqual(failed);
		expect(arrival(at('/?error=auth_failed'), false, null)).toEqual(failed);
	});
	it('says nothing when the person said no at their server, or about other outcomes', () => {
		expect(arrival(at('/?error=auth_denied&error_code=access_denied'), false, attempt())).toEqual(
			none
		);
		expect(arrival(at('/?error=auth_denied'), false, null)).toEqual(none);
		expect(arrival(at('/?error=permissions_missing'), false, null)).toEqual(none);
		expect(arrival(at('/events'), false, attempt())).toEqual(none);
	});
	it('tells someone who got in on the retry what could not be requested, wherever they land', () => {
		expect(arrival(at('/p/alice.test'), true, attempt({ retried: true }))).toEqual({
			kind: 'reduced',
			notice: 'Private events could not be requested.'
		});
		expect(
			arrival(
				at('/events'),
				true,
				attempt({ retried: true, optional: ['Private events', 'Bluesky posts'] })
			)
		).toEqual({
			kind: 'reduced',
			notice: 'Private events and Bluesky posts could not be requested.'
		});
		expect(
			arrival(at('/events'), true, attempt({ retried: true, optional: ['A', 'B', 'C'] }))
		).toEqual({ kind: 'reduced', notice: 'A, B, and C could not be requested.' });
	});
	it('says nothing to someone signed in: after an ordinary sign-in, or on an address with an error', () => {
		expect(arrival(at('/events'), true, attempt())).toEqual(none);
		expect(arrival(at(REJECTED), true, attempt())).toEqual(none);
		expect(arrival(at('/?error=auth_failed'), true, null)).toEqual(none);
	});
});
