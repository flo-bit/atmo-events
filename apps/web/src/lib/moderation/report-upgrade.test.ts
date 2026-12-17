import { beforeEach, expect, it, vi } from 'vitest';
import type { RequestEvent } from '@sveltejs/kit';
import { createAtprotoAuth } from '@svelte-atproto/oauth/server';
import {
	MemoryStore,
	type AuthorizeOptions,
	type OAuthClientOptions,
	type StoredSession,
	type StoredState
} from '@atcute/oauth-node-client';
import { CONNECTION_SCOPE } from '../meet/connection';
import { destination, reportPermissions } from './destination.server';

// Exercise the installed server library with RSVP's actual reporting policy. Only the
// SDK transport and request boundary are synthetic. Exercise the real session-store decorator,
// callback, signed cookies, history, scope union and stale/reduced-grant checks.
const fake = vi.hoisted(() => ({
	did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa' as const,
	grant: '',
	failure: '',
	event: {} as RequestEvent,
	requests: new Map<string, string[]>()
}));
vi.mock('$app/server', () => ({ getRequestEvent: () => fake.event }));
vi.mock('@atcute/oauth-node-client', async (original) => ({
	...(await original<typeof import('@atcute/oauth-node-client')>()),
	OAuthClient: class {
		constructor(private options: OAuthClientOptions) {}
		async authorize({ scope, state }: AuthorizeOptions) {
			const stateId = crypto.randomUUID();
			fake.requests.set(stateId, scope!.split(' '));
			await this.options.stores.states.set(stateId, {
				userState: state,
				expiresAt: Date.now() + 60_000
			} as StoredState);
			return { stateId, url: new URL(`https://issuer.example/?state=${stateId}`) };
		}
		async callback() {
			const tokenSet = { scope: fake.grant };
			try {
				await this.options.stores.sessions.set(fake.did, { tokenSet } as StoredSession);
			} catch (error) {
				fake.failure = (error as { reason: string }).reason;
				throw error;
			}
			const session = { did: fake.did, getTokenInfo: async () => tokenSet };
			Object.assign(fake.event.locals, { did: fake.did, session });
			return { session };
		}
	}
}));

const settings = {
	REPORT_ORIGIN: 'https://mod.example.com',
	REPORT_GROUP: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb',
	REPORT_HANDLE: '@mods.example.com'
};
const reports = destination(settings);
if (!reports || reports === 'invalid') throw Error('Invalid test destination');
const report = reports.scope;
const askReport = { scope: report, requirements: [reports.capability] };
const existing = [
	'atproto',
	'repo:at.example.existing',
	'rpc:at.example.other?aud=did:web:mod.example.com%23atmo_mod'
];
let sessions: MemoryStore<typeof fake.did, StoredSession>;
function configured(config: Parameters<typeof reportPermissions>[0] = settings) {
	const policy = reportPermissions(config);
	return createAtprotoAuth({
		origin: 'https://app.example.com',
		clientAssertionKey: '{}',
		cookieSecret: 'synthetic-only-cookie-secret-for-test',
		scope: [...existing, CONNECTION_SCOPE, ...policy.scope],
		replayGrantedRpc: policy.replayGrantedRpc,
		replayGrantedScopes: policy.replayGrantedScopes,
		signupPDS: 'https://pds.example.com',
		sessions
	});
}
let auth: ReturnType<typeof configured>;

async function finish(flow: { url: string | null }, grant: string[], location = '/') {
	const url = new URL(flow.url!);
	fake.grant = grant.join(' ');
	fake.failure = '';
	await expect(auth.handlers.callback({ ...fake.event, url })).rejects.toMatchObject({
		status: 303,
		location
	});
}

beforeEach(async () => {
	const jar = new Map<string, string>();
	fake.event = {
		locals: {},
		cookies: {
			get: (name: string) => jar.get(name),
			getAll: () => Array.from(jar, ([name, value]) => ({ name, value })),
			set: (name: string, value: string) => jar.set(name, value),
			delete: (name: string) => jar.delete(name)
		}
	} as unknown as RequestEvent;
	fake.requests.clear();
	sessions = new MemoryStore();
	auth = configured();
	await finish(await auth.api.startLogin({ handle: fake.did, scope: existing }), existing);
});

async function addMeet() {
	const next = await auth.api.requestPermissions({ scope: CONNECTION_SCOPE });
	const expected = [...existing, CONNECTION_SCOPE];
	expect(fake.requests.get(new URL(next.url!).searchParams.get('state')!)).toEqual(expected);
	await finish(next, expected);
	expect(await auth.api.getPermissions()).toMatchObject({
		requestedScope: expected,
		grantedScope: expected
	});
}

it('stages the exact Space without requesting it at login, signup, Report or Meet after refusal', async () => {
	const bridge = {
		...settings,
		REPORT_GROUP: 'did:plc:yk5bfk7xzezvcoyfr36wv2r3',
		REPORT_ORIGIN: 'https://mod.atmo.works'
	};
	const [rpc, intake] = reportPermissions(bridge).scope;
	expect(intake).toMatch(/^space:/);
	auth = configured(bridge);
	const requested = (flow: { url: string | null }) =>
		fake.requests.get(new URL(flow.url!).searchParams.get('state')!);
	for (const input of [{ handle: fake.did }, { signup: true as const }]) {
		const tokens = requested(await auth.api.startLogin(input));
		expect(tokens).toContain('atproto');
		expect(tokens).not.toContain(intake);
		// RSVP always supplies explicit login/signup scopes. Only exact selectors
		// (not historical RPC selectors) filter the SDK's omitted-scope default.
		expect(requested(await auth.api.startLogin({ ...input, scope: existing }))).toEqual(existing);
	}
	const probe = await auth.api.requestPermissions({ scope: intake });
	expect(requested(probe)).toEqual([...existing, intake]);
	await finish(probe, existing, '/?error=permissions_missing');
	expect(requested(await auth.api.requestPermissions({ scope: rpc }))).toEqual([...existing, rpc]);
	await addMeet();
});

it('partial consent omits reporting from Meet and preserves Meet on explicit retry', async () => {
	await finish(
		await auth.api.requestPermissions(askReport),
		existing,
		'/?error=permissions_missing'
	);
	expect(await auth.api.getPermissions()).toMatchObject({
		requestedScope: existing,
		grantedScope: existing
	});
	await addMeet();
	const retry = await auth.api.requestPermissions(askReport);
	const expected = [...existing, CONNECTION_SCOPE, report];
	expect(fake.requests.get(new URL(retry.url!).searchParams.get('state')!)).toEqual(expected);
	await finish(retry, expected);
	expect((await auth.api.getPermissions()).grantedScope).toEqual(expected);
	expect(await auth.api.requestPermissions(askReport)).toEqual({ url: null });
});

it.each([
	{ rotate: false, approved: false },
	{ rotate: false, approved: true },
	{ rotate: true, approved: false },
	{ rotate: true, approved: true }
])(
	'Meet upgrades without either audience after disabling or rotating (rotate=$rotate, approved=$approved)',
	async ({ rotate, approved }) => {
		await finish(
			await auth.api.requestPermissions(askReport),
			approved ? [...existing, report] : existing,
			approved ? '/' : '/?error=permissions_missing'
		);
		auth = configured({
			...(rotate ? { ...settings, REPORT_ORIGIN: 'https://other.example.com' } : {}),
			REPORT_PREVIOUS_ORIGINS: settings.REPORT_ORIGIN
		});
		await addMeet();
		await expect(auth.api.requestPermissions(askReport)).rejects.toThrow(
			'not declared in client metadata'
		);
	}
);

it('retains a granted current RPC on other upgrades without starting another report flow', async () => {
	await finish(await auth.api.requestPermissions(askReport), [...existing, report]);
	const next = await auth.api.requestPermissions({ scope: CONNECTION_SCOPE });
	const expected = [...existing, report, CONNECTION_SCOPE];
	expect(fake.requests.get(new URL(next.url!).searchParams.get('state')!)).toEqual(expected);
	await finish(next, expected);
	expect(await auth.api.requestPermissions(askReport)).toEqual({ url: null });
});

it('retiring reporting cannot drop another method at the same service', async () => {
	await finish(await auth.api.requestPermissions(askReport), [...existing, report]);
	auth = configured({ REPORT_PREVIOUS_ORIGINS: settings.REPORT_ORIGIN });
	const next = await auth.api.requestPermissions({ scope: CONNECTION_SCOPE });
	await finish(next, [...existing.slice(0, 2), CONNECTION_SCOPE], '/?error=auth_failed');
	expect(fake.failure).toBe('reduced_grant');
	expect((await auth.api.getPermissions()).grantedScope).toEqual([...existing, report]);
});

it('an explicit reporting upgrade cannot discard an unrelated existing grant', async () => {
	await finish(
		await auth.api.requestPermissions(askReport),
		['atproto', report],
		'/?error=auth_failed'
	);
	expect(fake.failure).toBe('reduced_grant');
	expect((await auth.api.getPermissions()).grantedScope).toEqual(existing);
});

it('a concurrent report approval must not be overwritten by a stale unrelated flow', async () => {
	const early = await auth.api.requestPermissions({ scope: CONNECTION_SCOPE });
	await finish(await auth.api.requestPermissions(askReport), [...existing, report]);
	await finish(early, [...existing, CONNECTION_SCOPE], '/?error=auth_failed');
	expect(fake.failure).toBe('stale_upgrade');
	expect((await auth.api.getPermissions()).grantedScope).toEqual([...existing, report]);
});

it('a concurrent approval after partial consent invalidates a stale Meet upgrade', async () => {
	await finish(
		await auth.api.requestPermissions(askReport),
		existing,
		'/?error=permissions_missing'
	);
	const unrelated = await auth.api.requestPermissions({ scope: CONNECTION_SCOPE });
	await finish(await auth.api.requestPermissions(askReport), [...existing, report]);
	await finish(unrelated, [...existing, CONNECTION_SCOPE], '/?error=auth_failed');
	expect(fake.failure).toBe('stale_upgrade');
	expect((await auth.api.getPermissions()).grantedScope).toEqual([...existing, report]);
});

it('a second explicit request cannot overwrite a concurrent approval with a partial grant', async () => {
	const early = await auth.api.requestPermissions(askReport);
	await finish(await auth.api.requestPermissions(askReport), [...existing, report]);
	await finish(early, existing, '/?error=auth_failed');
	expect(fake.failure).toBe('reduced_grant');
	expect((await auth.api.getPermissions()).grantedScope).toEqual([...existing, report]);
});
