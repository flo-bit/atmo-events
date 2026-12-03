import { beforeEach, describe, expect, it, vi } from 'vitest';

const inner = vi.fn();
const logout = vi.fn();
const restoreSession = vi.fn();
const getAuth = vi.fn(() => ({ handle: inner, api: { logout, restoreSession } }));
vi.mock('$app/env', () => ({ building: false, dev: false }));
vi.mock('#lib/atproto/server/oauth.js', () => ({ getAuth }));
vi.mock('#lib/atproto/server/origin.js', () => ({ restoreDevTunnelOrigin: vi.fn() }));

const { handle } = await import('./hooks.server');
const { LOGOUT_PATH } = await import('#lib/atproto/settings.js');

/** What the framework's own serializer writes: name, value and each option, in one line. */
const serialize = vi.fn(
	(name: string, value: string, options: Record<string, unknown>) =>
		`${name}=${value}; ${Object.entries(options)
			.map(([key, option]) => `${key}=${option}`)
			.join('; ')}`
);

async function respond(
	path: string,
	isRemoteRequest = false,
	response = new Response('ok'),
	method = 'GET',
	headers: Record<string, string> = {}
) {
	inner.mockResolvedValue(response);
	const url = new URL(`https://atmo.example${path}`);
	const event = {
		url,
		isRemoteRequest,
		request: new Request(url, { method, headers }),
		cookies: { serialize }
	};
	return handle({ event, resolve: vi.fn() } as never);
}

describe('response headers', () => {
	it('keeps an invite link’s page out of indexes and referrers', async () => {
		const response = await respond('/invite/aaaaaaaaaaaaaaaaaaaaaa');
		expect(response.headers.get('referrer-policy')).toBe('no-referrer');
		expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
	});

	it('does the same for a command’s answer, which is how a link is opened and answered', async () => {
		const response = await respond('/_app/remote/abc/openInvite', true);
		expect(response.headers.get('referrer-policy')).toBe('no-referrer');
		expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
	});

	it('also when the response’s own headers cannot be changed', async () => {
		const fixed = Response.redirect('https://atmo.example/elsewhere', 303);
		const response = await respond('/invite/aaaaaaaaaaaaaaaaaaaaaa', false, fixed);
		expect(response.status).toBe(303);
		expect(response.headers.get('location')).toBe('https://atmo.example/elsewhere');
		expect(response.headers.get('referrer-policy')).toBe('no-referrer');
	});

	it('leaves every other page as it was', async () => {
		const response = await respond('/events');
		expect(response.headers.get('referrer-policy')).toBeNull();
		expect(response.headers.get('x-robots-tag')).toBeNull();
	});
});

describe('signing out', () => {
	const CLEARED = [
		'did=; path=/; maxAge=0',
		'scope=; path=/; maxAge=0',
		'__Host-invite_pending=; path=/; httpOnly=true; secure=true; sameSite=lax; maxAge=0'
	];

	beforeEach(() => vi.clearAllMocks());

	it('clears this browser’s sign-in and its pending invitation', async () => {
		const response = await respond(LOGOUT_PATH, false, undefined, 'POST', {
			origin: 'https://atmo.example',
			'sec-fetch-site': 'same-origin'
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
		expect(response.headers.getSetCookie()).toEqual(CLEARED);
	});

	it('keeps the grant and the stored session, which the host’s invite links act with', async () => {
		await respond(LOGOUT_PATH, false, undefined, 'POST');
		// The library's handle would restore the session and then revoke and delete it.
		expect(getAuth).not.toHaveBeenCalled();
		expect(inner).not.toHaveBeenCalled();
		expect(logout).not.toHaveBeenCalled();
	});

	it('refuses a sign-out sent from another site', async () => {
		for (const headers of [
			{ origin: 'https://evil.example' },
			{ 'sec-fetch-site': 'cross-site' }
		] as Record<string, string>[]) {
			const response = await respond(LOGOUT_PATH, false, undefined, 'POST', headers);
			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({ error: 'cross_origin_request' });
			expect(response.headers.getSetCookie()).toEqual([]);
		}
		expect(inner).not.toHaveBeenCalled();
	});

	it('leaves every other request to the library, and clears nothing there', async () => {
		for (const [path, method] of [
			[LOGOUT_PATH, 'GET'],
			['/oauth/login', 'POST'],
			['/invite/aaaaaaaaaaaaaaaaaaaaaa', 'GET'],
			['/events', 'GET']
		]) {
			inner.mockClear();
			const response = await respond(path, false, new Response('ok'), method);
			expect(inner).toHaveBeenCalledOnce();
			expect(response.headers.getSetCookie()).toEqual([]);
		}
	});
});
