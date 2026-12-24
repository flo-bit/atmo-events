import { beforeEach, describe, expect, it, vi } from 'vitest';
import { spaceRecordUri } from '@atmo-dev/groups/ids';
import { hasConfirmation, confirmMembership, writeConfirmation } from './confirmation';
import type { XrpcHandle } from './xrpc';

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

beforeEach(() => {
	vi.restoreAllMocks();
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

	it('never throws after a join: the page offers it again', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const failing = member(undefined, () => new Response('', { status: 500 }));
		await expect(confirmMembership(failing, AT)).resolves.toBeUndefined();
		expect(failing.handle).toHaveBeenCalledOnce();
	});
});

it('reads only the signed-in member’s own confirmation for this group', async () => {
	const person = member();
	expect(await hasConfirmation(person, AT)).toBe(true);
	const url = new URL(person.handle.mock.calls[0][0], AT.origin);
	expect(Object.fromEntries(url.searchParams)).toEqual({
		space: MEMBERS,
		repo: ALICE,
		collection: 'org.atgrp.confirmation',
		rkey: 'self'
	});
	const missing = member(undefined, () =>
		Response.json({ error: 'RecordNotFound' }, { status: 400 })
	);
	expect(await hasConfirmation(missing, AT)).toBe(false);
});
