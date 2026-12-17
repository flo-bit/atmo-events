import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVENT_COLLECTION, RSVP_COLLECTION } from '../private-events/ids';
import { allowedPublicEvent, creatorAllowed, pagesEnabled } from './creators';

const mocks = vi.hoisted(() => ({
	request: vi.fn(),
	get: vi.fn(),
	post: vi.fn(),
	current: vi.fn()
}));
vi.mock('$app/server', () => ({
	command: (_schema: unknown, handler: unknown) =>
		Object.assign(handler as object, { __: { type: 'command' } }),
	getRequestEvent: mocks.request
}));
vi.mock('../atproto/server/oauth', () => ({ getAuth: () => ({ api: { can: async () => true } }) }));
vi.mock('#lib/contrail/index.js', () => ({ getServerClient: () => ({}) }));
vi.mock('#lib/contrail.js', () => ({ getEventRecordFromContrail: mocks.current }));
import { createRecord, putRecord, uploadBlob } from '../atproto/repo.remote';
import { ownPages, uploadPage } from './pages.remote';
import { answerEvent } from './answer.remote';

const host = 'did:plc:257wekqxg4hyapkq6k47igmp';
const other = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const collection = EVENT_COLLECTION;
const rkey = 'picnic';
const cid = 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const page = (did: string) => ({ uri: `at://${did}/ing.dasl.masl/page`, cid });
const stored = page(host);
const envelope = {
	did: host,
	rkey,
	uri: `at://${host}/${collection}/${rkey}`,
	cid: 'previous',
	value: { atmoPage: stored }
};
const session = (did: string) =>
	mocks.request.mockReturnValue({ locals: { did, client: { post: mocks.post, get: mocks.get } } });
beforeEach(() => {
	vi.resetAllMocks();
	vi.stubEnv('VITE_EVENT_TILES', '1');
	vi.stubEnv('VITE_EVENT_TILE_CREATORS', host);
	session(other);
	mocks.get.mockResolvedValue({ ok: false, data: { error: 'RecordNotFound' } });
	mocks.post.mockResolvedValue({
		ok: true,
		data: { uri: `at://${other}/${RSVP_COLLECTION}/reply`, cid: 'saved' }
	});
});
afterEach(() => vi.unstubAllEnvs());

describe('creator rollout', () => {
	it('requires a valid explicit list, an enabled flag and matching repository fields', () => {
		expect(allowedPublicEvent(envelope)).toBe(true);
		expect(allowedPublicEvent({ ...envelope, uri: `at://${other}/${collection}/${rkey}` })).toBe(
			false
		);
		expect(creatorAllowed(other)).toBe(false);
		for (const list of [
			undefined,
			'',
			' ',
			'flo-bit.dev',
			'*',
			host + ',',
			host + ',did:plc:invalid',
			host + ', *'
		]) {
			vi.stubEnv('VITE_EVENT_TILE_CREATORS', list);
			expect(pagesEnabled()).toBe(false);
			expect(creatorAllowed(host)).toBe(false);
		}
		vi.stubEnv('VITE_EVENT_TILE_CREATORS', `${other}, ${host}`);
		expect(creatorAllowed(host)).toBe(true);
		expect(creatorAllowed(other)).toBe(true);
		vi.stubEnv('VITE_EVENT_TILES', '0');
		expect(creatorAllowed(host)).toBe(false);
	});
	it('checks the signed-in creator before listing or publishing, even for spoofed input', async () => {
		for (const did of [host, other]) {
			await expect(ownPages({ did })).rejects.toMatchObject({ status: 403 });
			await expect(uploadPage({ did, name: 'Page', scopes: [], files: [] })).rejects.toMatchObject({
				status: 403
			});
		}
		await expect(
			uploadBlob({ bytes: [1], mimeType: 'application/octet-stream' })
		).rejects.toMatchObject({ status: 400 });
		expect(mocks.get).not.toHaveBeenCalled();
		expect(mocks.post).not.toHaveBeenCalled();
		session(host);
		mocks.get.mockResolvedValue({ ok: true, data: { records: [] } });
		expect(await ownPages({ did: host })).toMatchObject({ allowed: true });
	});
	it('refuses additions with either pin and spoofed DID fields on puts and creates', async () => {
		for (const did of [host, other]) {
			const input = {
				collection,
				rkey,
				record: { did: host, repo: host, atmoPage: page(did) }
			} as const;
			await expect(createRecord(input)).rejects.toMatchObject({ status: 403 });
			await expect(putRecord(input)).rejects.toMatchObject({ status: 403 });
		}
		expect(mocks.post).not.toHaveBeenCalled();
	});
	it('uses the stored value on unrelated edits and refuses replacements after rollback', async () => {
		session(host);
		vi.stubEnv('VITE_EVENT_TILES', '0');
		mocks.get.mockResolvedValue({ ok: true, data: envelope });
		const record = { name: 'Edited', atmoPage: stored };
		await putRecord({ collection, rkey, record });
		expect(mocks.post).toHaveBeenLastCalledWith('com.atproto.repo.putRecord', {
			input: { repo: host, collection, rkey, record, swapRecord: 'previous' }
		});
		await expect(
			putRecord({ collection, rkey, record: { atmoPage: { ...stored, uri: stored.uri + '2' } } })
		).rejects.toMatchObject({ status: 403 });
		mocks.get.mockResolvedValue({ ok: false, data: { error: 'Unavailable' } });
		await expect(putRecord({ collection, rkey, record })).rejects.toMatchObject({ status: 502 });
		expect(mocks.post).toHaveBeenCalledTimes(1);
	});
	it.each([
		[other, '1'],
		[host, '0'],
		[other, '0'],
		[host, '1']
	])('saves ordinary events without reads or CAS for %s with rollout %s', async (did, flag) => {
		session(did);
		vi.stubEnv('VITE_EVENT_TILES', flag);
		mocks.get.mockRejectedValue(new Error('Unavailable'));
		const record = { name: 'Native', description: 'Other edit' };
		await putRecord({ collection, rkey, record });
		expect(mocks.get).not.toHaveBeenCalled();
		expect(mocks.post).toHaveBeenCalledExactlyOnceWith('com.atproto.repo.putRecord', {
			input: { repo: did, collection, rkey, record }
		});
	});
	it('allows only own pins when enabled', async () => {
		session(host);
		await createRecord({ collection, rkey, record: { atmoPage: page(host) } });
		await putRecord({ collection, rkey, record: { atmoPage: page(host) } });
		await expect(
			putRecord({ collection, rkey, record: { atmoPage: page(other) } })
		).rejects.toMatchObject({ status: 400 });
		expect(mocks.post).toHaveBeenCalledTimes(2);
	});
	it('lets a non-creator RSVP only to an allowed public event', async () => {
		const answer = {
			account: other,
			uri: envelope.uri,
			cid: envelope.cid,
			rkey: 'reply',
			status: 'going' as const,
			existing: false,
			page: stored
		};
		mocks.current
			.mockResolvedValueOnce(envelope)
			.mockResolvedValueOnce({ ...envelope, did: other });
		await answerEvent(answer);
		expect(mocks.post.mock.calls[0][1].input.repo).toBe(other);
		await expect(answerEvent(answer)).rejects.toMatchObject({ status: 409 });
		await expect(
			answerEvent({ ...answer, uri: `at://${other}/${collection}/${rkey}` })
		).rejects.toMatchObject({ status: 403 });
		expect(mocks.post).toHaveBeenCalledTimes(1);
	});
});
