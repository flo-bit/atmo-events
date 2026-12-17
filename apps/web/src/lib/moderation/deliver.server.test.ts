import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { encode } from '@atcute/cbor';
import { CODEC_DCBOR, create, toString } from '@atcute/cid';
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
	getPermissions: vi.fn(),
	handler: vi.fn()
}));
vi.mock('#lib/atproto/server/oauth.js', () => ({ getAuth: () => ({ api: mocks }) }));

const config = {
	REPORT_GROUP: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
	REPORT_HANDLE: '@mods.example'
};
const retired = 'rpc?aud=did:web:mod.example.com%23atmo_mod&lxm=tools.atmo.moderation.createReport';
const did = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
const locals = {
	did,
	session: { did },
	client: { handler: mocks.handler }
} as unknown as App.Locals;
const input = {
	viewer: did,
	version: JSON.stringify(['https://mod.example.com', config.REPORT_GROUP, config.REPORT_HANDLE]),
	subject: { $type: 'com.atproto.admin.defs#repoRef', did: 'did:plc:cccccccccccccccccccccccc' },
	reasonType: 'com.atproto.moderation.defs#reasonOther',
	reason: 'sensitive'
} as const;
const event = {
	$type: 'com.atproto.repo.strongRef',
	uri: `at://${input.subject.did}/community.lexicon.calendar.event/test`,
	cid: 'bafyreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy'
} as const;

afterEach(() => {
	for (const key of Object.keys(config)) Reflect.deleteProperty(env, key);
	vi.resetAllMocks();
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
				uri: `${directTarget.space}/${did}/${payload.collection}/${payload.rkey}`,
				cid: toString(await create(CODEC_DCBOR, encode(payload.record)))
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
		expect(holdsDirectReportGrant([retired], config.REPORT_GROUP)).toBe(false);
		for (const broad of [
			directTarget.scope.replace(config.REPORT_GROUP, '*'),
			directTarget.scope.replace('skey=self', 'skey=*'),
			directTarget.scope + '&action=read'
		]) {
			expect(holdsDirectReportGrant([broad], config.REPORT_GROUP)).toBe(false);
		}
		const perms = reportPermissions({
			...config,
			REPORT_PREVIOUS_ORIGINS: 'https://mod.example.com'
		});
		expect(perms.scope).toEqual([directTarget.scope]);
		expect(perms.replayGrantedRpc).toEqual([retired]);
	});

	it('rejects stale service forms, changed destinations and account switches before dispatch', async () => {
		expect(await deliver(locals, input)).toBe('changed');
		expect(await deliver(locals, { ...directInput, viewer: 'did:plc:other' })).toBe('session');
		env.REPORT_HANDLE = '@other.example';
		expect(await deliver(locals, directInput)).toBe('changed');
		expect(mocks.handler).not.toHaveBeenCalled();
	});
	it.each([
		[directInput.subject, 'com.atproto.moderation.defs#reasonOther' as const, REPORT_COLLECTION],
		[event, 'com.atproto.moderation.defs#reasonSpam' as const, REPORT_COLLECTION],
		[event, 'com.atproto.moderation.defs#reasonAppeal' as const, APPEAL_COLLECTION]
	])(
		'submits directly to the reporter PDS without contacting Mod',
		async (subject, reasonType, expectedCollection) => {
			expect(await deliver(locals, { ...directInput, subject, reasonType })).toBe('submitted');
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
		mocks.getPermissions.mockResolvedValueOnce({ did, grantedScope: ['atproto', retired] });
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
	});

	it('never falls back to Mod or retries on uncertain PDS failures', async () => {
		mocks.handler
			.mockImplementationOnce(async (_path, init) => {
				const { rkey } = JSON.parse(init.body);
				return Response.json({
					uri: `${directTarget.space}/${did}/${REPORT_COLLECTION}/${rkey}`,
					cid: event.cid
				});
			})
			.mockResolvedValueOnce(Response.json({ error: 'RateLimitExceeded' }, { status: 502 }))
			.mockRejectedValueOnce(new Error('network dropped'))
			.mockResolvedValueOnce(new Response(null, { status: 502 }))
			.mockResolvedValueOnce(new Response(null, { status: 307 }))
			.mockResolvedValueOnce(Response.json({ uri: 'at://wrong/uri', cid: 'x' }))
			.mockResolvedValueOnce(
				Response.json({ uri: `${directTarget.space}/${did}/${REPORT_COLLECTION}/test`, cid: 'x' })
			);
		for (let i = 0; i < 7; i++) {
			expect(await deliver(locals, directInput)).toBe('uncertain');
			expect(mocks.handler).toHaveBeenCalledTimes(i + 1);
		}
	});

	it('reports unsupported PDS, rate limits and invalid requests truthfully', async () => {
		mocks.handler
			.mockResolvedValueOnce(Response.json({ error: 'MethodNotImplemented' }, { status: 501 }))
			.mockResolvedValueOnce(Response.json({ error: 'RateLimitExceeded' }, { status: 429 }))
			.mockResolvedValueOnce(Response.json({ error: 'InvalidRequest' }, { status: 400 }));
		expect(await deliver(locals, directInput)).toBe('unsupported');
		expect(await deliver(locals, directInput)).toBe('limited');
		expect(await deliver(locals, directInput)).toBe('invalid');
	});
});
