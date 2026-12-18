import { crc32, deflateSync } from 'node:zlib';
import { CODEC_RAW, create, toString } from '@atcute/cid';
import { Client } from '@atcute/client';
import { Contrail, createIngestEvent, ingestRecords } from '@atmo-dev/contrail';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { config } from '../contrail.config';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as v from 'valibot';
import { EVENT_COLLECTION } from '../private-events/ids';
import { previewChange, linkPreview } from './link-preview.server';
import { validPreviewPng } from './preview-png.server';
import { presentationText } from './private';

const mocks = vi.hoisted(() => ({
	read: vi.fn(),
	get: vi.fn(),
	post: vi.fn(),
	request: vi.fn(),
	index: vi.fn(),
	send: vi.fn()
}));
vi.mock('$app/server', () => ({
	command: (_: unknown, handler: object) => Object.assign(handler, { __: { type: 'command' } }),
	getRequestEvent: mocks.request
}));
vi.mock('../atproto/server/oauth', () => ({ getAuth: vi.fn() }));
vi.mock('../private-events/server/events', () => ({ savePrivateDesign: vi.fn() }));
vi.mock('../private-events/server/command', () => ({ asCaller: vi.fn() }));
vi.mock('#lib/contrail/index.js', () => ({ getServerClient: () => ({}) }));
vi.mock('#lib/contrail.js', () => ({ getEventRecordFromContrail: mocks.index }));
vi.mock('@svelte-atproto/oauth/helper', () => ({
	getPDS: () => 'https://host.test',
	getRecord: mocks.read
}));
vi.mock('#lib/spaces/server/other-servers.js', () => ({
	fetchOtherServer: mocks.send,
	timeLimitedNetwork: vi.fn()
}));
import { setupConference } from '../conference-import/setup';
import { saveDesign } from './pages.remote';
import { createRecord, putRecord } from '../atproto/repo.remote';
import { GET } from '../../routes/(app)/p/[actor]/page/[rkey]/og.png/+server';

function chunk(name: string, data = Buffer.alloc(0)) {
	const buffer = Buffer.alloc(data.length + 12);
	buffer.writeUInt32BE(data.length);
	buffer.write(name, 4);
	buffer.set(data, 8);
	buffer.writeUInt32BE(crc32(buffer.subarray(4, -4)), buffer.length - 4);
	return buffer;
}
const pixels = Buffer.alloc(4801 * 630);
function png(width = 1200, compressed = deflateSync(pixels), extra = Buffer.alloc(0)) {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width);
	header.writeUInt32BE(630, 4);
	header.set([8, 6], 8);
	return Buffer.concat([
		Buffer.from('89504e470d0a1a0a', 'hex'),
		chunk('IHDR', header),
		extra,
		chunk('IDAT', compressed),
		chunk('IEND')
	]);
}
const bytes = png();
const image = new File([bytes], 'preview.png', { type: 'image/png' });
const cid = toString(await create(CODEC_RAW, bytes));
const blob = { $type: 'blob', mimeType: image.type, size: image.size, ref: { $link: cid } };
const item = { role: 'opengraph', content: blob, aspect_ratio: { width: 1200, height: 630 } };
const did = 'did:plc:hosthosthosthosthosthost';
const rkey = 'garden';
const uri = `at://${did}/${EVENT_COLLECTION}/${rkey}`;
const pin = {
	uri: `at://${did}/ing.dasl.masl/page`,
	cid: 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
};
const value = {
	$type: EVENT_COLLECTION,
	name: 'Garden',
	startsAt: '2027-01-01T10:00:00Z',
	locations: [{ $type: 'community.lexicon.location.address', name: 'Park' }],
	extension: { artist: 'J' }
};
const input = { did, rkey, pin, privateEvent: false, cid: 'original' };
const generated = { mode: 'generated', image } as const;
const client = { get: mocks.get, post: mocks.post };
let live: Record<string, unknown>;
const envelope = () => ({ did, rkey, uri, cid: input.cid, value: live });
async function save(mode: 'generated' | 'uploaded' = 'generated') {
	await expect(saveDesign({ ...input, linkPreview: { mode, image } })).resolves.toBe('saved');
	return live.atmoLinkPreview;
}
beforeEach(() => {
	vi.resetAllMocks();
	vi.stubEnv('VITE_EVENT_TILES', '1');
	vi.stubEnv('VITE_EVENT_TILE_CREATORS', did);
	live = { ...value };
	mocks.request.mockReturnValue({ locals: { did, client } });
	mocks.get.mockImplementation((_, { params }) => ({
		ok: true,
		data:
			params.collection === EVENT_COLLECTION
				? envelope()
				: {
						...pin,
						uri: `at://${did}/ing.dasl.masl/${params.rkey}`,
						value: {
							$type: 'ing.dasl.masl',
							tile: { name: 'Dinner', categories: ['event-invitation'] }
						}
					}
	}));
	mocks.post.mockImplementation((method, { input }) => {
		if (method === 'com.atproto.repo.uploadBlob') return { ok: true, data: { blob } };
		live = input.record;
		return { ok: true, data: { cid: 'saved' } };
	});
	mocks.index.mockImplementation(envelope);
	mocks.read.mockImplementation(envelope);
});
afterEach(() => vi.unstubAllEnvs());

it('bounds and checks the entire normalized PNG, including CRC, filters and compressed stream', () => {
	expect(validPreviewPng(bytes)).toBe(true);
	const badCrc = Buffer.from(bytes);
	badCrc[30] ^= 1;
	const invalidRow = Buffer.from(pixels);
	invalidRow[4801] = 5;
	for (const bad of [
		badCrc,
		png(1199),
		png(1200, undefined, chunk('acTL')),
		png(1200, undefined, chunk('tEXt')),
		bytes.subarray(0, -1),
		Buffer.concat([bytes, bytes]),
		png(1200, deflateSync(Buffer.alloc(pixels.length + 1))),
		png(1200, deflateSync(invalidRow)),
		png(1200, Buffer.concat([deflateSync(pixels), Buffer.alloc(1)])),
		png(1200, deflateSync(Buffer.alloc(1))),
		Buffer.alloc(2097153)
	])
		expect(validPreviewPng(bad)).toBe(false);
	expect(v.safeParse(previewChange, generated).success).toBe(true);
	for (const bad of [
		{ ...generated, url: 'https://other.test' },
		{ ...generated, image: blob },
		{ mode: 'default', image },
		{ ...generated, image: new Blob([bytes], { type: image.type }) },
		{ ...generated, image: new File([bytes], 'image.jpg', { type: 'image/jpeg' }) },
		{ ...generated, image: new File([Buffer.alloc(2097153)], 'large.png', { type: image.type }) }
	])
		expect(v.safeParse(previewChange, bad).success).toBe(false);
});

it('patches the live event, keeps an omitted preview for the same pin and clears on change, reset or removal', async () => {
	const saved = await save();
	expect(saved).toEqual({ mode: 'generated', cid, source: expect.any(String) });
	expect(mocks.post).toHaveBeenLastCalledWith('com.atproto.repo.putRecord', {
		input: {
			repo: did,
			collection: EVENT_COLLECTION,
			rkey,
			swapRecord: 'original',
			record: { ...value, media: [item], atmoPage: pin, atmoLinkPreview: saved }
		}
	});
	await saveDesign(input);
	expect(live.atmoLinkPreview).toEqual(saved);
	for (const patch of [
		{ pin: { ...pin, uri: pin.uri + '2' } },
		{ linkPreview: { mode: 'default' as const } },
		{ pin: null }
	]) {
		await saveDesign({ ...input, ...patch });
		expect(live.atmoLinkPreview).toBeUndefined();
		expect(live.media).toBeUndefined();
		await save('uploaded');
	}
});

it('rejects unauthorized, private, stale, malformed and unpinned requests before upload', async () => {
	const request = { ...input, linkPreview: generated };
	for (const patch of [
		{ did: 'did:plc:other' },
		{ privateEvent: true },
		{ pin: null },
		{ cid: 'old' },
		{
			linkPreview: { ...generated, image: new File(['not a PNG'], 'bad.png', { type: image.type }) }
		}
	])
		await expect(saveDesign({ ...request, ...patch })).rejects.toMatchObject({
			status: expect.any(Number)
		});
	const forged = {
		collection: EVENT_COLLECTION,
		rkey,
		record: { ...value, atmoPage: pin, media: [item] }
	} as const;
	await expect(createRecord(forged)).rejects.toMatchObject({ status: 400 });
	await expect(putRecord(forged)).rejects.toMatchObject({ status: 409 });
	live.visibility = 'private';
	await expect(saveDesign(request)).rejects.toMatchObject({ status: 404 });
	const injected = {
		collection: EVENT_COLLECTION,
		rkey,
		record: { ...value, atmoPage: pin, atmoLinkPreview: blob }
	} as const;
	await expect(createRecord(injected)).rejects.toMatchObject({ status: 400 });
	mocks.get.mockResolvedValueOnce({ ok: false, data: { error: 'RecordNotFound' } });
	await expect(putRecord(injected)).rejects.toMatchObject({ status: 403 });
	expect(mocks.post).not.toHaveBeenCalled();
});

it.each(['generated', 'uploaded'] as const)(
	'guards the full talks setup echo of a %s preview',
	async (mode) => {
		live.timezone = 'UTC';
		live.additionalData = { rooms: ['Garden'] };
		const saved = await save(mode);
		await setupConference(did, rkey, 'Europe/Berlin');
		expect(mocks.post).toHaveBeenLastCalledWith('com.atproto.repo.putRecord', {
			input: {
				repo: did,
				collection: EVENT_COLLECTION,
				rkey,
				swapRecord: input.cid,
				record: {
					...value,
					timezone: 'UTC',
					additionalData: { rooms: ['Garden'], type: 'conference' },
					atmoPage: pin,
					atmoLinkPreview: saved,
					media: [item]
				}
			}
		});
		// Setup fills a missing timezone. This changes generated artwork only.
		delete live.timezone;
		await save(mode);
		await setupConference(did, rkey, ' Europe/Berlin ');
		expect(live.timezone).toBe('Europe/Berlin');
		expect(live.atmoLinkPreview).toEqual(mode === 'uploaded' ? saved : undefined);
		expect(live.media).toEqual(mode === 'uploaded' ? [item] : undefined);
	}
);

it('rejects a stale setup read, changed OG media and a lost setup swap', async () => {
	await save();
	mocks.post.mockClear();
	mocks.read.mockResolvedValueOnce({ ...envelope(), cid: 'older' });
	await expect(setupConference(did, rkey, 'UTC')).rejects.toMatchObject({ status: 409 });
	mocks.read.mockResolvedValueOnce({
		...envelope(),
		value: { ...live, media: [{ ...item, alt: 'modified' }] }
	});
	await expect(setupConference(did, rkey, 'UTC')).rejects.toMatchObject({ status: 409 });
	expect(mocks.post).not.toHaveBeenCalled();
	mocks.post.mockResolvedValueOnce({ ok: false, data: { error: 'InvalidSwap' } });
	await expect(setupConference(did, rkey, 'UTC')).rejects.toMatchObject({ status: 409 });
	expect(mocks.post).toHaveBeenCalledOnce();
});

it('ignores forged metadata on guarded edits even when an unowned image has the same CID', async () => {
	const saved = await save('uploaded');
	const edit = {
		collection: EVENT_COLLECTION,
		rkey,
		record: { ...live, atmoLinkPreview: { mode: 'generated', source: 'forged', cid } }
	} as const;
	await putRecord(edit);
	expect(live.atmoLinkPreview).toEqual(saved);
	delete live.atmoLinkPreview;
	await putRecord({ ...edit, record: { ...live, atmoLinkPreview: saved } });
	expect(live.atmoLinkPreview).toBeUndefined();
	expect(live.media).toEqual([item]);
	expect(await linkPreview(did, rkey, live)).toBeNull();
});

it('keeps generated artwork after the event ends without ignoring date edits', async () => {
	vi.useFakeTimers();
	try {
		vi.setSystemTime(new Date('2027-01-01T10:00:00Z'));
		live.endsAt = '2027-01-01T12:00:00Z';
		const saved = await save();
		vi.setSystemTime(new Date('2027-01-01T13:00:00Z'));
		expect(await linkPreview(did, rkey, live)).toMatchObject({ mode: 'generated' });
		await putRecord({ collection: EVENT_COLLECTION, rkey, record: { ...live } });
		expect(live.atmoLinkPreview).toEqual(saved);
		await putRecord({
			collection: EVENT_COLLECTION,
			rkey,
			record: { ...live, endsAt: '2027-01-01T14:00:00Z' }
		});
		expect(live.atmoLinkPreview).toBeUndefined();
	} finally {
		vi.useRealTimers();
	}
});

it('does not publish unverified uploads or retry a lost CAS race', async () => {
	const request = { ...input, linkPreview: generated };
	for (const result of [
		{ ok: false },
		{ ok: true, data: { blob: { ...blob, ref: { $link: pin.cid } } } }
	]) {
		mocks.post.mockResolvedValueOnce(result);
		await expect(saveDesign(request)).rejects.toMatchObject({ status: 502 });
	}
	mocks.post
		.mockResolvedValueOnce({ ok: true, data: { blob } })
		.mockResolvedValueOnce({ ok: false, data: { error: 'InvalidSwap' } });
	await expect(saveDesign(request)).rejects.toMatchObject({ status: 409 });
	expect(mocks.post).toHaveBeenCalledTimes(4);
	expect(live).toEqual(value);
});

it.each(['generated', 'uploaded'] as const)(
	'checks the %s binding on edits and reads',
	async (mode) => {
		const saved = await save(mode);
		const record = { ...value, atmoPage: pin, locations: [{ name: 'Hall' }] };
		const editing = { did, rkey, cid: input.cid };
		const edit = { record, collection: EVENT_COLLECTION, rkey, editing } as const;
		await expect(
			putRecord({ ...edit, editing: { ...editing, cid: 'stale' } })
		).rejects.toMatchObject({ status: 409 });
		await putRecord(edit);
		expect(live.atmoLinkPreview).toEqual(mode === 'uploaded' ? saved : undefined);
		expect(live.media).toEqual(mode === 'uploaded' ? [item] : undefined);
		expect(
			await linkPreview(did, rkey, { ...record, media: [item], atmoLinkPreview: saved })
		).toEqual(mode === 'generated' ? null : expect.anything());
	}
);

it('does not adopt external images, use an OG as the cover, or touch unrelated slots', async () => {
	const external = {
		...item,
		alt: 'Other publisher',
		content: { ...blob, ref: { $link: toString(await create(CODEC_RAW, new Uint8Array([0]))) } }
	};
	const cover = { ...external, role: 'thumbnail' };
	live.media = [external];
	expect(await linkPreview(did, rkey, live)).toBeNull();
	await save('uploaded');
	expect(live.media).toEqual([external, item]);
	expect(presentationText({ ...value, media: live.media })).not.toHaveProperty('media');
	live.media = [external, item, cover];
	await save('generated');
	expect(live.media).toEqual([external, item, cover]);
	expect(presentationText({ ...value, media: live.media }).media?.[0].role).toBe('thumbnail');
	const edit = {
		collection: EVENT_COLLECTION,
		rkey,
		record: { ...value, atmoPage: pin, media: [external, item, cover] }
	} as const;
	await putRecord(edit);
	expect(live.media).toEqual([external, item, cover]);
	expect(await linkPreview(did, rkey, live)).not.toBeNull();
	await expect(
		putRecord({ ...edit, record: { ...edit.record, media: [item, cover] } })
	).rejects.toMatchObject({ status: 409 });
	await saveDesign({ ...input, linkPreview: { mode: 'default' } });
	expect(live.media).toEqual([external, cover]);
	expect(await linkPreview(did, rkey, live)).toBeNull();
});

it('checks capacity and collisions before uploading, including duplicated owned CIDs', async () => {
	const request = { ...input, linkPreview: generated };
	const others = Array.from({ length: 15 }, () => ({ ...item, role: 'header' }));
	for (const media of [[...others, others[0]], [item]]) {
		live.media = media;
		await expect(saveDesign(request)).rejects.toMatchObject({ status: 409 });
	}
	expect(mocks.post).not.toHaveBeenCalled();
	live.media = others;
	await save();
	await save('uploaded');
	expect(live.media).toEqual([...others, item]);
	live.media = [item, item];
	expect(await linkPreview(did, rkey, live)).toBeNull();
	await expect(saveDesign(request)).rejects.toMatchObject({ status: 409 });
	await saveDesign({ ...input, pin: null });
	expect(live.media).toEqual([item, item]);
	expect(live.atmoLinkPreview).toBeUndefined();
});

it('round trips the public preview and pin through Contrail ingestion and the app query', async () => {
	await save();
	const db = createSqliteDatabase(':memory:');
	const contrail = new Contrail({ ...config, profiles: [] });
	await contrail.init(db);
	await ingestRecords(
		db,
		[
			createIngestEvent({
				did,
				collection: EVENT_COLLECTION,
				rkey,
				cid: input.cid,
				operation: 'create',
				timeUs: 1,
				value: live
			})
		],
		contrail.config
	);
	const handler = contrail.handler({ db });
	const reader = new Client({
		handler: (path, init) => handler(new Request(new URL(path, 'http://localhost'), init))
	});
	const { getEventRecordFromContrail } =
		await vi.importActual<typeof import('../contrail')>('../contrail');
	const event = await getEventRecordFromContrail(reader, { did, rkey });
	expect(event?.value).toEqual(live);
	expect(await linkPreview(did, rkey, event!.value)).toEqual({
		mode: 'generated',
		url: `/p/${encodeURIComponent(did)}/page/${rkey}/og.png?cid=${cid}`
	});
});

it('serves only the current moderated public event image, anonymously and with no-store', async () => {
	await save();
	const preview = await linkPreview(did, rkey, live);
	const url = new URL(preview!.url, 'https://atmo.example');
	const get = () => GET({ params: { actor: did, rkey }, url } as never);
	mocks.send
		.mockResolvedValueOnce(Response.json(envelope()))
		.mockResolvedValueOnce(new Response(bytes));
	const response = await get();
	expect(response.headers.get('content-type')).toBe('image/png');
	expect(response.headers.get('cache-control')).toBe('no-store');
	expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
	expect(
		mocks.send.mock.calls.map(([endpoint, init]) => [endpoint.host, endpoint.pathname, init])
	).toEqual(
		['repo.getRecord', 'sync.getBlob'].map((method) => [
			'host.test',
			`/xrpc/com.atproto.${method}`,
			{ credentials: 'omit', method: 'GET' }
		])
	);
	mocks.send
		.mockResolvedValueOnce(Response.json(envelope()))
		.mockResolvedValueOnce(new Response(Buffer.alloc(bytes.length)));
	expect((await get()).headers.get('location')).toBe(
		`/p/${encodeURIComponent(did)}/e/${rkey}/og.png`
	);
	mocks.send.mockResolvedValueOnce(Response.json({ ...envelope(), cid: 'new' }));
	expect((await get()).status).toBe(404);
	mocks.index.mockResolvedValueOnce(null);
	expect((await get()).status).toBe(404);
	live.visibility = 'private';
	expect((await get()).status).toBe(404);
	delete live.visibility;
	url.searchParams.set('cid', pin.cid);
	expect((await get()).status).toBe(404);
	vi.stubEnv('VITE_EVENT_TILES', '0');
	expect((await get()).status).toBe(404);
	expect(mocks.send).toHaveBeenCalledTimes(5);
});
