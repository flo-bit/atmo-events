import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AtprotoAuthConfig } from '@svelte-atproto/oauth/server';
import { scopes } from '#lib/atproto/settings.js';
import {
	declaredHostScopes,
	GUEST_RESPONSE_SCOPE,
	LEGACY_BETA_SCOPE
} from '#lib/private-events/scopes.js';

const mocks = vi.hoisted(() => ({
	create: vi.fn<(config: AtprotoAuthConfig) => unknown>(() => ({ api: {}, handlers: {} }))
}));
vi.mock('@svelte-atproto/oauth/server', () => ({ createAtprotoAuth: mocks.create }));

/** What the sign-in library is set up with, with these settings. */
async function configured(settings: {
	groupHost?: string;
	groups?: string;
	reports?: boolean;
	previous?: string;
}) {
	// A fresh module each time: the auth is made once per isolate.
	vi.resetModules();
	mocks.create.mockClear();
	const { env } = await import('cloudflare:workers');
	Object.assign(env, {
		OAUTH_PUBLIC_URL: 'https://atmo.example',
		COOKIE_SECRET: 'secret',
		CLIENT_ASSERTION_KEY: 'private-key',
		GROUP_HOST_URL: settings.groupHost,
		GROUPS: settings.groups,
		REPORT_PREVIOUS_ORIGINS: settings.previous
	});
	if (settings.reports)
		Object.assign(env, {
			REPORT_GROUP: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
			REPORT_HANDLE: '@mods.example'
		});
	const { getAuth } = await import('#lib/atproto/server/oauth.js');
	getAuth();
	return mocks.create.mock.calls[0][0] as AtprotoAuthConfig;
}

/** The scope a person's client metadata declares, with these settings. */
const declared = async (settings: { groupHost?: string; groups?: string }) =>
	(await configured(settings)).scope;

afterEach(async () => {
	vi.unstubAllEnvs();
	const { env } = await import('cloudflare:workers');
	Reflect.deleteProperty(env, 'GROUP_HOST_URL');
	Reflect.deleteProperty(env, 'GROUPS');
	delete env.REPORT_ORIGIN;
	delete env.REPORT_GROUP;
	delete env.REPORT_HANDLE;
	delete env.REPORT_PREVIOUS_ORIGINS;
});

it('declares intake only on the personal client and keeps the retired RPC out of metadata', async () => {
	const current =
		'space:tools.atmo.moderation.intake?authority=did:plc:aaaaaaaaaaaaaaaaaaaaaaaa&skey=self&collection=tools.atmo.moderation.appeal&collection=tools.atmo.moderation.report&action=create';
	const former =
		'rpc?aud=did:web:old.example.com%23atmo_mod&lxm=tools.atmo.moderation.createReport';
	const previous =
		'https://old.example.com, https://old.example.com, rpc:other.example.method?aud=*, https://bad.example/xrpc';
	vi.stubEnv('VITE_GUEST_RESPONSES', '1');
	const enabled = await configured({ reports: true, previous });
	expect(enabled.scope).toContain(GUEST_RESPONSE_SCOPE);
	expect(enabled.replayGrantedRpc).toEqual([former]);
	expect(enabled.replayGrantedScopes).toEqual([current]);
	const both = await configured({ reports: true, groups: 'true', previous });
	expect(both.delegated?.scope).not.toContain(current);
	expect(both.delegated?.scope).not.toContain(GUEST_RESPONSE_SCOPE);
	expect(both.delegated).not.toHaveProperty('replayGrantedScopes');
	const off = await configured({ previous, groups: 'true' });
	expect(off.scope).not.toContain(former);
	expect(off.scope).not.toContain(current);
	expect(off.replayGrantedRpc).toEqual([former]);
	expect(off.delegated).not.toHaveProperty('replayGrantedRpc');
	expect(off.delegated?.scope).not.toContain(former);
	expect(enabled.scope).toEqual([...scopes, current, ...declaredHostScopes(), LEGACY_BETA_SCOPE]);
});

describe("a person's sign-in permissions, with groups", () => {
	it("are exactly main's with groups off, as a blank group host leaves them", async () => {
		const main = [...scopes, ...declaredHostScopes(), LEGACY_BETA_SCOPE];
		expect(await declared({})).toEqual(main);
		expect(await declared({ groupHost: '  ' })).toEqual(main);
	});

	it('add joining and "your groups" with groups on', async () => {
		const groups = [
			'include:org.atgrp.authParticipate',
			'rpc:org.atgrp.internal.getActorGroups?aud=*',
			'rpc:org.atgrp.internal.getJoinRequest?aud=*',
			'space:org.atgrp.members?authority=*&action=read_self',
			// A group's calendar in one listing at its host: declared from the start, so no one who
			// joins a group is asked a second time for it.
			'rpc:org.atgrp.internal.listSpaceRecords?aud=*'
		];
		// Private events declare the guest scope already, which groups ask for too: it is declared once.
		expect(await declared({ groupHost: 'https://host.example' })).toEqual([
			...scopes,
			...declaredHostScopes(),
			LEGACY_BETA_SCOPE,
			...groups
		]);
		// The same with groups turned on and no group host named.
		expect(await declared({ groups: 'true' })).toEqual([
			...scopes,
			...declaredHostScopes(),
			LEGACY_BETA_SCOPE,
			...groups
		]);
	});
});

describe('the client a person signs in as a group with', () => {
	it('is set up beside the main one with groups on, at its own addresses, and not at all with groups off', async () => {
		for (const on of [{ groupHost: 'https://host.example' }, { groups: 'true' }]) {
			expect((await configured(on)).delegated).toMatchObject({
				metadataPath: '/oauth/group/client-metadata.json',
				redirectPath: '/oauth/group/callback',
				accept: expect.any(Function)
			});
		}
		expect((await configured({})).delegated).toBeUndefined();
	});
});
