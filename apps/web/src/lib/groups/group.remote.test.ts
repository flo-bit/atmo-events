import { beforeEach, describe, expect, it, vi } from 'vitest';
import { error } from '@sveltejs/kit';
import { TokenRefreshError } from '@atcute/oauth-node-client';
import * as v from 'valibot';
import { GroupsError } from '@atmo-dev/groups';
import { GroupEventRefused } from './server/group-events';

const mocks = vi.hoisted(() => ({
	getRequestEvent: vi.fn(),
	requireGroupWriter: vi.fn(),
	requireLinkedAbilities: vi.fn(),
	requireStoredLink: vi.fn(),
	notifyIndex: vi.fn(),
	unlinkGroup: vi.fn(),
	handle: vi.fn(),
	putMembersOnlyEvent: vi.fn(),
	turnOnMembersOnly: vi.fn(),
	callerSession: vi.fn()
}));
// Each command keeps its schema, which SvelteKit checks the input against before the handler runs.
vi.mock('$app/server', () => ({
	command: (schema: unknown, handler: unknown) =>
		Object.assign(handler as object, { __: { type: 'command' }, schema }),
	getRequestEvent: mocks.getRequestEvent
}));
vi.mock('./server/context', () => ({
	GROUP_NOT_FOUND: 'Group not found',
	requireGroupWriter: mocks.requireGroupWriter,
	requireLinkedAbilities: mocks.requireLinkedAbilities,
	requireStoredLink: mocks.requireStoredLink
}));
vi.mock('#lib/private-events/server/caller.js', () => ({ callerSession: mocks.callerSession }));
vi.mock('./server/group', () => ({
	notifyIndex: mocks.notifyIndex
}));
vi.mock('./server/sign-in', () => ({ unlinkGroup: mocks.unlinkGroup }));
vi.mock('./server/group-events', async (importActual) => ({
	...(await importActual<typeof import('./server/group-events')>()),
	putMembersOnlyEvent: mocks.putMembersOnlyEvent,
	turnOnMembersOnly: mocks.turnOnMembersOnly
}));

import {
	deleteGroupEvent,
	putGroupEvent,
	turnOnMembersOnlyEvents,
	unlinkGroupSession,
	uploadGroupBlob
} from './group.remote';

const GROUP = 'did:plc:group';
const ALICE = 'did:plc:alice';

/** A write refused for the person's role, in the page's words. */
const ROLE_REFUSAL = {
	status: 403,
	body: { message: 'Your role in this group no longer allows that.' }
};

beforeEach(() => {
	vi.resetAllMocks();
	mocks.getRequestEvent.mockReturnValue({ locals: { did: ALICE } });
	mocks.requireGroupWriter.mockResolvedValue({ did: GROUP, handle: mocks.handle });
	mocks.handle.mockImplementation(async () => Response.json({ uri: 'at://u', cid: 'c' }));
	mocks.callerSession.mockResolvedValue(null);
});

describe('group writes', () => {
	it('does not accept custom pages through delegated writes', async () => {
		for (const placement of ['everyone', 'members'] as const) {
			for (const record of [
				{ atmoPage: { uri: 'page', cid: 'pin' } },
				{ atmoLinkPreview: { mode: 'uploaded' } }
			]) {
				await expect(
					putGroupEvent({ groupDid: GROUP, rkey: 'r', placement, record })
				).rejects.toMatchObject({ status: 403 });
			}
		}
		expect(mocks.handle).not.toHaveBeenCalled();
	});
	it("go out only on the caller's own linked session", async () => {
		mocks.requireGroupWriter.mockImplementation(() => error(404, 'Group not found'));
		await expect(putGroupEvent({ groupDid: GROUP, rkey: 'r', record: {} })).rejects.toMatchObject({
			status: 404
		});
		expect(mocks.requireGroupWriter).toHaveBeenCalledWith(GROUP, ALICE);
		expect(mocks.handle).not.toHaveBeenCalled();
	});

	it("write an event to the group's own repo and tell the index of that record alone", async () => {
		// The host's answer names another record: neither the index nor the page goes by it.
		mocks.handle.mockImplementation(async () =>
			Response.json({ uri: 'at://did:plc:other/app.bsky.feed.post/x', cid: 'c' })
		);
		const uri = `at://${GROUP}/community.lexicon.calendar.event/r`;
		expect(await putGroupEvent({ groupDid: GROUP, rkey: 'r', record: { name: 'Meet' } })).toEqual({
			uri,
			cid: 'c'
		});
		const [pathname, init] = mocks.handle.mock.calls[0];
		expect(pathname).toBe('/xrpc/com.atproto.repo.putRecord');
		expect(JSON.parse(init.body)).toEqual({
			repo: GROUP,
			collection: 'community.lexicon.calendar.event',
			rkey: 'r',
			// The package names the record's type when the record does not.
			record: { $type: 'community.lexicon.calendar.event', name: 'Meet' }
		});
		expect(mocks.notifyIndex).toHaveBeenCalledWith(uri);
	});

	it('delete an event from the group repo and tell the index', async () => {
		await deleteGroupEvent({ groupDid: GROUP, rkey: 'r' });
		const [pathname, init] = mocks.handle.mock.calls[0];
		expect(pathname).toBe('/xrpc/com.atproto.repo.deleteRecord');
		expect(JSON.parse(init.body)).toEqual({
			repo: GROUP,
			collection: 'community.lexicon.calendar.event',
			rkey: 'r'
		});
		expect(mocks.notifyIndex).toHaveBeenCalledWith(
			`at://${GROUP}/community.lexicon.calendar.event/r`
		);
	});

	it('upload a blob as the group, of the type it was given, and return it', async () => {
		const blob = { $type: 'blob', ref: { $link: 'bafy' }, mimeType: 'image/png', size: 3 };
		mocks.handle.mockImplementation(async () => Response.json({ blob }));
		expect(
			await uploadGroupBlob({ groupDid: GROUP, bytes: [1, 2, 3], mimeType: 'image/png' })
		).toEqual(blob);
		expect(mocks.requireGroupWriter).toHaveBeenCalledWith(GROUP, ALICE);
		const [pathname, init] = mocks.handle.mock.calls[0];
		expect(pathname).toBe('/xrpc/com.atproto.repo.uploadBlob');
		expect(init.headers).toEqual({ 'content-type': 'image/png' });
		expect([...new Uint8Array(await init.body.arrayBuffer())]).toEqual([1, 2, 3]);
	});

	it('report a refusal for the role as a 403 with a reason, without the PDS wording, and keep the link', async () => {
		mocks.handle.mockImplementation(async () =>
			Response.json({ error: 'Forbidden', message: 'x' }, { status: 403 })
		);
		for (const write of [
			() => putGroupEvent({ groupDid: GROUP, rkey: 'r', record: {} }),
			() => deleteGroupEvent({ groupDid: GROUP, rkey: 'r' }),
			() => uploadGroupBlob({ groupDid: GROUP, bytes: [1], mimeType: 'image/png' })
		]) {
			await expect(write()).rejects.toMatchObject(ROLE_REFUSAL);
		}
		mocks.putMembersOnlyEvent.mockRejectedValue(
			new GroupsError('refused', 'NotAuthorized', { reason: 'no-permission', status: 403 })
		);
		await expect(
			putGroupEvent({ groupDid: GROUP, rkey: 'r', record: {}, placement: 'members' })
		).rejects.toMatchObject(ROLE_REFUSAL);
		expect(mocks.notifyIndex).not.toHaveBeenCalled();
		// The page says why once the host refuses again; an admin's change of role makes it work.
		expect(mocks.unlinkGroup).not.toHaveBeenCalled();
	});

	it('report a link the host no longer takes as a 403 that says to approve again', async () => {
		mocks.handle.mockResolvedValue(Response.json({ error: 'invalid_token' }, { status: 401 }));
		await expect(putGroupEvent({ groupDid: GROUP, rkey: 'r', record: {} })).rejects.toMatchObject({
			status: 403,
			body: { message: expect.stringContaining('Approve it again') }
		});
		mocks.handle.mockRejectedValue(new TokenRefreshError(GROUP, 'invalid_grant'));
		await expect(deleteGroupEvent({ groupDid: GROUP, rkey: 'r' })).rejects.toMatchObject({
			status: 403,
			body: { message: expect.stringContaining('Approve it again') }
		});
		expect(mocks.unlinkGroup).not.toHaveBeenCalled();
	});

	it('report an outage as a 502, without the PDS wording', async () => {
		mocks.handle.mockImplementation(async () =>
			Response.json({ error: 'InternalServerError', message: 'x' }, { status: 500 })
		);
		await expect(putGroupEvent({ groupDid: GROUP, rkey: 'r', record: {} })).rejects.toMatchObject({
			status: 502,
			body: { message: 'Saving the event failed' }
		});
		await expect(
			uploadGroupBlob({ groupDid: GROUP, bytes: [1], mimeType: 'image/png' })
		).rejects.toMatchObject({ status: 502, body: { message: 'Upload failed' } });
		// An answer that names no record written is no save either.
		mocks.handle.mockImplementation(async () => Response.json({}));
		await expect(putGroupEvent({ groupDid: GROUP, rkey: 'r', record: {} })).rejects.toMatchObject({
			status: 502,
			body: { message: 'Saving the event failed' }
		});
		expect(mocks.notifyIndex).not.toHaveBeenCalled();
	});
});

describe('what the commands take', () => {
	const DIDS = [
		'did:plc:ewvi7nxzyoun6zhxrhs64oiz',
		'did:web:groups.example',
		'did:web:host%3A2583'
	];
	const NOT_DIDS = [
		'',
		'plc:ewvi7nxzyoun6zhxrhs64oiz',
		'did:plc:',
		'did:PLC:ewvi7nxzyoun6zhxrhs64oiz',
		'did:plc:a/b',
		'did:plc:a b',
		'did:plc:a?b',
		'did:plc:a\n',
		`did:plc:${'a'.repeat(2049)}`
	];
	const RKEYS = ['3jzfcijpj2z2a', 'self', 'a.b_c:d~e-f'];
	const NOT_RKEYS = ['', 'a/b', '../a', 'a b', 'a?b', 'a#b', 'x'.repeat(513)];

	const accepts = (command: unknown, input: unknown) =>
		v.safeParse((command as { schema: v.GenericSchema }).schema, input).success;
	const commands = [
		['unlinkGroupSession', unlinkGroupSession, (groupDid: string) => ({ groupDid })],
		[
			'putGroupEvent',
			putGroupEvent,
			(groupDid: string, rkey = 'r') => ({ groupDid, rkey, record: {} })
		],
		['deleteGroupEvent', deleteGroupEvent, (groupDid: string, rkey = 'r') => ({ groupDid, rkey })],
		[
			'uploadGroupBlob',
			uploadGroupBlob,
			(groupDid: string) => ({ groupDid, bytes: [1], mimeType: 'image/png' })
		]
	] as const;

	it.each(commands)('%s takes a group only by its DID', (_name, command, input) => {
		for (const did of DIDS) expect(accepts(command, input(did)), did).toBe(true);
		for (const did of NOT_DIDS) expect(accepts(command, input(did)), did).toBe(false);
	});

	it.each([commands[1], commands[2]])('%s takes only a record key', (_name, command, input) => {
		for (const rkey of RKEYS) expect(accepts(command, input(GROUP, rkey)), rkey).toBe(true);
		for (const rkey of NOT_RKEYS) expect(accepts(command, input(GROUP, rkey)), rkey).toBe(false);
	});
});

describe('unlink', () => {
	it("forgets only the caller's own link, without needing it to work", async () => {
		mocks.requireStoredLink.mockResolvedValue(ALICE);
		await unlinkGroupSession({ groupDid: GROUP });
		expect(mocks.requireStoredLink).toHaveBeenCalledWith(GROUP, ALICE);
		expect(mocks.requireGroupWriter).not.toHaveBeenCalled();
		expect(mocks.unlinkGroup).toHaveBeenCalledWith(GROUP, ALICE);
	});
});

describe('turning members-only events on', () => {
	beforeEach(() => {
		mocks.requireLinkedAbilities.mockResolvedValue({
			writer: { did: GROUP, handle: mocks.handle },
			can: { turnOnMembersOnly: true, membersOnly: false }
		});
	});

	it("does it as the group, on the caller's own link", async () => {
		mocks.turnOnMembersOnly.mockResolvedValue({ state: 'ready', posters: [], space: 's' });
		expect(await turnOnMembersOnlyEvents({ groupDid: GROUP })).toEqual({ ok: true });
		expect(mocks.requireLinkedAbilities).toHaveBeenCalledWith(GROUP, ALICE);
		expect(mocks.turnOnMembersOnly).toHaveBeenCalledWith({ did: GROUP, handle: mocks.handle });
	});

	it.each([
		[
			'turns the calendar down by a name of its own',
			new GroupsError('refused', 'InvalidPolicy', { reason: 'invalid-request', status: 400 }),
			/didn't take the group's calendar/
		],
		[
			'has a calendar atmo may not post to',
			new GroupEventRefused('calendar-space-not-granted'),
			new GroupEventRefused('calendar-space-not-granted').message
		]
	])('says plainly why, when the group host %s', async (_, thrown, message) => {
		mocks.turnOnMembersOnly.mockRejectedValue(thrown);
		await expect(turnOnMembersOnlyEvents({ groupDid: GROUP })).rejects.toMatchObject({
			status: 409,
			body: { message: expect.stringMatching(message) }
		});
	});

	it('is refused, with nothing read or chosen, for a link that may post there but not make the calendar', async () => {
		mocks.requireLinkedAbilities.mockResolvedValue({
			writer: { did: GROUP, handle: mocks.handle },
			can: { turnOnMembersOnly: false, membersOnly: true }
		});
		await expect(turnOnMembersOnlyEvents({ groupDid: GROUP })).rejects.toMatchObject({
			status: 403
		});
		expect(mocks.turnOnMembersOnly).not.toHaveBeenCalled();
		expect(mocks.handle).not.toHaveBeenCalled();
	});
});
