import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { hasCapability } from '@svelte-atproto/oauth/permissions';
import { getLoginScopes } from '../atproto/settings';
import { deliver } from './deliver.server';
import { destination } from './destination.server';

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
if (!target || target === 'invalid') throw Error('Bad test configuration');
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
		'',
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
