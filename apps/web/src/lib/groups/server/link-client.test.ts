import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import type { DelegatedGrant } from '@svelte-atproto/oauth/server';
import {
	GROUP_SESSION_SCOPE,
	GROUP_SESSION_SCOPES,
	groupLinkClient,
	keepsApproval
} from './link-client';

const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const GROUP = 'did:plc:group';
/** What a group host grants an admin of all this site asks for: the calendar set handed back
 *  expanded, a grant for each collection, and the meta read made the group's. */
const GRANTED = [
	'atproto',
	`space:org.atgrp.meta?authority=${GROUP}&skey=self&action=read`,
	'repo:community.lexicon.calendar.event?action=create&action=update&action=delete',
	'repo:community.lexicon.calendar.rsvp?action=create&action=update&action=delete',
	'blob?accept=image/*'
];
/** A member whose roles let them read the group and write nothing. */
const NO_POSTING = ['atproto', `space:org.atgrp.meta?authority=${GROUP}&skey=self&action=read`];

/** A new approval as the library hands it over, before anything is stored. */
const approval = (scope: string[], tokenResponse: Record<string, unknown> = {}) =>
	({ owner: ALICE, account: GROUP, scope, tokenResponse }) as unknown as DelegatedGrant;

beforeEach(() => {
	Object.assign(env, {
		OAUTH_PUBLIC_URL: 'https://atmo.example',
		GROUP_HOST_URL: 'https://host.example'
	});
	Reflect.deleteProperty(env, 'GROUPS');
});

describe('the group client', () => {
	it("is a client of its own, at its own addresses, named with the web manifest's name and icon", () => {
		expect(groupLinkClient()).toEqual({
			scope: GROUP_SESSION_SCOPES,
			metadataPath: '/oauth/group/client-metadata.json',
			redirectPath: '/oauth/group/callback',
			metadata: { client_name: 'atmo.rsvp', logo_uri: 'https://atmo.example/icon-192.png' },
			accept: keepsApproval
		});
	});

	it('takes the public address as an origin, as the library does', () => {
		Object.assign(env, { OAUTH_PUBLIC_URL: 'https://atmo.example/' });
		expect(groupLinkClient()?.metadata?.logo_uri).toBe('https://atmo.example/icon-192.png');
	});

	it('names nothing to show without a public address, where the library uses its loopback client', () => {
		Reflect.deleteProperty(env, 'OAUTH_PUBLIC_URL');
		expect(groupLinkClient()).not.toHaveProperty('metadata');
	});

	it('is not there with groups off, so the library mounts no second client', () => {
		Reflect.deleteProperty(env, 'GROUP_HOST_URL');
		expect(groupLinkClient()).toBeUndefined();
		Object.assign(env, { GROUPS: 'true' });
		expect(groupLinkClient()).toBeDefined();
	});

	it('asks for the sign-in itself, the group read, the calendar set and image uploads', () => {
		expect(GROUP_SESSION_SCOPES[0]).toBe('atproto');
		expect(GROUP_SESSION_SCOPE).toBe(GROUP_SESSION_SCOPES.join(' '));
		expect(GROUP_SESSION_SCOPES).toHaveLength(4);
	});
});

describe('which approvals are kept', () => {
	it('keeps one that can post, approved by the person signed in here', () => {
		expect(keepsApproval(approval(GRANTED, { member: ALICE }))).toBe(true);
	});

	it('keeps none from a host that names no one as approving', () => {
		expect(keepsApproval(approval(GRANTED))).toEqual({ reject: 'no-member' });
		// Not a DID the host could mean: it names no one.
		expect(keepsApproval(approval(GRANTED, { member: 7 }))).toEqual({ reject: 'no-member' });
	});

	it('keeps none the host says another member approved, whatever it grants', () => {
		expect(keepsApproval(approval(GRANTED, { member: BOB }))).toEqual({ reject: 'other-member' });
		expect(keepsApproval(approval(NO_POSTING, { member: BOB }))).toEqual({
			reject: 'other-member'
		});
	});

	it.each([
		['lets atmo do nothing for the group', NO_POSTING],
		['grants nothing at all', []],
		['has a repo grant that cannot be decoded', ['atproto', 'repo:%E0%A4%A']]
	])('keeps none that %s', (_why, scope) => {
		expect(keepsApproval(approval(scope, { member: ALICE }))).toEqual({ reject: 'cannot-post' });
	});
});

describe('the sign-in library, given this client', () => {
	it('serves it as a second client beside the main one, sharing only its key', async () => {
		// The library takes no reserved name, such as .example, for a deployed client.
		Object.assign(env, { OAUTH_PUBLIC_URL: 'https://atmo.rsvp' });
		const { generateClientAssertionKey } = await import('@atcute/oauth-node-client');
		const { createAtprotoAuth } = await import('@svelte-atproto/oauth/server');
		const auth = createAtprotoAuth({
			origin: 'https://atmo.rsvp',
			cookieSecret: 'a-secret-for-this-test-only-0123456789',
			clientAssertionKey: JSON.stringify(await generateClientAssertionKey('k1')),
			scope: ['atproto'],
			delegated: groupLinkClient()
		});
		expect(auth.delegated.metadata).toMatchObject({
			client_id: 'https://atmo.rsvp/oauth/group/client-metadata.json',
			redirect_uris: ['https://atmo.rsvp/oauth/group/callback'],
			jwks_uri: 'https://atmo.rsvp/oauth/jwks.json',
			scope: GROUP_SESSION_SCOPE,
			client_name: 'atmo.rsvp',
			logo_uri: 'https://atmo.rsvp/icon-192.png',
			token_endpoint_auth_method: 'private_key_jwt'
		});
	});
});
