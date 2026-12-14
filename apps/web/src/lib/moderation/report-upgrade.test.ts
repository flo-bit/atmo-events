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
import { destination } from './destination.server';

// Characterize the pinned server library, not a local imitation of its scope rules. Only the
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

const reports = destination({
	REPORT_ORIGIN: 'https://mod.example.com',
	REPORT_GROUP: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb',
	REPORT_HANDLE: '@mods.example.com'
});
if (!reports || reports === 'invalid') throw Error('Invalid test destination');
const report = reports.scope;
const askReport = { scope: report, requirements: [reports.capability] };
const existing = ['atproto', 'repo:at.example.existing'];
let sessions: MemoryStore<typeof fake.did, StoredSession>;
function configured(extra: string[] = [report]) {
	return createAtprotoAuth({
		origin: 'https://app.example.com',
		clientAssertionKey: '{}',
		cookieSecret: 'synthetic-only-cookie-secret-for-test',
		scope: [...existing, CONNECTION_SCOPE, ...extra],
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

it('rollout blocker: permissions_missing leaves a declined report RPC in the next unrelated request', async () => {
	await finish(
		await auth.api.requestPermissions(askReport),
		existing,
		'/?error=permissions_missing'
	);
	expect(await auth.api.getPermissions()).toMatchObject({
		requestedScope: [...existing, report],
		grantedScope: existing
	});
	const next = await auth.api.requestPermissions({ scope: CONNECTION_SCOPE });
	expect(fake.requests.get(new URL(next.url!).searchParams.get('state')!)).toEqual([
		...existing,
		report,
		CONNECTION_SCOPE
	]);
	// previousScope is not an escape hatch: the callback rejects the filtered history.
	const filtered = await auth.api.requestPermissions({
		scope: CONNECTION_SCOPE,
		previousScope: existing
	});
	await finish(filtered, [...existing, CONNECTION_SCOPE], '/?error=auth_failed');
	expect(fake.failure).toBe('stale_upgrade');
});

const replacement = report.replace('mod.example.com', 'other.example.com');
it.each([
	{ extra: [], approved: false },
	{ extra: [], approved: true },
	{ extra: [replacement], approved: false },
	{ extra: [replacement], approved: true }
])(
	'rollout blocker: removing or changing the audience rejects later upgrades ($extra, approved=$approved)',
	async ({ extra, approved }) => {
		await finish(
			await auth.api.requestPermissions(askReport),
			approved ? [...existing, report] : existing,
			approved ? '/' : '/?error=permissions_missing'
		);
		auth = configured(extra);
		await expect(auth.api.requestPermissions({ scope: CONNECTION_SCOPE })).rejects.toThrow(
			'not declared in client metadata'
		);
		expect(fake.requests.size).toBe(2);
	}
);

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

it('a concurrent grant with identical request history is still protected by grant conservation', async () => {
	await finish(
		await auth.api.requestPermissions(askReport),
		existing,
		'/?error=permissions_missing'
	);
	const unrelated = await auth.api.requestPermissions({ scope: CONNECTION_SCOPE });
	await finish(await auth.api.requestPermissions(askReport), [...existing, report]);
	await finish(unrelated, [...existing, CONNECTION_SCOPE], '/?error=auth_failed');
	expect(fake.failure).toBe('reduced_grant');
	expect((await auth.api.getPermissions()).grantedScope).toEqual([...existing, report]);
});
