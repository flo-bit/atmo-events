import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@atcute/client';
import type { EditorAdapter } from '@atmo-dev/kit/events-data';
import {
	EVENT_COLLECTION,
	RSVP_COLLECTION,
	eventSpace,
	eventUri,
	singleEvent
} from '../private-events/ids';
import { answerFor, eventPage, pinned, withPage, type TileWrite } from './page';
import { authorizePage, writeAnswer, type Change } from './answer.server';
import { bridge, publicHost } from './player';
import { tileFetch } from './tile-fetch';

vi.mock('@atmo-dev/kit/tiles', () => ({
	TILE_ATPROTO_VERSION: 1,
	TILE_VIEWPORT_READY_VERSION: undefined,
	TILE_TRUSTED_EVENT_VERSION: 1,
	TILE_DATA_REQUEST_VERSION: undefined,
	TILE_WRITE_CONFIRMATION_VERSION: undefined,
	TILE_TRUSTED_PUBLISHER_VERSION: undefined,
	TilePlayer: {},
	createTileHost: (options: unknown) => options
}));

const did = 'did:plc:hosthosthosthosthosthost';
const account = 'did:plc:guestguestguestguestgues';
const cid = 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const page = { uri: `at://${did}/ing.dasl.masl/page`, cid };
const event = { uri: `at://${did}/${EVENT_COLLECTION}/dinner`, cid: 'event-cid' };
const target = { ...event, rkey: 'viewer-key' };
const value = { $type: EVENT_COLLECTION, atmoPage: page, name: 'Dinner' };
const record = {
	$type: RSVP_COLLECTION,
	status: `${RSVP_COLLECTION}#going`,
	subject: event,
	createdAt: '2026-12-01T10:00:00.000Z'
};
const put: TileWrite = { op: 'putRecord', collection: RSVP_COLLECTION, rkey: target.rkey, record };
const del: TileWrite = { op: 'deleteRecord', collection: RSVP_COLLECTION, rkey: target.rkey };
const change: Change = { ...target, page, account, existing: true, status: 'going' };

describe('public runtime', () => {
	afterEach(() => vi.unstubAllEnvs());
	it('pins the trusted standard service in production, not a configured dev loader', async () => {
		vi.stubEnv('VITE_EVENT_TILES', '1');
		vi.stubEnv('VITE_EVENT_TILE_CREATORS', did);
		vi.stubEnv('VITE_EVENT_TILE_DOMAIN', 'load.plus.localhost:12345');
		vi.stubEnv('MODE', 'production');
		vi.stubEnv('DEV', false);
		expect((await publicHost(did))?.host).toEqual({
			loadDomain: 'load.atmotiles.party',
			network: 'standard',
			atFetch: tileFetch
		});
		expect((await publicHost(did))?.readySignal).toBe(false);
		expect((await publicHost(did, false, true))?.host).toMatchObject({ maxRunning: 2 });
		vi.stubEnv('VITE_PRIVATE_EVENT_TILES', '1');
		vi.stubEnv('VITE_PRIVATE_INVITATION_HOST', did);
		expect((await publicHost(did, true, true))?.host).toEqual({
			...(await publicHost(did))?.host,
			maxRunning: 1
		});
		expect((await publicHost(did))?.structuredConfirmation).toBe(false);
		expect((await publicHost(did))?.dataRequest).toBe(false);
		expect(await publicHost(account)).toBeNull();
		vi.stubEnv('DEV', true);
		expect((await publicHost(did))?.host).toEqual({
			loadDomain: 'load.plus.localhost:12345',
			network: 'standard'
		});
		vi.stubEnv('VITE_EVENT_TILE_DOMAIN', '');
		expect(await publicHost(did)).toBeNull();
		vi.stubEnv('VITE_EVENT_TILE_DOMAIN', 'load.atmotiles.party');
		expect((await publicHost(did))?.loadDomain).toBe('load.atmotiles.party');
		vi.stubEnv('MODE', 'event-page-fixture');
		expect(await publicHost(did)).toBeNull();
		vi.stubEnv('MODE', 'development');
		vi.stubEnv('VITE_EVENT_TILE_DOMAIN', 'load.untrusted.example');
		expect(await publicHost(did)).toBeNull();
	});
});

describe('calendar event extension', () => {
	it('refuses invalid pins, other accounts and non-tile records', async () => {
		expect(eventPage(value, did)).toEqual(page);
		expect(eventPage(value, account)).toBeNull();
		for (const wrong of [
			page.uri,
			{ ...page, cid: 'bad' },
			{ ...page, cid: cid.replace('bafyre', 'bafkre') },
			{ ...page, uri: page.uri + '?foo' },
			event
		])
			expect(pinned(wrong, did)).toBeNull();
		expect(await publicHost(account)).toBeNull();
	});
	it('retains the strong reference through edits with controls off, replaces and removes it', async () => {
		const putRecord = vi.fn(async () => ({ uri: event.uri }));
		let selected = eventPage(value, did);
		const adapter = withPage({ putRecord } as unknown as EditorAdapter, did, () => selected);
		const input = { collection: EVENT_COLLECTION, rkey: 'dinner', record: { name: 'Edited' } };
		await adapter.putRecord(input);
		expect(putRecord.mock.calls[0]).toEqual([
			{ ...input, record: { name: 'Edited', atmoPage: page } }
		]);
		selected = { ...page, uri: page.uri + '2' };
		await adapter.putRecord(input);
		expect(putRecord.mock.calls[1]).toEqual([
			{ ...input, record: { name: 'Edited', atmoPage: selected } }
		]);
		selected = null;
		await adapter.putRecord({
			...input,
			record: { ...value, atmoLinkPreview: { mode: 'uploaded' } }
		});
		expect(putRecord.mock.calls[2]).toEqual([
			{ ...input, record: { $type: EVENT_COLLECTION, name: 'Dinner' } }
		]);
	});
});

describe('per-event write policy', () => {
	const signedIn = {
		event,
		value,
		account,
		profile: { did: account, handle: 'guest.test' },
		rsvp: null,
		rsvpRkey: target.rkey,
		structuredConfirmation: true
	};
	const interested = { ...put, record: { ...record, status: `${RSVP_COLLECTION}#interested` } };
	it.each([
		[put, 'Are you going?', 'I’m going', 'Not now'],
		[interested, 'Interested in this event?', 'Interested', 'Not now'],
		[del, 'Cancel your RSVP?', 'Cancel RSVP', 'Keep RSVP']
	] as const)(
		'describes the host-validated action: %s',
		(request, title, confirmLabel, cancelLabel) => {
			for (const status of [null, 'going', 'interested'] as const) {
				const rsvp = status && { status, rkey: target.rkey };
				const policy = bridge({ ...signedIn, rsvp }, vi.fn());
				expect(JSON.stringify(policy.params)).not.toContain('guest.test');
				expect(policy.write!.describe(request)).toEqual(
					request === del && !rsvp
						? null
						: {
								title,
								subject: 'Dinner',
								message: '',
								confirmLabel,
								cancelLabel,
								accountHandle: 'guest.test'
							}
				);
			}
		}
	);
	it('omits missing, unrelated and placeholder handles and rejects tile-supplied identity', () => {
		for (const profile of [
			null,
			{ did, handle: 'host.test' },
			...[account, 'handle.invalid', '@guest.test'].map((handle) => ({ did: account, handle }))
		]) {
			const { write } = bridge({ ...signedIn, profile }, vi.fn());
			expect(write!.describe(put)).not.toHaveProperty('accountHandle');
			expect(
				write!.describe({ ...put, record: { ...record, accountHandle: 'fake.test' } })
			).toBeNull();
		}
	});
	it('uses only plain text without Kit structured confirmation support', () => {
		const { write } = bridge({ ...signedIn, structuredConfirmation: false }, vi.fn());
		expect(write!.describe(put)).toBe('Are you going?\nDinner');
	});
	it('admits only a calendar answer to this exact record, cid, scope and key', () => {
		expect(answerFor(target, put, false)).toBe('going');
		expect(answerFor(target, del, true)).toBeNull();
		expect(answerFor(target, del, false)).toBeUndefined();
		for (const extra of [
			{ rkey: 'other' },
			{ collection: EVENT_COLLECTION },
			{ space: 'anything' },
			{ repo: did },
			{ op: 'createRecord' }
		])
			expect(answerFor(target, { ...put, ...extra } as TileWrite, true)).toBeUndefined();
		for (const bad of [
			{ subject: { ...event, cid: 'old' } },
			{ subject: { ...event, uri: 'different' } },
			{ subject: { ...event, extra: true } },
			{ other: true },
			{ createdAt: 'bad' },
			{ $type: 'other' },
			{ status: 'going' },
			{ status: `${RSVP_COLLECTION}#notgoing` }
		])
			expect(answerFor(target, { ...put, record: { ...record, ...bad } }, true)).toBeUndefined();
	});
	it('exposes no account or write grants in a preview, signed-out or external-only view', () => {
		const input = { event, value, rsvp: null, rsvpRkey: target.rkey };
		const guest = bridge(input, vi.fn());
		expect(guest).toEqual({
			network: 'standard',
			access: 'context',
			params: { record: event.uri, cid: event.cid, value, rsvp: null, rsvpRkey: target.rkey }
		});
		expect(
			bridge({ ...input, account, value: { ...value, rsvpExpected: false } }, vi.fn()).write
		).toBeUndefined();
		expect(
			bridge(
				{
					...input,
					account,
					value: { ...value, additionalData: { externalSource: { rsvpMode: 'external_only' } } }
				},
				vi.fn()
			).write
		).toBeUndefined();
	});
	it('offers only public RSVP sign-in, without credentials or a write grant', () => {
		const prompt = vi.fn();
		const save = vi.fn();
		const input = { event, value, rsvp: null, rsvpRkey: target.rkey, prompt };
		const guest = bridge(input, save);
		expect(guest).toEqual({
			...bridge({ ...input, prompt: undefined }, save),
			signIn: { scope: `repo:${RSVP_COLLECTION}?action=create&action=update&action=delete`, prompt }
		});
		expect(prompt).not.toHaveBeenCalled();
		expect(save).not.toHaveBeenCalled();
		const address = singleEvent(did, 'dinner');
		for (const override of [
			{ account },
			{ value: { ...value, status: `${EVENT_COLLECTION}#cancelled` } },
			{ value: { ...value, status: 'postponed' } },
			{ value: { ...value, rsvpExpected: false } },
			{ value: { ...value, additionalData: { externalSource: { rsvpMode: 'external_only' } } } },
			{ space: eventSpace(address), event: { uri: eventUri(address), cid } },
			{ event: { uri: eventUri(address), cid } }
		])
			expect(bridge({ ...input, ...override }, save)).not.toHaveProperty('signIn');
	});
	it('requires strict isolation and exact space; checks again after host confirmation', async () => {
		const address = singleEvent(did, 'dinner');
		const space = eventSpace(address);
		const subject = { uri: eventUri(address), cid };
		const save = vi.fn();
		const host = bridge(
			{ account, space, event: subject, value, rsvp: null, rsvpRkey: 'dinner' },
			save
		);
		expect(host.network).toBe('none');
		for (const incomplete of [
			{ event: subject },
			{ event, space: '' },
			{ event: subject, space: space + '2' }
		]) {
			expect(
				bridge({ ...incomplete, account, value, rsvp: null, rsvpRkey: 'dinner' }, save)
			).toEqual({ network: 'none', access: 'context', params: {} });
		}
		const request = { ...put, space, rkey: 'dinner', record: { ...record, subject } };
		expect(host.write!.describe(request)).toBe('Are you going?\nDinner');
		expect(host.write!.describe({ ...request, space: undefined })).toBeNull();
		const controller = new AbortController();
		await expect(
			host.write!.commit({ ...request, rkey: 'other' }, controller.signal)
		).rejects.toThrow();
		controller.abort();
		await expect(host.write!.commit(request, controller.signal)).rejects.toThrow();
		expect(save).not.toHaveBeenCalled();
	});
	it('rechecks the loaded event, accepted answers and original pin', () => {
		expect(() => authorizePage(change, did, { ...event, value })).not.toThrow();
		for (const current of [
			null,
			{ ...event, value, cid: 'new' },
			{ ...event, value: { ...value, rsvpExpected: false } },
			{ ...event, value: { ...value, atmoPage: null } }
		])
			expect(() => authorizePage(change, did, current)).toThrow();
	});
	it('checks the live subject before updates and deletes, protecting both with swapRecord', async () => {
		const uri = `at://${account}/${RSVP_COLLECTION}/${change.rkey}`;
		const found = { uri, cid: 'answer-cid', value: record };
		const get = vi.fn().mockResolvedValue({ ok: true, data: found });
		const post = vi.fn().mockResolvedValue({ ok: true, data: { uri, cid: 'new' } });
		const client = { get, post } as unknown as Client;
		for (const status of ['going', null] as const) {
			get.mockResolvedValueOnce({
				ok: true,
				data: { ...found, value: { ...record, subject: { uri: 'other' } } }
			});
			await expect(writeAnswer(client, account, { ...change, status })).rejects.toThrow();
		}
		expect(post).not.toHaveBeenCalled();
		await writeAnswer(client, account, change);
		await writeAnswer(client, account, { ...change, status: null });
		await writeAnswer(client, account, { ...change, existing: false });
		expect(post.mock.calls[0][1].input).toMatchObject({
			repo: account,
			swapRecord: found.cid,
			record: { subject: event, status: record.status }
		});
		expect(post.mock.calls[1][1].input).toMatchObject({ repo: account, swapRecord: found.cid });
		expect(post.mock.calls[2][1].input.swapRecord).toBeNull();
		await expect(writeAnswer(client, did, change)).rejects.toThrow();
		await expect(writeAnswer(client, account, { ...change, space: 'anything' })).rejects.toThrow();
	});
});
