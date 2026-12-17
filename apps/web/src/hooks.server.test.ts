import { env } from 'cloudflare:workers';
import { GUEST_RESPONSE_SCOPE, HOST_SCOPE } from '#lib/private-events/scopes.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const inner = vi.fn();
const logout = vi.fn();
const restoreSession = vi.fn();
const getAuth = vi.fn(() => ({ handle: inner, api: { logout, restoreSession } }));
vi.mock('$app/env', () => ({ building: false, dev: false }));
vi.mock('#lib/atproto/server/oauth.js', () => ({ getAuth }));
vi.mock('#lib/atproto/server/origin.js', () => ({ restoreDevTunnelOrigin: vi.fn() }));
const forgetPersonTokens = vi.fn();
vi.mock('#lib/groups/server/groups.js', () => ({ forgetPersonTokens }));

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
	headers: Record<string, string> = {},
	jar: Record<string, string> = {},
	body?: string
) {
	inner.mockResolvedValue(response);
	const url = new URL(`https://atmo.example${path}`);
	const event = {
		url,
		isRemoteRequest,
		request: new Request(url, { method, headers, body }),
		cookies: { serialize, get: (name: string) => jar[name] }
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

describe('signed account cookies', () => {
	afterEach(() => vi.unstubAllEnvs());
	it('only adds guest replies through a known host permission update, never initial login', async () => {
		const host = 'did:plc:257wekqxg4hyapkq6k47igmp';
		vi.stubEnv('VITE_PRIVATE_INVITATION_HOST', host);
		vi.stubEnv('VITE_GUEST_RESPONSES', '1');
		Object.assign(env, { COOKIE_SECRET: 'secret' });
		const cookie = await didCookie(host, 'secret');
		const post = async (path: string, did: string, input: unknown) =>
			(
				await respond(
					'/oauth/' + path,
					false,
					undefined,
					'POST',
					{ 'content-type': 'application/json' },
					{ did },
					JSON.stringify(input)
				)
			).status;
		const bundle = { scope: [HOST_SCOPE, GUEST_RESPONSE_SCOPE] };
		expect(await post('login', cookie, { handle: host })).toBe(400);
		expect(await post('login', cookie, { scope: `atproto ${HOST_SCOPE}` })).toBe(200);
		expect(
			await post('login', cookie, { scope: `atproto ${HOST_SCOPE} ${GUEST_RESPONSE_SCOPE}` })
		).toBe(400);
		expect(await post('permissions', await didCookie('did:plc:other', 'secret'), bundle)).toBe(400);
		expect(
			await post('permissions', cookie, { scope: HOST_SCOPE, previousScope: GUEST_RESPONSE_SCOPE })
		).toBe(400);
		expect(await post('permissions', cookie, { scope: GUEST_RESPONSE_SCOPE })).toBe(400);
		expect(await post('permissions', cookie, bundle)).toBe(200);
		vi.stubEnv('VITE_GUEST_RESPONSES', 'metadata');
		expect(await post('permissions', cookie, bundle)).toBe(400);
		expect(await post('permissions', cookie, { scope: HOST_SCOPE })).toBe(200);
	});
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

	/** A `did` cookie as the sign-in library signs it. */
	async function didCookie(did: string, secret: string): Promise<string> {
		const value = JSON.stringify({ version: 1, did, sessionId: 's', expiresAt: Date.now() + 1e6 });
		const key = await crypto.subtle.importKey(
			'raw',
			new TextEncoder().encode(secret),
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign']
		);
		const signature = new Uint8Array(
			await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value))
		);
		const text = btoa(String.fromCharCode(...signature));
		return `${value}.${text.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
	}

	it('forgets the group host tokens kept for the person signed out, and only theirs', async () => {
		Object.assign(env, { COOKIE_SECRET: 'the-secret' });
		const out = (did: string) => respond(LOGOUT_PATH, false, undefined, 'POST', {}, { did });
		await out(await didCookie('did:plc:alice', 'the-secret'));
		expect(forgetPersonTokens).toHaveBeenCalledExactlyOnceWith('did:plc:alice');
		// One this site did not sign names no one.
		forgetPersonTokens.mockClear();
		await out(await didCookie('did:plc:bob', 'another-secret'));
		await out('{"did":"did:plc:bob"}.');
		expect(forgetPersonTokens).not.toHaveBeenCalled();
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
			const response = await respond(
				path,
				false,
				new Response('ok'),
				method,
				{ 'content-type': 'application/x-www-form-urlencoded' },
				{},
				method === 'POST' ? 'scope=atproto' : undefined
			);
			expect(inner).toHaveBeenCalledOnce();
			expect(response.headers.getSetCookie()).toEqual([]);
		}
	});
});
