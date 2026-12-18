import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as v from 'valibot';

const mocks = vi.hoisted(() => ({
	open: vi.fn(),
	answer: vi.fn(),
	create: vi.fn(),
	copy: vi.fn(),
	session: vi.fn(),
	revoke: vi.fn(),
	event: { url: new URL('https://atmo.example/x'), locals: {} }
}));
// A command as its schema and its handler, so a test can check what input reaches the handler.
vi.mock('$app/server', () => ({
	command: (schema: unknown, handler: (input: unknown) => unknown) =>
		Object.assign((input: unknown) => handler(v.parse(schema as v.GenericSchema, input)), {
			__: { type: 'command' }
		}),
	getRequestEvent: () => mocks.event
}));
const caller = { did: 'did:plc:hosthosthosthosthosthost', scope: '', handle: vi.fn() };
vi.mock('./server/caller', () => ({ callerSession: mocks.session }));
vi.mock('./server/events', () => ({ PrivateEventRefused: class extends Error {} }));
vi.mock('./server/invites', () => ({
	openInvite: mocks.open,
	answerInvite: mocks.answer,
	createInviteLink: mocks.create,
	copyInviteLink: mocks.copy,
	revokeInviteLinks: mocks.revoke
}));

const { answerInvite, copyInviteLink, createInviteLink, openInvite, revokeInviteLink } =
	await import('./invites.remote');

const ID = 'a'.repeat(22);
const SECRET = 's'.repeat(43);

beforeEach(() => {
	mocks.open.mockReset();
	mocks.answer.mockReset();
	mocks.create.mockReset();
	mocks.copy.mockReset();
	mocks.session.mockResolvedValue(caller);
	mocks.revoke.mockReset();
});

describe('the invite link commands', () => {
	it('opens a link with its id and secret, or no secret after a sign-in', async () => {
		await openInvite({ id: ID, secret: SECRET });
		expect(mocks.open).toHaveBeenLastCalledWith(mocks.event, { id: ID, secret: SECRET });
		await openInvite({ id: ID, secret: null });
		expect(mocks.open).toHaveBeenLastCalledWith(mocks.event, { id: ID, secret: null });
	});

	it('passes on nothing that names a person, a host or an event', async () => {
		const extra = { did: 'did:plc:x', host: 'did:plc:y', rkey: 'z', member: 'did:plc:w' };
		await answerInvite({ id: ID, secret: SECRET, status: 'going', cid: 'bafy', ...extra } as never);
		expect(mocks.answer).toHaveBeenCalledExactlyOnceWith(mocks.event, {
			id: ID,
			secret: SECRET,
			status: 'going',
			cid: 'bafy'
		});
		await openInvite({ id: ID, secret: SECRET, ...extra } as never);
		expect(mocks.open).toHaveBeenCalledExactlyOnceWith(mocks.event, { id: ID, secret: SECRET });
	});

	it('takes each answer the lexicon has, and no other', async () => {
		for (const status of ['going', 'interested', 'notgoing'] as const) {
			await answerInvite({ id: ID, secret: null, status, cid: null });
		}
		expect(mocks.answer).toHaveBeenCalledTimes(3);
		expect(() =>
			answerInvite({ id: ID, secret: null, status: 'maybe' as never, cid: null })
		).toThrow();
	});

	it('refuses input of the wrong type or absurd length before anything runs', () => {
		for (const input of [
			{ id: 1, secret: SECRET },
			{ id: ID },
			{ id: ID, secret: 5 },
			{ id: 'a'.repeat(65), secret: SECRET },
			{ id: ID, secret: 's'.repeat(129) },
			null
		]) {
			expect(() => openInvite(input as never)).toThrow();
		}
		expect(() =>
			answerInvite({ id: ID, secret: null, status: 'going', cid: 'c'.repeat(257) })
		).toThrow();
		expect(mocks.open).not.toHaveBeenCalled();
		expect(mocks.answer).not.toHaveBeenCalled();
	});

	it('makes a link for the caller’s own event, at this site’s origin', async () => {
		await createInviteLink({ rkey: '3kabc' });
		expect(mocks.create).toHaveBeenCalledExactlyOnceWith(caller, '3kabc', 'https://atmo.example');
		for (const rkey of ['', 'a/b', '../x', 'a b']) {
			expect(() => createInviteLink({ rkey })).toThrow();
		}
		expect(mocks.create).toHaveBeenCalledOnce();
	});

	it('requires a valid session to copy and never accepts a host or origin from the request', async () => {
		const input = { rkey: '3kabc', id: ID, host: 'did:plc:x', origin: 'https://other.example' };
		mocks.session.mockResolvedValueOnce(null);
		await expect(copyInviteLink(input)).rejects.toMatchObject({ status: 401 });
		expect(mocks.copy).not.toHaveBeenCalled();
		await copyInviteLink(input);
		expect(mocks.copy).toHaveBeenCalledExactlyOnceWith(
			caller,
			{ rkey: '3kabc', id: ID },
			'https://atmo.example'
		);
	});

	it('revokes one named link of the caller’s, never all of them by leaving the id out', async () => {
		await revokeInviteLink({ rkey: '3kabc', id: ID });
		expect(mocks.revoke).toHaveBeenCalledExactlyOnceWith(caller, { rkey: '3kabc', id: ID });
		expect(() => revokeInviteLink({ rkey: '3kabc' } as never)).toThrow();
		expect(() => revokeInviteLink({ rkey: 'a/b', id: ID })).toThrow();
		expect(mocks.revoke).toHaveBeenCalledOnce();
	});
});
