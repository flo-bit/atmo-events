import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AtprotoAuthConfig } from '@svelte-atproto/oauth/server';
import { scopes } from '#lib/atproto/settings.js';
import { HOST_SCOPES, LEGACY_BETA_SCOPE } from './scopes';

const mocks = vi.hoisted(() => ({
	create: vi.fn<(config: AtprotoAuthConfig) => unknown>(() => ({ api: {}, handlers: {} }))
}));
vi.mock('@svelte-atproto/oauth/server', () => ({ createAtprotoAuth: mocks.create }));

async function declared() {
	const { env } = await import('cloudflare:workers');
	Object.assign(env, {
		OAUTH_PUBLIC_URL: 'https://atmo.example',
		COOKIE_SECRET: 'secret',
		CLIENT_ASSERTION_KEY: 'private-key'
	});
	const { getAuth } = await import('#lib/atproto/server/oauth.js');
	getAuth();
	return (mocks.create.mock.calls[0][0] as AtprotoAuthConfig).scope;
}

beforeEach(() => {
	vi.resetModules();
	vi.clearAllMocks();
});

describe('the sign-in permissions the app declares', () => {
	it('always include private events, and the old beta permission for those who asked for it', async () => {
		expect(await declared()).toEqual([...scopes, ...HOST_SCOPES, LEGACY_BETA_SCOPE]);
	});
	it('keep the old beta permission exactly as it was asked for', () => {
		expect(LEGACY_BETA_SCOPE).toBe(
			'repo:rsvp.atmo.actor.privateEventsBeta?action=create&action=update'
		);
	});
});
