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
import {
	destination,
	directIntakeScope,
	holdsDirectReportGrant,
	reportPermissions
} from './destination.server';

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
	REPORT_GROUP: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb',
	REPORT_HANDLE: '@mods.example.com'
};
const reports = destination(settings);
if (!reports || reports === 'invalid' || reports.mode !== 'direct')
	throw Error('Invalid test destination');
const report = reports.scope;
const askReport = { scope: report };
const retired = 'rpc?aud=did:web:mod.example.com%23atmo_mod&lxm=tools.atmo.moderation.createReport';
const existing = [
	'atproto',
	'repo:at.example.existing',
	'rpc:at.example.other?aud=did:web:mod.example.com%23atmo_mod'
];
let sessions: MemoryStore<typeof fake.did, StoredSession>;
function configured(
	config: Parameters<typeof reportPermissions>[0] = settings,
	stage: 'prior' | 'bridge' | 'direct' = 'direct'
) {
	const policy =
		stage === 'direct'
			? reportPermissions(config)
			: {
					scope: stage === 'bridge' ? [retired, report] : [retired],
					replayGrantedRpc: [retired],
					replayGrantedScopes: stage === 'prior' ? [] : [report]
				};
	return createAtprotoAuth({
		origin: 'https://app.example.com',
		clientAssertionKey: '{}',
		signupPDS: 'https://pds.example.com',
		cookieSecret: 'synthetic-only-cookie-secret-for-test',
		scope: [...existing, CONNECTION_SCOPE, ...policy.scope],
		replayGrantedRpc: policy.replayGrantedRpc,
		replayGrantedScopes: policy.replayGrantedScopes,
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
	await finish(next, [...existing, CONNECTION_SCOPE]);
	expect(await auth.api.getPermissions()).toMatchObject({
		requestedScope: expected,
		grantedScope: [...existing, CONNECTION_SCOPE]
	});
}

it('excludes reporting from default and ordinary sign-in and signup requests', async () => {
	for (const input of [
		{ handle: fake.did },
		{ handle: fake.did, scope: existing },
		{ signup: true as const },
		{ signup: true as const, scope: existing }
	]) {
		const login = await auth.api.startLogin(input);
		const requested = fake.requests.get(new URL(login.url!).searchParams.get('state')!);
		expect(requested).toContain('atproto');
		expect(requested).not.toContain(report);
	}
});

it('does not replay a previously declined Space scope present in old request history', async () => {
	const stored = await sessions.get(fake.did);
	await sessions.set(fake.did, {
		...stored,
		svelteAtproto: { version: 1, requestedScope: [...existing, report] }
	} as StoredSession);
	await addMeet();
});

it('retires old direct grants only by exact selector, without requesting either group on Meet', async () => {
	await finish(await auth.api.requestPermissions(askReport), [...existing, report]);
	const rotated = {
		...settings,
		REPORT_GROUP: 'did:plc:cccccccccccccccccccccccc',
		REPORT_PREVIOUS_GROUPS: settings.REPORT_GROUP
	};
	expect(reportPermissions(rotated).scope).toEqual([directIntakeScope(rotated.REPORT_GROUP)]);
	auth = configured(rotated);
	await addMeet();
	await expect(auth.api.requestPermissions(askReport)).rejects.toThrow(
		'not declared in client metadata'
	);
});

it('an abandoned report upgrade does not affect a later Meet request', async () => {
	await auth.api.requestPermissions(askReport);
	await addMeet();
});

it('protects a narrower opaque grant on retry and never re-requests reporting with Meet', async () => {
	const narrow = report.replace('&collection=tools.atmo.moderation.appeal', '');
	await finish(
		await auth.api.requestPermissions(askReport),
		[...existing, narrow],
		'/?error=permissions_missing'
	);
	expect(holdsDirectReportGrant([narrow], settings.REPORT_GROUP)).toBe(false);
	const meet = await auth.api.requestPermissions({ scope: CONNECTION_SCOPE });
	expect(fake.requests.get(new URL(meet.url!).searchParams.get('state')!)).toEqual([
		...existing,
		CONNECTION_SCOPE
	]);
	await finish(meet, [...existing, CONNECTION_SCOPE], '/?error=auth_failed');
	expect(fake.failure).toBe('reduced_grant');
	await finish(
		await auth.api.requestPermissions(askReport),
		[...existing, report],
		'/?error=auth_failed'
	);
	expect(fake.failure).toBe('reduced_grant');
	expect((await auth.api.getPermissions()).grantedScope).toEqual([...existing, narrow]);
});

it('omitted report consent stays out of Meet and preserves Meet on explicit retry', async () => {
	// The SDK has no Space capability predicate. Only grantedScope proves consent.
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
	expect(
		holdsDirectReportGrant((await auth.api.getPermissions()).grantedScope, settings.REPORT_GROUP)
	).toBe(true);
});

it('matches a reordered grant and does not prompt again for an already-approved report', async () => {
	const reordered = report.replace('skey=self&', '') + '&skey=self';
	await finish(await auth.api.requestPermissions(askReport), [...existing, reordered]);
	expect(holdsDirectReportGrant([reordered], settings.REPORT_GROUP)).toBe(true);
	expect(await auth.api.requestPermissions(askReport)).toEqual({ url: null });
	const next = await auth.api.requestPermissions({ scope: CONNECTION_SCOPE });
	await finish(next, [...existing, report, CONNECTION_SCOPE]);
});

it('retains a granted direct scope on other upgrades', async () => {
	await finish(await auth.api.requestPermissions(askReport), [...existing, report]);
	const next = await auth.api.requestPermissions({ scope: CONNECTION_SCOPE });
	const expected = [...existing, report, CONNECTION_SCOPE];
	expect(fake.requests.get(new URL(next.url!).searchParams.get('state')!)).toEqual(expected);
	await finish(next, expected);
	expect((await auth.api.getPermissions()).grantedScope).toEqual(expected);
});

it('rejects a replacement that drops only the previously granted Space permission', async () => {
	await finish(await auth.api.requestPermissions(askReport), [...existing, report]);
	const next = await auth.api.requestPermissions({ scope: CONNECTION_SCOPE });
	await finish(next, [...existing, CONNECTION_SCOPE], '/?error=auth_failed');
	expect(fake.failure).toBe('reduced_grant');
	expect((await auth.api.getPermissions()).grantedScope).toEqual([...existing, report]);
});

it('a Meet upgrade cannot drop another RPC', async () => {
	await finish(await auth.api.requestPermissions(askReport), [...existing, report]);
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

it('pre-stages both tokens without adding an ungranted scope and keeps existing sessions across the switch and rollback', async () => {
	auth = configured(settings, 'prior');
	await finish(await auth.api.requestPermissions({ scope: retired }), [...existing, retired]);
	auth = configured(settings, 'bridge');
	const check = await auth.api.requestPermissions({ scope: CONNECTION_SCOPE });
	expect(fake.requests.get(new URL(check.url!).searchParams.get('state')!)).toEqual([
		...existing,
		retired,
		CONNECTION_SCOPE
	]);
	const explicit = await auth.api.requestPermissions(askReport);
	expect(fake.requests.get(new URL(explicit.url!).searchParams.get('state')!)).toEqual([
		...existing,
		retired,
		report
	]);
	await finish(explicit, [...existing, retired, report]);
	auth = configured({ ...settings, REPORT_PREVIOUS_ORIGINS: 'https://mod.example.com' });
	const next = await auth.api.requestPermissions({ scope: CONNECTION_SCOPE });
	expect(fake.requests.get(new URL(next.url!).searchParams.get('state')!)).toEqual([
		...existing,
		report,
		CONNECTION_SCOPE
	]);
	await finish(next, [...existing, report, CONNECTION_SCOPE]);
	auth = configured(settings, 'bridge');
	const rollback = await auth.api.requestPermissions({ scope: retired });
	expect(fake.requests.get(new URL(rollback.url!).searchParams.get('state')!)).toEqual([
		...existing,
		report,
		CONNECTION_SCOPE,
		retired
	]);
	await finish(rollback, [...existing, report, CONNECTION_SCOPE, retired]);
});

it('upgrades an old session holding the retired Mod RPC cleanly to direct Space reporting and preserves it on Meet', async () => {
	auth = configured(settings, 'prior');
	await finish(await auth.api.requestPermissions({ scope: retired }), [...existing, retired]);
	auth = configured({ ...settings, REPORT_PREVIOUS_ORIGINS: 'https://mod.example.com' });
	const directScope = directIntakeScope(settings.REPORT_GROUP);
	// Old RPC grant does not satisfy direct Space intake.
	expect(
		holdsDirectReportGrant((await auth.api.getPermissions()).grantedScope, settings.REPORT_GROUP)
	).toBe(false);
	const upgrade = await auth.api.requestPermissions({ scope: directScope });
	const requested = fake.requests.get(new URL(upgrade.url!).searchParams.get('state')!);
	expect(requested).toEqual([...existing, directScope]);
	expect(requested).not.toContain(retired);
	await finish(upgrade, [...existing, directScope]);
	expect(
		holdsDirectReportGrant((await auth.api.getPermissions()).grantedScope, settings.REPORT_GROUP)
	).toBe(true);
	// Subsequent Meet upgrade keeps the direct Space grant intact.
	const meet = await auth.api.requestPermissions({ scope: CONNECTION_SCOPE });
	expect(fake.requests.get(new URL(meet.url!).searchParams.get('state')!)).toEqual([
		...existing,
		directScope,
		CONNECTION_SCOPE
	]);
	await finish(meet, [...existing, directScope, CONNECTION_SCOPE]);
	expect((await auth.api.getPermissions()).grantedScope).toEqual([
		...existing,
		directScope,
		CONNECTION_SCOPE
	]);
});

it('does not falsely grant direct reporting if a PDS drops the space scope during consent', async () => {
	const directScope = directIntakeScope(settings.REPORT_GROUP);
	auth = configured({
		REPORT_GROUP: settings.REPORT_GROUP,
		REPORT_HANDLE: settings.REPORT_HANDLE
	});
	const upgrade = await auth.api.requestPermissions({ scope: directScope });
	await finish(upgrade, existing, '/?error=permissions_missing');
	expect(
		holdsDirectReportGrant((await auth.api.getPermissions()).grantedScope, settings.REPORT_GROUP)
	).toBe(false);
});
