import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AtprotoAuthConfig } from '@svelte-atproto/oauth/server';
import { scopes, signUpPDS } from '../settings';
import { dev } from '$app/env';
import { declaredHostScopes, LEGACY_BETA_SCOPE } from '../../private-events/scopes';

const mocks = vi.hoisted(() => ({
	create: vi.fn<(config: AtprotoAuthConfig) => unknown>(() => ({
		api: {},
		handlers: {},
		handle: () => {}
	})),
	d1: vi.fn<(binding: unknown, options?: unknown) => () => string>(() => () => 'd1-sessions')
}));
vi.mock('@svelte-atproto/oauth/server', () => ({ createAtprotoAuth: mocks.create }));
// The network every request of the library goes through: tested where it is made.
const LIMITED_NETWORK = { limited: true };
vi.mock('../../spaces/server/other-servers', () => ({ oauthNetwork: () => LIMITED_NETWORK }));
vi.mock('@svelte-atproto/oauth/server/stores/cloudflare', async (original) => ({
	...(await original<typeof import('@svelte-atproto/oauth/server/stores/cloudflare')>()),
	cloudflareD1Sessions: mocks.d1
}));
beforeEach(() => {
	vi.resetModules();
	vi.clearAllMocks();
});

describe('OAuth library configuration', () => {
	it('preserves origin, signing credentials, signup, port, and declared metadata scopes', async () => {
		const { env } = await import('cloudflare:workers');
		Object.assign(env, {
			OAUTH_PUBLIC_URL: 'https://atmo.example',
			COOKIE_SECRET: 'secret',
			CLIENT_ASSERTION_KEY: 'private-key'
		});
		const { getAuth } = await import('./oauth');
		expect(getAuth()).toBe(getAuth());
		expect(mocks.create).toHaveBeenCalledOnce();
		expect(mocks.create).toHaveBeenCalledWith(
			expect.objectContaining({
				origin: 'https://atmo.example',
				cookieSecret: 'secret',
				clientAssertionKey: 'private-key',
				scope: [...scopes, ...declaredHostScopes(), LEGACY_BETA_SCOPE],
				signupPDS: signUpPDS[dev ? 'development' : 'production'],
				devPort: 5454,
				redirectPath: '/oauth/callback'
			})
		);
	});
	it('selects the personal intake declaration for granted-only replay', async () => {
		const { env } = await import('cloudflare:workers');
		Object.assign(env, {
			REPORT_GROUP: 'did:plc:yk5bfk7xzezvcoyfr36wv2r3',
			REPORT_HANDLE: '@moderation.atmo.foundation',
			REPORT_PREVIOUS_ORIGINS: 'https://mod.atmo.works'
		});
		const { getAuth } = await import('./oauth');
		getAuth();
		const config = mocks.create.mock.calls[0][0];
		const intake =
			'space:tools.atmo.moderation.intake?authority=did:plc:yk5bfk7xzezvcoyfr36wv2r3&skey=self&collection=tools.atmo.moderation.appeal&collection=tools.atmo.moderation.report&action=create';
		expect(config.scope).toContain(intake);
		expect(config.replayGrantedScopes).toEqual([intake]);
		const rpc = 'rpc?aud=did:web:mod.atmo.works%23atmo_mod&lxm=tools.atmo.moderation.createReport';
		expect(config.scope).not.toContain(rpc);
		expect(config.replayGrantedRpc).toEqual([rpc]);
		expect(config.metadataPath).toBeUndefined();
		delete env.REPORT_GROUP;
		delete env.REPORT_HANDLE;
		delete env.REPORT_PREVIOUS_ORIGINS;
	});
	it('normalizes a tunnel URL with a trailing slash before configuring OAuth', async () => {
		const { env } = await import('cloudflare:workers');
		env.OAUTH_PUBLIC_URL = 'https://atmo.example/';
		const { getAuth } = await import('./oauth');
		getAuth();
		expect(mocks.create).toHaveBeenCalledWith(
			expect.objectContaining({ origin: 'https://atmo.example' })
		);
	});
	it('sends everything the library asks other people’s servers through the time-limited network', async () => {
		const { getAuth } = await import('./oauth');
		getAuth();
		const config = mocks.create.mock.calls[0][0] as AtprotoAuthConfig;
		expect(config.network).toBe(LIMITED_NETWORK);
		// Never a fetch of its own beside it, which the library refuses to combine with a network.
		expect(config.fetch).toBeUndefined();
	});
	it('takes a sign-out at the address the browser posts to and the request hook watches', async () => {
		const { LOGOUT_PATH } = await import('../settings');
		const { getAuth } = await import('./oauth');
		getAuth();
		const config = mocks.create.mock.calls[0][0] as AtprotoAuthConfig;
		expect(config.logoutPath).toBe(LOGOUT_PATH);
	});
	it('keeps sessions in the D1 store of OAUTH_DB, with the lock that store brings', async () => {
		const { getAuth } = await import('./oauth');
		getAuth();
		const config = mocks.create.mock.calls[0][0] as AtprotoAuthConfig;
		expect(mocks.d1).toHaveBeenCalledExactlyOnceWith('OAUTH_DB');
		expect((config.sessions as () => unknown)()).toBe('d1-sessions');
		// The store's own lock guards refreshes; a process-local one would only look like a lock.
		expect(config.requestLock).toBeUndefined();
	});
	it('keeps callback state in KV, with its 10-minute lifetime', async () => {
		const states = { put: vi.fn(), get: vi.fn(), delete: vi.fn(), list: vi.fn() };
		const { env } = await import('cloudflare:workers');
		Object.assign(env, { OAUTH_STATES: states });
		const { getAuth } = await import('./oauth');
		getAuth();
		const config = mocks.create.mock.calls[0][0] as AtprotoAuthConfig;
		const stateStore = (
			config.states as () => { set(key: string, value: unknown): Promise<void> }
		)();
		await stateStore.set('state', { requestedScope: ['atproto'] });
		expect(states.put).toHaveBeenCalledWith('state', '{"requestedScope":["atproto"]}', {
			expirationTtl: 600
		});
	});
	it('lets the library fall back to memory for state when the local KV binding is absent', async () => {
		const { getAuth } = await import('./oauth');
		getAuth();
		const config = mocks.create.mock.calls[0][0] as AtprotoAuthConfig;
		expect((config.states as () => unknown)()).toBeUndefined();
	});
});

describe('the session table', () => {
	it("is the library's schema, in the migration applied to OAUTH_DB", async () => {
		const { d1SessionSchema } = await import('@svelte-atproto/oauth/server/stores/cloudflare');
		const migration = readFileSync(
			new URL('../../../../migrations/oauth/0001_oauth_sessions.sql', import.meta.url),
			'utf8'
		)
			.split('\n')
			.filter((line) => !line.startsWith('--'))
			.join('\n');
		expect(migration).toBe(d1SessionSchema());
	});
});
