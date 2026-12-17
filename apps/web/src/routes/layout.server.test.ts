import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	can: vi.fn(),
	getPermissions: vi.fn(),
	profile: vi.fn(),
	get: vi.fn(),
	preferredClient: vi.fn()
}));
vi.mock('#lib/atproto/preferred-client.server.js', () => ({
	getPreferredClientRecord: mocks.preferredClient
}));
vi.mock('#lib/atproto/server/oauth.js', () => ({
	getAuth: () => ({ api: { can: mocks.can, getPermissions: mocks.getPermissions } })
}));
vi.mock('#lib/contrail.js', () => ({ getViewerProfileFromContrail: mocks.profile }));
vi.mock('#lib/contrail/index.js', () => ({ getServerClient: () => ({ get: mocks.get }) }));
import { load } from './+layout.server';

const request = (did: string | null) =>
	({ locals: { did, client: did ? {} : null } }) as Parameters<typeof load>[0];
beforeEach(() => {
	vi.resetAllMocks();
	mocks.profile.mockResolvedValue(null);
	mocks.preferredClient.mockResolvedValue(null);
});

describe('viewer permission state', () => {
	it('does not fetch or wait for the preferred client while rendering a page', async () => {
		mocks.preferredClient.mockImplementation(() => new Promise(() => {}));
		const data = await load(request('did:plc:alice'));
		expect(data).toMatchObject({ did: 'did:plc:alice' });
		expect(data).not.toHaveProperty('preferredSocialClient');
		expect(mocks.preferredClient).not.toHaveBeenCalled();
	});
	it('shares one token snapshot with reporting and does not infer a grant from requests', async () => {
		Object.assign(env, {
			REPORT_ORIGIN: 'https://mod.example.com',
			REPORT_GROUP: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
			REPORT_HANDLE: '@mods.example'
		});
		try {
			const did = 'did:plc:alice';
			const scope =
				'rpc?aud=did:web:mod.example.com%23atmo_mod&lxm=tools.atmo.moderation.createReport';
			for (const granted of [false, true]) {
				mocks.getPermissions.mockResolvedValue({
					did,
					requestedScope: [scope],
					grantedScope: granted ? [scope] : []
				});
				expect(await load(request(did))).toMatchObject({
					reporting: { granted, scope, recipient: '@mods.example' }
				});
			}
			expect(await load(request(null))).not.toHaveProperty('reporting');
			expect(mocks.getPermissions).toHaveBeenCalledTimes(2);
			expect(mocks.can).not.toHaveBeenCalled();
		} finally {
			delete env.REPORT_ORIGIN;
			delete env.REPORT_GROUP;
			delete env.REPORT_HANDLE;
		}
	});
	it('evaluates direct Space reporting grants from the same token snapshot', async () => {
		Object.assign(env, {
			REPORT_GROUP: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
			REPORT_HANDLE: '@mods.example'
		});
		try {
			const did = 'did:plc:alice';
			const scope =
				'space:tools.atmo.moderation.intake?authority=did:plc:aaaaaaaaaaaaaaaaaaaaaaaa&skey=self&collection=tools.atmo.moderation.appeal&collection=tools.atmo.moderation.report&action=create';
			for (const granted of [false, true]) {
				mocks.getPermissions.mockResolvedValue({
					did,
					requestedScope: [scope],
					grantedScope: granted ? [scope] : []
				});
				expect(await load(request(did))).toMatchObject({
					reporting: { mode: 'direct', granted, scope, recipient: '@mods.example' }
				});
			}
			expect(mocks.getPermissions).toHaveBeenCalledTimes(2);
			expect(mocks.can).not.toHaveBeenCalled();
		} finally {
			delete env.REPORT_GROUP;
			delete env.REPORT_HANDLE;
		}
	});
	it('never grants posting to a signed-out viewer', async () => {
		expect(await load(request(null))).toEqual({
			did: null,
			profile: null,
			canPostToBluesky: false,
			isModerator: false
		});
		expect(mocks.can).not.toHaveBeenCalled();
		expect(mocks.preferredClient).not.toHaveBeenCalled();
	});
	it.each([false, true])('forwards the actual token capability: %s', async (granted) => {
		mocks.can.mockResolvedValue(granted);
		expect(await load(request('did:plc:alice'))).toMatchObject({ canPostToBluesky: granted });
		expect(mocks.can).toHaveBeenCalledExactlyOnceWith({
			type: 'repo',
			collection: 'app.bsky.feed.post',
			action: 'create'
		});
		expect(mocks.get).not.toHaveBeenCalled();
	});
	it('fails closed without discarding the authenticated viewer after a transient check failure', async () => {
		mocks.can.mockRejectedValue(new Error('temporary failure'));
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		expect(await load(request('did:plc:alice'))).toMatchObject({
			did: 'did:plc:alice',
			canPostToBluesky: false
		});
		warn.mockRestore();
	});
});
