import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AtprotoAuthConfig } from '@svelte-atproto/oauth/server';
import { GUEST_RESPONSE_SCOPE, GUEST_SCOPE, HOST_SCOPE, LEGACY_BETA_SCOPE } from './scopes';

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

afterEach(() => vi.unstubAllEnvs());

describe('the sign-in permissions the app declares', () => {
	it.each([undefined, '0', '1', 'metadata'])(
		'bundles replies only for enabled hosts (%s)',
		async (mode) => {
			vi.stubEnv('VITE_GUEST_RESPONSES', mode);
			const { getLoginScopes, scopes, requiredScopes, loginPermissions } =
				await import('#lib/atproto/settings.js');
			const { HOST_SCOPES, GUEST_SCOPES, hostScopes } = await import('./scopes');
			const base = [HOST_SCOPE, GUEST_SCOPE];
			const host = base;
			const metadata = mode === 'metadata' || mode === '1' ? [...base, GUEST_RESPONSE_SCOPE] : base;
			const allowed = 'did:plc:257wekqxg4hyapkq6k47igmp';
			vi.stubEnv('VITE_PRIVATE_INVITATION_HOST', allowed);
			expect(hostScopes(allowed)).toEqual(mode === '1' ? metadata : base);
			expect(hostScopes('did:plc:other')).toEqual(base);
			expect(hostScopes('flo-bit.dev')).toEqual(base);
			expect(await declared()).toEqual([...scopes, ...metadata, LEGACY_BETA_SCOPE]);
			expect(HOST_SCOPES).toEqual(host);
			expect(loginPermissions.find((p) => p.id === 'private-events')?.scopes).toEqual(host);
			expect(getLoginScopes(base)).toEqual([...requiredScopes, ...host]);
			expect(getLoginScopes([...base, GUEST_RESPONSE_SCOPE])).toEqual([...requiredScopes, ...host]);
			expect(GUEST_SCOPES).toEqual([GUEST_SCOPE]);
			expect(getLoginScopes(GUEST_SCOPES)).toEqual([...requiredScopes, GUEST_SCOPE]);
			expect(getLoginScopes([GUEST_RESPONSE_SCOPE])).toEqual(requiredScopes);
			expect(getLoginScopes([], { groups: true, meetings: true })).not.toContain(
				GUEST_RESPONSE_SCOPE
			);
		}
	);
	it('keep the old beta permission exactly as it was asked for', () => {
		expect(LEGACY_BETA_SCOPE).toBe(
			'repo:rsvp.atmo.actor.privateEventsBeta?action=create&action=update'
		);
	});
});
