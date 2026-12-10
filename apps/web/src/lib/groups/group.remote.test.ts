import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { error } from '@sveltejs/kit';
import { TokenRefreshError } from '@atcute/oauth-node-client';
import * as v from 'valibot';

const mocks = vi.hoisted(() => ({
	getRequestEvent: vi.fn(),
	requireGroupWriter: vi.fn(),
	requireStoredLink: vi.fn(),
	notifyIndex: vi.fn(),
	unlinkGroup: vi.fn(),
	handle: vi.fn()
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
	requireStoredLink: mocks.requireStoredLink
}));
vi.mock('./server/group', () => ({
	notifyIndex: mocks.notifyIndex
}));
vi.mock('./server/sign-in', () => ({
	unlinkGroup: mocks.unlinkGroup
}));

import { memoryKV } from './server/__fixtures__/kv';
import { hasRoleDropNote, noteRoleDrop } from './server/role-note';
import {
	deleteGroupEvent,
	putGroupEvent,
	roleDropShown,
	unlinkGroupSession,
	uploadGroupBlob
} from './group.remote';

const GROUP = 'did:plc:group';
const ALICE = 'did:plc:alice';

beforeEach(() => {
	vi.resetAllMocks();
	mocks.getRequestEvent.mockReturnValue({ locals: { did: ALICE } });
	mocks.requireGroupWriter.mockResolvedValue({ did: GROUP, handle: mocks.handle });
	mocks.handle.mockImplementation(async () => Response.json({ uri: 'at://u', cid: 'c' }));
});

describe('group writes', () => {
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
			record: { name: 'Meet' }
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

	it('report a refusal as a 403 with a reason, without the PDS wording', async () => {
		mocks.handle.mockImplementation(async () =>
			Response.json({ error: 'Forbidden', message: 'x' }, { status: 403 })
		);
		for (const write of [
			() => putGroupEvent({ groupDid: GROUP, rkey: 'r', record: {} }),
			() => deleteGroupEvent({ groupDid: GROUP, rkey: 'r' }),
			() => uploadGroupBlob({ groupDid: GROUP, bytes: [1], mimeType: 'image/png' })
		]) {
			await expect(write()).rejects.toMatchObject({
				status: 403,
				body: { message: 'Your role in this group no longer allows that.' }
			});
		}
		expect(mocks.notifyIndex).not.toHaveBeenCalled();
		// A link that can't post is dropped: the person approves afresh once their role can.
		expect(mocks.unlinkGroup).toHaveBeenCalledTimes(3);
		expect(mocks.unlinkGroup).toHaveBeenCalledWith(GROUP, ALICE);
	});

	it('report the same refusal when the link it drops could not be removed', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		mocks.handle.mockImplementation(async () =>
			Response.json({ error: 'Forbidden', message: 'x' }, { status: 403 })
		);
		mocks.unlinkGroup.mockRejectedValue(new Error('the session store did not answer'));
		await expect(deleteGroupEvent({ groupDid: GROUP, rkey: 'r' })).rejects.toMatchObject({
			status: 403,
			body: { message: 'Your role in this group no longer allows that.' }
		});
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
		['roleDropShown', roleDropShown, (groupDid: string) => ({ groupDid })],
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

	it.each([commands[2], commands[3]])('%s takes only a record key', (_name, command, input) => {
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

describe('the note of a link dropped for the role, once shown', () => {
	const OTHER = 'did:plc:other';
	const BOB = 'did:plc:bob';
	beforeEach(async () => {
		Object.assign(env, { GROUP_HOST_URL: 'https://host.example', OAUTH_STATES: memoryKV() });
		for (const [group, person] of [
			[GROUP, ALICE],
			[OTHER, ALICE],
			[GROUP, BOB]
		]) {
			await noteRoleDrop(group, person);
		}
	});

	it('is cleared for the caller and that group only', async () => {
		expect(await roleDropShown({ groupDid: GROUP })).toEqual({ ok: true });
		expect(await hasRoleDropNote(GROUP, ALICE)).toBe(false);
		expect(await hasRoleDropNote(OTHER, ALICE)).toBe(true);
		expect(await hasRoleDropNote(GROUP, BOB)).toBe(true);
	});

	it('is the same 404 to someone signed out, and clears nothing', async () => {
		mocks.getRequestEvent.mockReturnValue({ locals: { did: null } });
		await expect(roleDropShown({ groupDid: GROUP })).rejects.toMatchObject({ status: 404 });
		expect(await hasRoleDropNote(GROUP, ALICE)).toBe(true);
		expect(await hasRoleDropNote(GROUP, BOB)).toBe(true);
	});
});
