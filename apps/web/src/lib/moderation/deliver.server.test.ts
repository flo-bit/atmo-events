import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { hasCapability } from '@svelte-atproto/oauth/permissions';
import { getLoginScopes } from '../atproto/settings';
import { deliver } from './deliver.server';
import {
	APPEAL_COLLECTION,
	REPORT_COLLECTION,
	destination,
	directIntakeScope,
	directIntakeSpace,
	holdsDirectReportGrant,
	reportPermissions
} from './destination.server';

const mocks = vi.hoisted(() => ({
	send: vi.fn(),
	can: vi.fn(),
	getPermissions: vi.fn(),
	handler: vi.fn()
}));
vi.mock('#lib/atproto/server/oauth.js', () => ({ getAuth: () => ({ api: mocks }) }));
vi.mock('#lib/atproto/network.js', () => ({
	atprotoNetwork: () => ({ assertUrl: vi.fn(), fetch: mocks.send })
}));

const config = {
	REPORT_ORIGIN: 'https://mod.example.com',
	REPORT_GROUP: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
	REPORT_HANDLE: '@mods.example'
};
const target = destination(config);
if (!target || target === 'invalid' || target.mode !== 'service')
	throw Error('Bad test configuration');
const did = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
const locals = {
	did,
	session: { did },
	client: { handler: mocks.handler }
} as unknown as App.Locals;
const input = {
	viewer: did,
	version: target.version,
	subject: { $type: 'com.atproto.admin.defs#repoRef', did: 'did:plc:cccccccccccccccccccccccc' },
	reasonType: 'com.atproto.moderation.defs#reasonOther',
	reason: 'sensitive'
} as const;
const event = {
	$type: 'com.atproto.repo.strongRef',
	uri: `at://${input.subject.did}/community.lexicon.calendar.event/test`,
	cid: 'bafyreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy'
} as const;

beforeEach(() => {
	Object.assign(env, config);
	mocks.can.mockResolvedValue(true);
	mocks.handler.mockImplementation(async () => Response.json({ token: 'service' }));
	mocks.send.mockImplementation(async () => Response.json({ receipt: 'opaque' }));
});
afterEach(() => {
	for (const key of Object.keys(config)) Reflect.deleteProperty(env, key);
	vi.resetAllMocks();
});

it('pins one canonical HTTPS destination and never adds its RPC to login', () => {
	expect(destination({})).toBeNull();
	for (const origin of [
		'http://mod.example',
		'https://mod.example/',
		'https://user@mod.example',
		'https://mod.example:443',
		'https://mod.example:123',
		'https://mod.example/path'
	]) {
		expect(destination({ ...config, REPORT_ORIGIN: origin })).toBe('invalid');
	}
	expect(destination({ ...config, REPORT_HANDLE: 'did:plc:private' })).toBe('invalid');
	expect(destination({ ...config, REPORT_GROUP: '@mods.example' })).toBe('invalid');
	expect(destination({ REPORT_GROUP: config.REPORT_GROUP })).toBe('invalid');
	expect(destination({ REPORT_HANDLE: config.REPORT_HANDLE })).toBe('invalid');
	expect(target.scope).toBe(
		'rpc?aud=did:web:mod.example.com%23atmo_mod&lxm=tools.atmo.moderation.createReport'
	);
	expect(hasCapability([target.scope], target.capability)).toBe(true);
	expect(getLoginScopes([target.scope])).not.toContain(target.scope);
});

it.each([input.subject, event])(
	'sends only the service token and protocol fields',
	async (subject) => {
		expect(await deliver(locals, { ...input, subject })).toBe('sent');
		expect(mocks.can).toHaveBeenCalledExactlyOnceWith(target.capability);
		expect(mocks.handler).toHaveBeenCalledExactlyOnceWith(
			'/xrpc/com.atproto.server.getServiceAuth?aud=did%3Aweb%3Amod.example.com%23atmo_mod&lxm=tools.atmo.moderation.createReport',
			expect.objectContaining({ method: 'GET', redirect: 'manual' })
		);
		expect(mocks.send).toHaveBeenCalledOnce();
		const [url, init] = mocks.send.mock.calls[0];
		expect(url.href).toBe('https://mod.example.com/xrpc/tools.atmo.moderation.createReport');
		expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
		expect(init.headers).toEqual({
			authorization: 'Bearer service',
			'content-type': 'application/json'
		});
		expect(JSON.parse(init.body)).toEqual({
			group: config.REPORT_GROUP,
			subject,
			reason: input.reason,
			reasonType: input.reasonType
		});
	}
);

it('rejects stale configuration, sessions, prior account, invalid input and missing grants before transport', async () => {
	expect(await deliver(locals, { ...input, version: 'old' })).toBe('changed');
	expect(await deliver({ ...locals, session: null }, input)).toBe('session');
	expect(await deliver(locals, { ...input, viewer: 'other' })).toBe('session');
	expect(await deliver(locals, { ...input, subject: { ...input.subject, did } })).toBe('invalid');
	expect(await deliver(locals, { ...input, reason: 'x'.repeat(2001) })).toBe('invalid');
	expect(await deliver(locals, { ...input, subject: { ...event, cid: 'wrong' } })).toBe('invalid');
	expect(
		await deliver(locals, {
			...input,
			subject: { ...event, uri: event.uri.replace('calendar.event', 'calendar.rsvp') }
		})
	).toBe('invalid');
	mocks.can.mockResolvedValue(false);
	expect(await deliver(locals, input)).toBe('permission');
	delete env.REPORT_GROUP;
	expect(await deliver(locals, input)).toBe('changed');
	expect(mocks.handler).not.toHaveBeenCalled();
	expect(mocks.send).not.toHaveBeenCalled();
});

it.each([
	[401, 'Unauthorized'],
	[403, 'Forbidden'],
	[400, 'ExpiredToken'],
	[400, 'InvalidToken']
] as const)('PDS %s %s refreshes a stale grant before reapproval', async (status, error) => {
	mocks.handler.mockImplementation(async () => Response.json({ error }, { status }));
	mocks.getPermissions
		.mockResolvedValueOnce({ did, grantedScope: [] })
		.mockResolvedValueOnce({ did, grantedScope: [target.scope] });
	expect(await deliver(locals, input)).toBe('permission');
	expect(mocks.getPermissions).toHaveBeenCalledWith({ refresh: true });
	expect(await deliver(locals, input)).toBe('revoked');
	expect(mocks.send).not.toHaveBeenCalled();
});

it('never escalates unrelated PDS failures or follows redirects', async () => {
	mocks.handler
		.mockRejectedValueOnce(Error('private'))
		.mockResolvedValueOnce(new Response(null, { status: 307 }))
		.mockResolvedValueOnce(new Response('bad', { status: 502 }))
		.mockResolvedValueOnce(Response.json({}));
	for (let i = 0; i < 4; i++) expect(await deliver(locals, input)).toBe('unavailable');
	expect(mocks.getPermissions).not.toHaveBeenCalled();
	expect(mocks.send).not.toHaveBeenCalled();
});

it.each([
	[401, 'AuthenticationRequired', 'unavailable'],
	[503, 'ServiceUnavailable', 'unavailable'],
	[429, 'RateLimitExceeded', 'limited'],
	[503, 'DeliveryUnconfirmed', 'uncertain'],
	[502, 'secret', 'uncertain'],
	[200, 'InvalidReceipt', 'uncertain'],
	[307, 'AuthenticationRequired', 'uncertain']
])('service %s %s does not escalate or retry', async (status, error, expected) => {
	mocks.send.mockResolvedValue(Response.json({ error }, { status: Number(status) }));
	expect(await deliver(locals, input)).toBe(expected);
	expect(mocks.getPermissions).not.toHaveBeenCalled();
	expect(mocks.send).toHaveBeenCalledOnce();
});

it('treats a lost or malformed receipt as uncertain', async () => {
	mocks.send.mockRejectedValueOnce(Error('sensitive')).mockResolvedValueOnce(new Response('bad'));
	expect(await deliver(locals, input)).toBe('uncertain');
	expect(await deliver(locals, input)).toBe('uncertain');
	expect(mocks.send).toHaveBeenCalledTimes(2);
});

describe('direct Space intake (no Mod service dependency)', () => {
	const directConfig = {
		REPORT_GROUP: config.REPORT_GROUP,
		REPORT_HANDLE: config.REPORT_HANDLE
	};
	const directTarget = destination(directConfig);
	if (!directTarget || directTarget === 'invalid' || directTarget.mode !== 'direct')
		throw Error('Bad direct test configuration');
	const directInput = { ...input, version: directTarget.version };

	beforeEach(() => {
		delete env.REPORT_ORIGIN;
		Object.assign(env, directConfig);
		mocks.getPermissions.mockResolvedValue({
			did,
			grantedScope: ['atproto', directTarget.scope]
		});
		mocks.handler.mockImplementation(async (_path: string, init?: RequestInit) => {
			const payload = JSON.parse(String(init?.body ?? '{}'));
			return Response.json({
				uri: `${directTarget.space}/${did}/${payload.collection}/3ktestrkey`,
				cid: 'bafyreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy'
			});
		});
	});

	it('builds the minimal team-scoped space create grant and checks it strictly', () => {
		expect(directTarget.space).toBe(
			`at:space/${config.REPORT_GROUP}/tools.atmo.moderation.intake/self`
		);
		expect(directTarget.scope).toBe(
			`space:tools.atmo.moderation.intake?authority=${config.REPORT_GROUP}&skey=self&collection=tools.atmo.moderation.appeal&collection=tools.atmo.moderation.report&action=create`
		);
		expect(directIntakeSpace(config.REPORT_GROUP)).toBe(directTarget.space);
		expect(directIntakeScope(config.REPORT_GROUP)).toBe(directTarget.scope);
		expect(getLoginScopes([directTarget.scope])).not.toContain(directTarget.scope);
		expect(holdsDirectReportGrant([directTarget.scope], config.REPORT_GROUP)).toBe(true);
		// Wrong group, read-only, missing collection, wrong type or legacy RPC never satisfy it.
		expect(holdsDirectReportGrant([directTarget.scope], 'did:plc:dddddddddddddddddddddddd')).toBe(
			false
		);
		expect(
			holdsDirectReportGrant(
				[directTarget.scope.replace('action=create', 'action=read_self')],
				config.REPORT_GROUP
			)
		).toBe(false);
		expect(
			holdsDirectReportGrant(
				[
					`space:tools.atmo.moderation.intake?authority=${config.REPORT_GROUP}&skey=self&collection=${REPORT_COLLECTION}&action=create`
				],
				config.REPORT_GROUP
			)
		).toBe(false);
		expect(holdsDirectReportGrant([target.scope], config.REPORT_GROUP)).toBe(false);
		for (const broad of [
			directTarget.scope.replace(config.REPORT_GROUP, '*'),
			directTarget.scope.replace('skey=self', 'skey=*'),
			directTarget.scope + '&action=read'
		]) {
			expect(holdsDirectReportGrant([broad], config.REPORT_GROUP)).toBe(false);
		}
		// REPORT_PREVIOUS_GROUPS keeps retired direct groups declared in metadata without routing.
		const perms = reportPermissions({
			REPORT_PREVIOUS_ORIGINS: 'https://mod.example.com',
			REPORT_PREVIOUS_GROUPS: config.REPORT_GROUP
		});
		expect(perms.scope).toEqual([directTarget.scope]);
		expect(perms.replayGrantedRpc).toEqual([target.scope]);
	});

	it.each([
		[directInput.subject, 'com.atproto.moderation.defs#reasonOther' as const, REPORT_COLLECTION],
		[event, 'com.atproto.moderation.defs#reasonSpam' as const, REPORT_COLLECTION],
		[event, 'com.atproto.moderation.defs#reasonAppeal' as const, APPEAL_COLLECTION]
	])(
		'submits directly to the reporter PDS without contacting Mod',
		async (subject, reasonType, expectedCollection) => {
			expect(await deliver(locals, { ...directInput, subject, reasonType })).toBe('submitted');
			expect(mocks.send).not.toHaveBeenCalled();
			expect(mocks.handler).toHaveBeenCalledOnce();
			const [path, init] = mocks.handler.mock.calls[0];
			expect(path).toBe('/xrpc/com.atproto.space.createRecord');
			expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
			const body = JSON.parse(String(init.body));
			expect(body.space).toBe(directTarget.space);
			expect(body.repo).toBe(did);
			expect(body.collection).toBe(expectedCollection);
			expect(body.record).toMatchObject({
				$type: expectedCollection,
				subject: 'did' in subject ? subject.did : subject.uri,
				...('cid' in subject ? { subjectCid: subject.cid } : {}),
				reasonType,
				reason: directInput.reason
			});
			expect(body.record.actor).toBeUndefined();
			expect(typeof body.record.createdAt).toBe('string');
		}
	);

	it('requires the space grant before touching the PDS and refreshes on 401/403', async () => {
		mocks.getPermissions.mockResolvedValueOnce({ did, grantedScope: ['atproto', target.scope] });
		expect(await deliver(locals, directInput)).toBe('permission');
		expect(mocks.handler).not.toHaveBeenCalled();

		mocks.handler.mockResolvedValue(Response.json({ error: 'ScopeMissingError' }, { status: 403 }));
		mocks.getPermissions
			.mockResolvedValueOnce({ did, grantedScope: ['atproto', directTarget.scope] })
			.mockResolvedValueOnce({ did, grantedScope: ['atproto'] })
			.mockResolvedValueOnce({ did, grantedScope: ['atproto', directTarget.scope] })
			.mockResolvedValueOnce({ did, grantedScope: ['atproto', directTarget.scope] });
		expect(await deliver(locals, directInput)).toBe('permission');
		expect(await deliver(locals, directInput)).toBe('revoked');
		expect(mocks.send).not.toHaveBeenCalled();
	});

	it('never falls back to Mod or retries on uncertain PDS failures', async () => {
		mocks.handler
			.mockRejectedValueOnce(new Error('network dropped'))
			.mockResolvedValueOnce(new Response(null, { status: 502 }))
			.mockResolvedValueOnce(new Response(null, { status: 307 }))
			.mockResolvedValueOnce(Response.json({ uri: 'at://wrong/uri', cid: 'x' }))
			.mockResolvedValueOnce(
				Response.json({ uri: `${directTarget.space}/${did}/${REPORT_COLLECTION}/test`, cid: 'x' })
			);
		for (let i = 0; i < 5; i++) {
			expect(await deliver(locals, directInput)).toBe('uncertain');
		}
		expect(mocks.send).not.toHaveBeenCalled();
	});

	it('reports unsupported PDS, rate limits and invalid requests truthfully', async () => {
		mocks.handler
			.mockResolvedValueOnce(Response.json({ error: 'MethodNotImplemented' }, { status: 501 }))
			.mockResolvedValueOnce(Response.json({ error: 'RateLimitExceeded' }, { status: 429 }))
			.mockResolvedValueOnce(Response.json({ error: 'InvalidRequest' }, { status: 400 }));
		expect(await deliver(locals, directInput)).toBe('unsupported');
		expect(await deliver(locals, directInput)).toBe('limited');
		expect(await deliver(locals, directInput)).toBe('invalid');
		expect(mocks.send).not.toHaveBeenCalled();
	});
});
