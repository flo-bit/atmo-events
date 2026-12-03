import { describe, expect, it, vi } from 'vitest';

const inner = vi.fn();
vi.mock('$app/env', () => ({ building: false, dev: false }));
vi.mock('#lib/atproto/server/oauth.js', () => ({ getAuth: () => ({ handle: inner }) }));
vi.mock('#lib/atproto/server/origin.js', () => ({ restoreDevTunnelOrigin: vi.fn() }));

const { handle } = await import('./hooks.server');

async function respond(path: string, isRemoteRequest = false, response = new Response('ok')) {
	inner.mockResolvedValue(response);
	const event = { url: new URL(`https://atmo.example${path}`), isRemoteRequest };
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
