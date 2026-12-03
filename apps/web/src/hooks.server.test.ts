import { describe, expect, it, vi } from 'vitest';

const inner = vi.fn();
vi.mock('$app/env', () => ({ building: false, dev: false }));
vi.mock('#lib/atproto/server/oauth.js', () => ({ getAuth: () => ({ handle: inner }) }));
vi.mock('#lib/atproto/server/origin.js', () => ({ restoreDevTunnelOrigin: vi.fn() }));

const { handle } = await import('./hooks.server');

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
	method = 'GET'
) {
	inner.mockResolvedValue(response);
	const url = new URL(`https://atmo.example${path}`);
	const event = {
		url,
		isRemoteRequest,
		request: new Request(url, { method }),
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
	const PENDING =
		'__Host-invite_pending=; path=/; httpOnly=true; secure=true; sameSite=lax; maxAge=0';

	it('ends a pending invitation, so the next person at this browser does not come by it', async () => {
		const response = await respond('/oauth/logout', false, Response.json({ ok: true }), 'POST');
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
		expect(response.headers.getSetCookie()).toEqual([PENDING]);
	});

	it('keeps the cookies the sign-out itself clears', async () => {
		const answered = new Response('{"ok":true}', {
			headers: [
				['set-cookie', 'did=; Max-Age=0; Path=/'],
				['set-cookie', 'scope=; Max-Age=0; Path=/']
			]
		});
		const response = await respond('/oauth/logout', false, answered, 'POST');
		expect(response.headers.getSetCookie()).toEqual([
			'did=; Max-Age=0; Path=/',
			'scope=; Max-Age=0; Path=/',
			PENDING
		]);
	});

	it('leaves it when the sign-out failed, and they are still signed in', async () => {
		const failed = Response.json({ message: 'Unable to sign out. Try again.' }, { status: 503 });
		const response = await respond('/oauth/logout', false, failed, 'POST');
		expect(response.status).toBe(503);
		expect(response.headers.getSetCookie()).toEqual([]);
	});

	it('touches it on no other request', async () => {
		for (const [path, method] of [
			['/oauth/logout', 'GET'],
			['/oauth/login', 'POST'],
			['/invite/aaaaaaaaaaaaaaaaaaaaaa', 'GET'],
			['/events', 'GET']
		]) {
			const response = await respond(path, false, new Response('ok'), method);
			expect(response.headers.getSetCookie()).toEqual([]);
		}
	});
});
