import { describe, expect, it } from 'vitest';
import {
	arrival,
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
			JSON.stringify({ ...attempt(), handle: 5 })
		]) {
			const store = storage(bad);
			expect(takeAttempt(NOW, store)).toBeNull();
			expect(store.items.size).toBe(0);
		}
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
		expect(() => rememberAttempt(attempt(), undefined)).not.toThrow();
	});
});

describe('arriving at a page', () => {
	it('retries a sign-in the server rejected for its scopes', () => {
		expect(arrival(at(REJECTED), false, attempt())).toEqual({
			kind: 'retry',
			attempt: attempt(),
			returnTo: '/events?tag=x'
		});
	});
	it('never retries a second time', () => {
		expect(arrival(at(REJECTED), false, attempt({ retried: true }))).toEqual({ kind: 'none' });
	});
	it('does not retry when nothing optional was asked for', () => {
		expect(arrival(at(REJECTED), false, attempt({ optional: [] }))).toEqual({ kind: 'none' });
	});
	it('does not retry other failures, a denial, or an address without an attempt of this tab', () => {
		expect(arrival(at('/?error=auth_failed'), false, attempt())).toEqual({ kind: 'none' });
		expect(arrival(at('/?error=auth_failed&error_code=invalid_request'), false, attempt())).toEqual(
			{ kind: 'none' }
		);
		expect(arrival(at('/?error=auth_denied&error_code=access_denied'), false, attempt())).toEqual({
			kind: 'none'
		});
		expect(arrival(at(REJECTED), false, null)).toEqual({ kind: 'none' });
	});
	it('tells someone who got in on the retry what could not be requested', () => {
		expect(arrival(at('/events'), true, attempt({ retried: true }))).toEqual({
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
	});
	it('says nothing after an ordinary sign-in, and does not retry someone who is signed in', () => {
		expect(arrival(at('/events'), true, attempt())).toEqual({ kind: 'none' });
		expect(arrival(at(REJECTED), true, attempt())).toEqual({ kind: 'none' });
	});
});
