import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { encode } from '@atcute/cbor';
import { CODEC_DCBOR, create, toString } from '@atcute/cid';
import { EVENT_COLLECTION, eventUri, privateEventSpace, singleEvent } from '../ids';
import {
	GUEST_RESPONSE_COLLECTION as collection,
	GUEST_RESPONSE_SCOPE,
	GUEST_SCOPE,
	HOST_SCOPE,
	holdsResponseGrant
} from '../scopes';
import { createInvite, revokeInvites } from './invite-store';
import { inviteTestDb } from './invite-test-db';
import { GUEST_SCHEMA, MAX_RESPONSES, reserve, setEnabled, withSlot } from './guest-store';
import { RECEIPT_COOKIE, PENDING_COOKIE } from './pending-cookie';
import { manageReplies } from './guest-management';
import { cancelPrivateEvent, savePrivateDesign, savePrivateEvent } from './events';
import { presetPublisher } from '#lib/event-pages/page.js';
import { memberReplies } from './guest-records';
import {
	guestResponse,
	openInvite,
	createInviteLink,
	copyInviteLink,
	inviteLinksOf,
	revokeInviteLinks
} from './invites';
import { COPY_SCHEMA } from './invite-copies';

const mocks = vi.hoisted(() => ({
	getGrantInfo: vi.fn(),
	restoreSession: vi.fn(),
	readPrivateEventForEdit: vi.fn(),
	reader: vi.fn()
}));
vi.mock('#lib/spaces/server/space-read.js', async (original) => ({
	...(await original<typeof import('#lib/spaces/server/space-read.js')>()),
	credentialSpaceReader: mocks.reader
}));
vi.mock('$app/env', () => ({ dev: false }));
vi.mock('#lib/atproto/server/oauth.js', () => ({ getAuth: () => ({ api: mocks }) }));
vi.mock('./events', async (original) => ({
	...(await original<typeof import('./events')>()),
	readPrivateEventForEdit: mocks.readPrivateEventForEdit,
	namePeople: async () => new Map()
}));
const hostDid = 'did:plc:hosthosthosthosthosthost';
const eventKey = '3lzzzzzzzzzzz';
const event = { hostDid, eventKey };
const cid = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const uri = eventUri(singleEvent(hostDid, eventKey));
const space = privateEventSpace(hostDid, eventKey);
const scope = `atproto ${HOST_SCOPE} ${GUEST_RESPONSE_SCOPE}`;
const reply = { action: 'save', name: 'Alex', status: 'notgoing' } as const;
const value = {
	atmoPage: { uri: `at://${hostDid}/ing.dasl.masl/page`, cid: cid.replace('bafkre', 'bafyre') },
	$type: EVENT_COLLECTION,
	name: 'Dinner',
	createdAt: '2026-01-01T00:00:00Z',
	startsAt: '2100-01-01T00:00:00Z'
};
let data: ReturnType<typeof inviteTestDb>;
let link: { id: string; secret: string };
let records: Map<string, unknown>;
let granted: string;
let policy: Record<string, unknown>;
let eventCid: string;
let eventValue: typeof value & { additionalData?: unknown };
let beforeWrite: () => Promise<void>;
let loseReply: boolean;
let putEvent: (record: typeof value) => Promise<Response>;
const limit = vi.fn();
const handle = vi.fn(async (path: string, init: RequestInit) => {
	const url = new URL(path, 'https://pds.example');
	const params = init.body ? JSON.parse(String(init.body)) : Object.fromEntries(url.searchParams);
	if (url.pathname.endsWith('.createSpace')) return Response.json({});
	expect(params.space).toBe(space);
	if (url.pathname.endsWith('.deleteSpace')) return Response.json({});
	if (url.pathname.endsWith('.listMembers')) return Response.json({ members: [] });
	if (url.pathname.endsWith('.getSpace')) return Response.json({ space, policy });
	expect(params.repo).toBe(hostDid);
	if (params.collection === EVENT_COLLECTION) {
		expect(params.rkey).toBe(eventKey);
		if (url.pathname.endsWith('.putRecord')) return putEvent(params.record);
		return Response.json({ uri, cid: eventCid, value: eventValue });
	}
	expect(params.collection).toBe(collection);
	const key = params.rkey;
	if (url.pathname.endsWith('.listRecords'))
		return Response.json({
			records: Array.from(records, ([rkey, value]) => ({ rkey, value, collection }))
		});
	if (url.pathname.endsWith('.getRecord')) {
		await beforeWrite();
		if (!holdsResponseGrant(granted, hostDid))
			return Response.json({ error: 'InsufficientScope' }, { status: 403 });
		return records.has(key)
			? Response.json({
					uri: `${space}/${hostDid}/${collection}/${key}`,
					cid,
					value: records.get(key)
				})
			: Response.json({ error: 'RecordNotFound' }, { status: 400 });
	}
	if (url.pathname.endsWith('.putRecord')) {
		records.set(key, params.record);
		if (loseReply) throw new Error('lost');
	} else if (url.pathname.endsWith('.deleteRecord')) records.delete(key);
	else throw new Error('Unexpected request');
	return Response.json({});
});
const host = { did: hostDid, scope, handle };
function browser() {
	const jar = new Map<string, string>();
	return {
		jar,
		locals: { session: null },
		cookies: {
			get: (key: string) => jar.get(key),
			set: vi.fn((key: string, v: string) => {
				jar.set(key, v);
			}),
			delete: (key: string) => {
				jar.delete(key);
			}
		},
		getClientAddress: () => '192.0.2.1'
	};
}
const save = (request: ReturnType<typeof browser>) =>
	guestResponse(request, { ...link, cid, reply });
beforeEach(async () => {
	vi.stubEnv('VITE_GUEST_RESPONSES', '1');
	vi.spyOn(console, 'error').mockImplementation(() => {});
	data = inviteTestDb();
	for (const stmt of GUEST_SCHEMA) data.sqlite.exec(stmt);
	link = await createInvite(data.db, event);
	limit.mockResolvedValue({ success: true });
	Object.assign(env, {
		INVITES_DB: data.db,
		INVITE_COPY_KEYS: undefined,
		COOKIE_SECRET: 'k'.repeat(64),
		INVITE_PERSON_RATE_LIMITER: { limit },
		INVITE_LINK_RATE_LIMITER: { limit }
	});
	records = new Map();
	granted = scope;
	eventCid = cid;
	eventValue = value;
	mocks.reader.mockReturnValue({
		get: async () => ({ uri, rkey: eventKey, cid: eventCid, value: eventValue })
	});
	putEvent = async (record) => {
		eventValue = record;
		eventCid = toString(await create(CODEC_DCBOR, encode(record)));
		return Response.json({ uri, cid: eventCid });
	};
	loseReply = false;
	policy = { $type: 'com.atproto.memberspace.policy' };
	beforeWrite = async () => {};
	mocks.restoreSession.mockResolvedValue({
		session: { did: hostDid, handle, getTokenInfo: async () => ({ scope: granted }) }
	});
	mocks.readPrivateEventForEdit.mockImplementation(async () => ({ ...eventValue, cid: eventCid }));
	await manageReplies(host, { action: 'enable', rkey: eventKey });
});
afterEach(() => {
	data.sqlite.close();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

const edit = () => savePrivateEvent(host, { rkey: eventKey, record: { ...value, name: 'Lunch' } });

it('keeps one receipt through edits, removal, attachment and a trusted preset change', async () => {
	vi.stubEnv('VITE_EVENT_TILES', '1');
	vi.stubEnv('VITE_EVENT_TILE_CREATORS', hostDid);
	vi.stubEnv('VITE_PRIVATE_EVENT_TILES', '1');
	const a = browser();
	await openInvite(a, link);
	expect(await save(a)).toMatchObject({ state: 'ok' });
	const [key] = records.keys();
	await edit();
	expect(await save(a)).toEqual({ state: 'gone' });
	expect(await openInvite(a, link)).toMatchObject({
		guestOffer: { cid: eventCid, hasReceipt: true }
	});
	expect(
		await guestResponse(a, { ...link, cid: eventCid, reply: { action: 'read' } })
	).toMatchObject({ state: 'ok', reply: { name: 'Alex' } });
	const preset = { ...value.atmoPage, uri: value.atmoPage.uri.replace(hostDid, presetPublisher) };
	for (const pin of [null, value.atmoPage, preset]) {
		const stale = eventCid;
		await savePrivateDesign(host, eventKey, stale, pin);
		expect(eventCid).not.toBe(stale);
		expect(await guestResponse(a, { ...link, cid: stale, reply })).toEqual({ state: 'gone' });
		expect(await manageReplies(host, { action: 'list', rkey: eventKey })).toMatchObject({
			enabled: true
		});
		expect(await openInvite(a, link)).toMatchObject({
			guestOffer: { cid: eventCid, hasReceipt: true }
		});
	}
	expect(
		await guestResponse(a, { ...link, cid: eventCid, reply: { ...reply, status: 'going' } })
	).toMatchObject({ state: 'ok' });
	expect([...records.keys()]).toEqual([key]);
	expect(records.get(key)).toMatchObject({ subject: { uri, cid: eventCid }, status: 'going' });
	await savePrivateDesign(host, eventKey, eventCid, null);
	expect(await guestResponse(a, { ...link, cid: eventCid, reply: { action: 'cancel' } })).toEqual({
		state: 'ok',
		reply: null
	});
	expect(records.size).toBe(0);
});

it('does not restore a disabled setting, including a disable while the PDS saves', async () => {
	const put = putEvent;
	putEvent = async (record) => {
		await manageReplies(host, { action: 'disable', rkey: eventKey });
		return put(record);
	};
	await edit();
	putEvent = put;
	await edit();
	expect(await openInvite(browser(), link)).not.toHaveProperty('guestOffer');
});

it('does not restore a stale opt-in even if the edit reproduces its exact CID', async () => {
	eventCid = value.atmoPage.cid;
	putEvent = async () => {
		eventCid = cid;
		return Response.json({ uri, cid });
	};
	await edit();
	expect(await openInvite(browser(), link)).not.toHaveProperty('guestOffer');
});

it('clears settings and slots on deletion and before reusing an empty address', async () => {
	const a = browser();
	await openInvite(a, link);
	await save(a);
	await cancelPrivateEvent(host, eventKey);
	expect(await openInvite(a, link)).not.toHaveProperty('guestOffer');
	expect(data.sqlite.prepare('SELECT * FROM guest_slots').all()).toEqual([]);
	// Simulate missed deletion cleanup and an identical recreation.
	await setEnabled(data.db, event, cid);
	mocks.reader.mockReturnValue({ get: async () => null });
	putEvent = async () => Response.json({ uri, cid });
	const record = { ...value, atmoPage: undefined };
	await savePrivateEvent(host, { rkey: eventKey, record });
	expect(await openInvite(a, link)).not.toHaveProperty('guestOffer');
});

it('does not advance on failure or manufacture an enabled CID from a missing write result', async () => {
	putEvent = async () => Response.json({ error: 'BadRequest' }, { status: 400 });
	await expect(edit()).rejects.toThrow();
	expect(await openInvite(browser(), link)).toHaveProperty('guestOffer.cid', cid);
	putEvent = async () => {
		eventCid = value.atmoPage.cid;
		return Response.json({ uri });
	};
	await edit();
	expect(await openInvite(browser(), link)).not.toHaveProperty('guestOffer');
	expect(data.sqlite.prepare('SELECT event_cid FROM guest_settings').get()).toEqual({
		event_cid: cid
	});
});

it('allows edits without D1 but refuses to reuse an empty address without cleanup', async () => {
	Object.assign(env, { INVITES_DB: undefined });
	try {
		const result = await edit();
		expect(result.cid).toBe(eventCid);
		mocks.reader.mockReturnValue({ get: async () => null });
		await expect(
			savePrivateEvent(host, { rkey: eventKey, record: { ...value, atmoPage: undefined } })
		).rejects.toThrow();
	} finally {
		Object.assign(env, { INVITES_DB: data.db });
	}
	expect(await openInvite(browser(), link)).not.toHaveProperty('guestOffer');
});

it('does not fail a committed edit when the setting update fails', async () => {
	const put = putEvent;
	putEvent = async (record) => {
		data.sqlite.exec('DROP TABLE guest_settings');
		return put(record);
	};
	const result = await edit();
	expect(result.cid).toBe(eventCid);
	expect(eventCid).not.toBe(cid);
});

it('rejects a version change during the guest record lookup', async () => {
	const a = browser();
	await openInvite(a, link);
	beforeWrite = async () => {
		eventCid = value.atmoPage.cid;
	};
	expect(await save(a)).toEqual({ state: 'gone' });
	expect(records.size).toBe(0);
});

it('opens a recovered link for a name-only RSVP and keeps the response after revocation', async () => {
	for (const stmt of COPY_SCHEMA) data.sqlite.exec(stmt);
	Object.assign(env, { INVITE_COPY_KEYS: JSON.stringify([btoa('x'.repeat(32))]) });
	mocks.getGrantInfo.mockResolvedValue({
		estimate: { usableUntilIfRefreshed: new Date('2101-01-01') }
	});
	mocks.readPrivateEventForEdit.mockResolvedValue({ ...value, cid, did: hostDid, rkey: eventKey });
	const origin = 'https://atmo.example';
	const made = await createInviteLink(host, eventKey, origin);
	if (made.state !== 'made') throw new Error(made.state);
	const id = made.link.id;
	const links = await inviteLinksOf(host, eventKey);
	expect(links).toContainEqual(expect.objectContaining({ id, recovery: 'saved' }));
	expect(links).toContainEqual(expect.objectContaining({ id: link.id, recovery: 'legacy' }));
	const { url } = await copyInviteLink(host, { rkey: eventKey, id }, origin);
	expect(url).toBe(made.url);
	const proof = { id, secret: new URL(url).hash.slice(1) };
	const request = browser();
	await openInvite(request, proof);
	expect(await guestResponse(request, { ...proof, cid, reply })).toMatchObject({ state: 'ok' });
	await revokeInviteLinks(host, { rkey: eventKey, id });
	expect(await openInvite(browser(), proof)).toEqual({ state: 'invalid' });
	expect(await openInvite(browser(), link)).toMatchObject({ state: 'event' });
	expect((await manageReplies(host, { rkey: eventKey, action: 'list' })).replies).toMatchObject([
		{ name: 'Alex', status: 'notgoing' }
	]);
});

it('reads distinct managed replies as the member, excluding declines, duplicate keys and unowned rows', async () => {
	for (const status of ['going', 'going', 'interested', 'notgoing'] as const) {
		const request = browser();
		await openInvite(request, link);
		expect(
			await guestResponse(request, { ...link, cid, reply: { ...reply, status } })
		).toMatchObject({ state: 'ok' });
	}
	const member = { did: 'did:plc:guestguestguestguestgues', scope: GUEST_SCOPE, handle: vi.fn() };
	const rows = Array.from(records, ([rkey, value]) => ({
		rkey,
		value,
		collection,
		uri: `${space}/${hostDid}/${collection}/${rkey}`
	}));
	const list = vi.fn().mockResolvedValue({
		records: [
			...rows,
			rows[0],
			{ ...rows[0], rkey: 'other', uri: `${space}/${hostDid}/${collection}/other` }
		],
		cutOff: false
	});
	mocks.reader.mockReturnValue({ list });
	expect(await memberReplies(member, hostDid, eventKey)).toEqual([
		{ name: 'Alex', status: 'going' },
		{ name: 'Alex', status: 'going' },
		{ name: 'Alex', status: 'interested' }
	]);
	expect(mocks.reader).toHaveBeenLastCalledWith(member);
	expect(list).toHaveBeenCalledWith({ space, repo: hostDid, collection, max: MAX_RESPONSES });
	expect(JSON.stringify(await openInvite(browser(), link))).not.toContain('Alex');
	const managed = await manageReplies(host, { action: 'list', rkey: eventKey });
	expect(managed.replies).toHaveLength(4);
	await manageReplies(host, { action: 'remove', rkey: eventKey, key: rows[0].rkey });
	expect(await memberReplies(member, hostDid, eventKey)).toHaveLength(2);
});

it('defers guest offers and receipts to the verified native handoff and fails closed on rollback', async () => {
	vi.stubEnv('VITE_EVENT_TILES', '1');
	vi.stubEnv('VITE_EVENT_TILE_CREATORS', hostDid);
	vi.stubEnv('VITE_PRIVATE_EVENT_TILES', '1');
	eventCid = value.atmoPage.cid;
	mocks.readPrivateEventForEdit.mockResolvedValue({ ...value, cid: eventCid });
	const a = browser();
	const pending = { id: link.id, secret: null };
	const custom = { ...link, presentation: true };
	const view = await openInvite(a, custom);
	expect(view.state).toBe('event');
	expect(view).not.toHaveProperty('guestOffer');
	expect(a.jar.has(PENDING_COOKIE)).toBe(true);
	expect(a.jar.has(RECEIPT_COOKIE)).toBe(false);
	expect(await openInvite(a, pending)).not.toHaveProperty('guestOffer');
	await manageReplies(host, { action: 'enable', rkey: eventKey });
	expect(await openInvite(a, custom)).not.toHaveProperty('guestOffer');
	expect(a.jar.has(RECEIPT_COOKIE)).toBe(false);
	expect(await openInvite(browser(), pending)).toEqual({ state: 'invalid' });
	expect(await openInvite(a, pending)).toMatchObject({
		guestOffer: { cid: eventCid, hasReceipt: false }
	});
	expect(records.size).toBe(0);
	const request = { ...pending, cid: eventCid, reply };
	expect(await guestResponse(a, request)).toMatchObject({ state: 'ok' });
	expect(records.size).toBe(1);
	const again = await openInvite(a, custom);
	expect(again).not.toHaveProperty('guestOffer');
	expect(JSON.stringify(again)).not.toContain(reply.name);
	vi.stubEnv('VITE_PRIVATE_EVENT_TILES', '0');
	expect(await openInvite(a, custom)).toMatchObject({ guestOffer: { hasReceipt: true } });
	vi.stubEnv('VITE_GUEST_RESPONSES', '0');
	expect(await openInvite(a, pending)).not.toHaveProperty('guestOffer');
	expect(await guestResponse(a, request)).toEqual({ state: 'invalid' });
	expect(records.size).toBe(1);
	expect(handle.mock.calls.some(([path]) => path.endsWith('.putMembers'))).toBe(false);
});

it('denies an unlisted host even with the grant, an existing opt-in and a receipt', async () => {
	const a = browser();
	await openInvite(a, link);
	expect(await save(a)).toMatchObject({ state: 'ok' });
	vi.stubEnv('VITE_PRIVATE_INVITATION_HOST', 'did:plc:other');
	const b = browser();
	const view = await openInvite(b, link);
	expect(view.state).toBe('event');
	expect(view).not.toHaveProperty('guestOffer');
	expect(b.jar.has(RECEIPT_COOKIE)).toBe(false);
	handle.mockClear();
	for (const action of ['list', 'enable', 'disable'] as const) {
		await expect(manageReplies(host, { action, rkey: eventKey })).rejects.toThrow();
	}
	for (const action of ['read', 'cancel'] as const) {
		expect(await guestResponse(a, { ...link, cid, reply: { action } })).toEqual({
			state: 'invalid'
		});
	}
	expect(await save(a)).toEqual({ state: 'invalid' });
	expect(handle).not.toHaveBeenCalled();
	expect(records.size).toBe(1);
});

it('keeps old host invitations usable and resumes existing opt-ins after a host update', async () => {
	const a = browser();
	granted = HOST_SCOPE;
	expect(await openInvite(a, link)).toMatchObject({ state: 'event' });
	const old = { ...host, scope: granted };
	expect(await manageReplies(old, { action: 'list', rkey: eventKey })).toEqual({
		enabled: true,
		granted: false,
		replies: []
	});
	await expect(manageReplies(old, { action: 'enable', rkey: eventKey })).rejects.toThrow();
	expect(await save(a)).toEqual({ state: 'reply-permission' });
	expect(records.size).toBe(0);
	granted = scope;
	expect(await save(a)).toMatchObject({ state: 'ok' });
	vi.stubEnv('VITE_GUEST_RESPONSES', 'metadata');
	const b = browser();
	const view = await openInvite(b, link);
	expect(view.state).toBe('event');
	expect(view).not.toHaveProperty('guestOffer');
	expect(b.jar.has(RECEIPT_COOKIE)).toBe(false);
	expect(await save(a)).toEqual({ state: 'invalid' });
	await expect(manageReplies(host, { action: 'list', rkey: eventKey })).rejects.toThrow();
	expect(records.size).toBe(1);
});

it('distinguishes a reply collection scope refusal after token refresh from a lost session', async () => {
	const a = browser();
	await openInvite(a, link);
	beforeWrite = async () => {
		granted = HOST_SCOPE;
	};
	expect(await save(a)).toEqual({ state: 'reply-permission' });
	expect(records.size).toBe(0);
});

it('checks the reply permission independently and accepts the normalized issued scope', () => {
	expect(holdsResponseGrant(HOST_SCOPE, hostDid)).toBe(false);
	expect(holdsResponseGrant(GUEST_RESPONSE_SCOPE.replace('self', '*'), hostDid)).toBe(false);
	expect(holdsResponseGrant(GUEST_RESPONSE_SCOPE.replace('&action=delete', ''), hostDid)).toBe(
		false
	);
	expect(
		holdsResponseGrant(GUEST_RESPONSE_SCOPE.split('&action')[0].replace('self', hostDid), hostDid)
	).toBe(true);
});

it('offers no internal RSVP for external-only events but permits cancelling a legacy reply', async () => {
	const holder = browser();
	await openInvite(holder, link);
	await save(holder);
	// Simulate a reply accepted before the external-only check, on this same CID.
	eventValue = {
		...value,
		additionalData: {
			externalSource: { rsvpMode: 'external_only', url: 'https://tickets.example' }
		}
	};
	mocks.readPrivateEventForEdit.mockResolvedValueOnce({ ...eventValue, cid });
	await expect(manageReplies(host, { action: 'enable', rkey: eventKey })).rejects.toThrow();
	const fresh = browser();
	expect(await openInvite(fresh, link)).not.toHaveProperty('guestOffer');
	expect(fresh.jar.has(RECEIPT_COOKIE)).toBe(false);
	expect(await openInvite(holder, link)).toMatchObject({ guestOffer: { cid, hasReceipt: true } });
	expect(await save(holder)).toEqual({ state: 'gone' });
	expect(await guestResponse(holder, { ...link, cid, reply: { action: 'read' } })).toMatchObject({
		state: 'ok',
		reply: { name: 'Alex' }
	});
	expect(await guestResponse(holder, { ...link, cid, reply: { action: 'cancel' } })).toMatchObject({
		state: 'ok'
	});
	expect(records.size).toBe(0);
});

it('keeps duplicate names separate, retries lost writes, and never returns another guest or a secret', async () => {
	const a = browser(),
		b = browser();
	expect(await openInvite(a, link)).toMatchObject({ guestOffer: { cid, hasReceipt: false } });
	expect(a.cookies.set).toHaveBeenCalledWith(
		RECEIPT_COOKIE,
		expect.any(String),
		expect.objectContaining({ httpOnly: true, secure: true })
	);
	loseReply = true;
	expect(await save(a)).toEqual({ state: 'unavailable' });
	loseReply = false;
	expect(await save(a)).toEqual({ state: 'ok', reply: { name: 'Alex', status: 'notgoing' } });
	const [key] = records.keys();
	expect(records.get(key)).toEqual({
		$type: collection,
		subject: { uri, cid },
		name: 'Alex',
		status: 'notgoing',
		createdAt: expect.any(String)
	});
	const preview = await openInvite(b, link);
	expect(JSON.stringify(preview)).not.toContain('Alex');
	expect(await guestResponse(b, { ...link, cid, reply: { action: 'read' } })).toEqual({
		state: 'ok',
		reply: null
	});
	await guestResponse(b, { ...link, cid, reply: { action: 'cancel' } });
	expect(records.size).toBe(1);
	await save(b);
	expect(records.size).toBe(2);
	expect(
		await guestResponse(a, {
			...link,
			secret: null,
			cid,
			reply: { ...reply, status: 'interested' }
		})
	).toMatchObject({ state: 'ok' });
	expect(records.get(key)).toMatchObject({ status: 'interested' });
	expect((await manageReplies(host, { action: 'list', rkey: eventKey })).replies).toHaveLength(2);
	await guestResponse(b, { ...link, cid, reply: { action: 'cancel' } });
	expect([...records.keys()]).toEqual([key]);
	await manageReplies(host, { action: 'disable', rkey: eventKey });
	expect(await save(a)).toEqual({ state: 'gone' });
	await manageReplies(host, { action: 'remove', rkey: eventKey, key });
	expect(records.size).toBe(0);
	for (const secret of [link.secret, a.jar.get(RECEIPT_COOKIE)!, b.jar.get(RECEIPT_COOKIE)!]) {
		expect(JSON.stringify(handle.mock.calls)).not.toContain(secret);
		expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(secret);
	}
	expect(
		handle.mock.calls.every(
			([path]) =>
				path.startsWith('/xrpc/com.atproto.space.') ||
				path.startsWith('/xrpc/com.atproto.memberspace.listMembers?')
		)
	).toBe(true);
});

it('fails closed on flag, rate limits, absent receipt, wrong link, stale proof, policy, event or grant', async () => {
	const a = browser();
	expect(await save(a)).toEqual({ state: 'invalid' });
	await openInvite(a, link);
	vi.stubEnv('VITE_GUEST_RESPONSES', '0');
	expect(await save(a)).toEqual({ state: 'invalid' });
	vi.stubEnv('VITE_GUEST_RESPONSES', '1');
	limit.mockResolvedValueOnce({ success: false });
	expect(await save(a)).toEqual({ state: 'busy' });
	expect(await guestResponse(a, { ...link, cid, secret: 'x'.repeat(43), reply })).toEqual({
		state: 'invalid'
	});
	a.jar.delete(PENDING_COOKIE);
	expect(await guestResponse(a, { ...link, cid, secret: null, reply })).toEqual({
		state: 'invalid'
	});
	granted = 'atproto';
	expect(await save(a)).toEqual({ state: 'host-away' });
	mocks.restoreSession.mockResolvedValueOnce(null);
	expect(await save(a)).toEqual({ state: 'host-away' });
	granted = scope;
	policy.publicRead = true;
	expect(await save(a)).toEqual({ state: 'gone' });
	policy.publicRead = false;
	eventCid = 'changed';
	expect(await save(a)).toEqual({ state: 'gone' });
	eventCid = cid;
	beforeWrite = () => setEnabled(data.db, event, null);
	expect(await save(a)).toEqual({ state: 'gone' });
	await setEnabled(data.db, event, cid);
	beforeWrite = async () => {
		await revokeInvites(data.db, event);
	};
	expect(await save(a)).toEqual({ state: 'gone' });
	expect(await save(a)).toEqual({ state: 'invalid' });
	expect(records.size).toBe(0);
});

it('reserves atomically per event, excludes overlapping removals, and frees cancelled slots', async () => {
	const db = data.db;
	const first = await reserve(db, event, '0', cid);
	for (let i = 1; i < MAX_RESPONSES; i++) await reserve(db, event, String(i), cid);
	expect(await reserve(db, event, 'extra', cid)).toBeUndefined();
	expect(await reserve(db, event, '0', cid)).toBe(first);
	await withSlot(db, event, first!, true, async () => {
		await expect(withSlot(db, event, first!, true, vi.fn())).rejects.toThrow();
	});
	expect(await reserve(db, event, 'extra', cid)).toBeTruthy();
});
