import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { spaceRecordUri } from '@atmo-dev/groups/ids';
import { memoryKV, type MemoryKV } from './__fixtures__/kv';
import {
	confirmAdmitted,
	confirmMembership,
	forgetJoinRequest,
	hasConfirmation,
	joinRequested,
	rememberJoinRequest,
	requestedGroups,
	writeConfirmation
} from './confirmation';
import type { XrpcHandle } from './xrpc';

const cookies = vi.hoisted(() => new Map<string, string>());
vi.mock('$app/server', () => ({
	getRequestEvent: () => ({
		cookies: {
			get: (name: string) => cookies.get(name),
			set: (name: string, value: string) => cookies.set(name, value),
			delete: (name: string) => cookies.delete(name)
		}
	})
}));

const ALICE = 'did:plc:alice';
const GROUP = 'did:plc:group';
/** The group at its host, as already checked: nothing is looked up to write a confirmation. */
const AT = { did: GROUP, origin: 'https://host.example' };
const MEMBERS = `at:space/${GROUP}/org.atgrp.members/self`;
const CONFIRMATION = spaceRecordUri(MEMBERS, ALICE, 'org.atgrp.confirmation', 'self');
/** What a PDS answers a write, or a read, of the confirmation. */
const stored = () => Response.json({ uri: CONFIRMATION, cid: 'bafyconfirmation', value: {} });
/** The participate set's members-space grant, as a PDS hands it back expanded. */
const GRANT = 'space:org.atgrp.members?authority=*&skey=self&collection=org.atgrp.confirmation';

function member(scope = `atproto ${GRANT}`, answer: () => Response = stored) {
	const handle = vi.fn<XrpcHandle>(async () => answer());
	return { did: ALICE, scope, handle };
}

const body = (handle: ReturnType<typeof member>['handle']) =>
	JSON.parse(String(handle.mock.calls[0][1].body));

let kv: MemoryKV;

beforeEach(() => {
	vi.restoreAllMocks();
	kv = memoryKV();
	Object.assign(env, { OAUTH_STATES: kv });
	cookies.clear();
});

describe('a request to join made here', () => {
	it('is noted under the person, for that group, until it is forgotten', async () => {
		expect(await joinRequested(ALICE, GROUP)).toBe(false);
		await rememberJoinRequest(ALICE, GROUP);
		expect(await joinRequested(ALICE, GROUP)).toBe(true);
		expect(await joinRequested(ALICE, 'did:plc:other')).toBe(false);
		expect(await joinRequested('did:plc:bob', GROUP)).toBe(false);
		expect(kv.ttlOf(`group:join-requested:${ALICE}/${GROUP}`)).toBe(90 * 24 * 60 * 60);
		await forgetJoinRequest(ALICE, GROUP);
		expect(await joinRequested(ALICE, GROUP)).toBe(false);
	});

	it('once admitted, has the confirmation written and is then forgotten', async () => {
		await rememberJoinRequest(ALICE, GROUP);
		const person = member();
		expect(await confirmAdmitted(person, AT)).toBe(true);
		expect(person.handle.mock.calls[0][0]).toBe('/xrpc/com.atproto.space.createRecord');
		expect(await joinRequested(ALICE, GROUP)).toBe(false);
	});

	it('is kept when the confirmation could not be written, for the next visit', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		await rememberJoinRequest(ALICE, GROUP);
		expect(
			await confirmAdmitted(
				member(undefined, () => new Response('', { status: 502 })),
				AT
			)
		).toBe(false);
		expect(await joinRequested(ALICE, GROUP)).toBe(true);
	});
});

describe('the requests to join noted for a person', () => {
	it('lists the groups of theirs alone, by DID', async () => {
		await rememberJoinRequest(ALICE, GROUP);
		await rememberJoinRequest(ALICE, 'did:plc:other');
		await rememberJoinRequest('did:plc:alicea', 'did:plc:not-hers');
		expect((await requestedGroups(ALICE)).sort()).toEqual(['did:plc:group', 'did:plc:other']);
		expect(await requestedGroups('did:plc:bob')).toEqual([]);
	});
});

describe('whether a member confirmed', () => {
	it("reads their own confirmation in the group's members space, at their own PDS", async () => {
		const person = member();
		expect(await hasConfirmation(person, AT)).toBe(true);
		const read = new URL(person.handle.mock.calls[0][0], 'https://pds.example');
		expect(read.pathname).toBe('/xrpc/com.atproto.space.getRecord');
		expect(Object.fromEntries(read.searchParams)).toEqual({
			space: MEMBERS,
			repo: ALICE,
			collection: 'org.atgrp.confirmation',
			rkey: 'self'
		});
		const none = member(undefined, () =>
			Response.json({ error: 'RecordNotFound' }, { status: 400 })
		);
		expect(await hasConfirmation(none, AT)).toBe(false);
	});
});

describe("a member's confirmation", () => {
	it("is created in the person's own repo in the group's members space, keyed self", async () => {
		vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-26T12:00:00.000Z') });
		const person = member();
		expect(await writeConfirmation(person, AT)).toBe('written');
		vi.useRealTimers();
		expect(person.handle.mock.calls[0][0]).toBe('/xrpc/com.atproto.space.createRecord');
		expect(body(person.handle)).toEqual({
			space: MEMBERS,
			repo: ALICE,
			collection: 'org.atgrp.confirmation',
			rkey: 'self',
			record: { $type: 'org.atgrp.confirmation', createdAt: '2026-11-26T12:00:00.000Z' }
		});
	});

	it('keeps one already there, and is skipped without the grant, as on a PDS without spaces', async () => {
		const present = member(undefined, () =>
			Response.json({ error: 'RecordAlreadyExists' }, { status: 400 })
		);
		expect(await writeConfirmation(present, AT)).toBe('present');

		const none = member('atproto');
		expect(await writeConfirmation(none, AT)).toBe('skipped');
		expect(none.handle).not.toHaveBeenCalled();
	});

	it('is not written for a group at a host this site does not ask', async () => {
		const person = member();
		await expect(
			writeConfirmation(person, { did: GROUP, origin: 'https://10.0.0.7' })
		).rejects.toMatchObject({ kind: 'not-a-group-host' });
		expect(person.handle).not.toHaveBeenCalled();
	});

	it('never throws on a visit: a later visit writes it again', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const failing = member(undefined, () => new Response('', { status: 500 }));
		await expect(confirmMembership(failing, AT)).resolves.toBeUndefined();
		expect(failing.handle).toHaveBeenCalledOnce();
	});
});
