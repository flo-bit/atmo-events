import { afterEach, describe, expect, it, vi } from 'vitest';
import { EVENT_COLLECTION, eventSpace, eventUri, singleEvent } from '../private-events/ids';
import {
	currentCover,
	eventCover,
	invitationValue,
	MAX_PICTURE_BYTES
} from '../private-events/pictures';
import { bridge, privateBridge } from './player';
import { coverPolicy } from './cover';
import { presentationText } from './private';
import { presetPublisher } from './page';
import { previewPolicy } from './preview-policy';

const host = 'did:plc:hosthosthosthosthosthost';
const key = 'party';
const cid = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const version = cid.replace('bafkre', 'bafyre');
const event = { uri: `at://${host}/${EVENT_COLLECTION}/${key}`, cid: version };
const privateEvent = { ...event, uri: eventUri(singleEvent(host, key)) };
const content = { $type: 'blob', ref: { $link: cid }, size: 3, mimeType: 'image/png' };
const item = (role: string) => ({ role, content });
const value = { name: 'Dinner', startsAt: '2031-02-01T10:00:00Z', media: [item('thumbnail')] };
const image = () =>
	new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } });
const signal = () => new AbortController().signal;

afterEach(() => vi.unstubAllGlobals());

describe('generated default cover', () => {
	const other = cid.replace('hdwd', 'adwd');
	const generated = { ...item('thumbnail'), atmoGenerated: 'default' };
	const flyer = { role: 'flyer', content: { ...content, ref: { $link: other } } };
	const policyCid = (media: unknown[], source: Parameters<typeof coverPolicy>[3]) =>
		coverPolicy(host, source === 'public' ? event : privateEvent, { ...value, media }, source).blob
			?.cid;

	it('stays the native cover but is never an invitation cover, grant or template value', () => {
		expect(eventCover([generated])?.content.ref.$link).toBe(cid);
		for (const source of ['public', 'member', { inviteId: 'a'.repeat(22) }] as const)
			expect(policyCid([generated], source)).toBeUndefined();
		expect(presentationText({ ...value, media: [generated] })).not.toHaveProperty('media');
		expect(currentCover([generated], cid, version, version)).toBeNull();
		const record = { ...value, $type: EVENT_COLLECTION, media: [generated] };
		const played = bridge({ event, value: record, rsvp: null, rsvpRkey: key }, vi.fn());
		expect(played.params).toMatchObject({ value: { name: 'Dinner' } });
		expect(played.params).not.toHaveProperty('value.media');
		expect(JSON.stringify(played)).not.toContain(cid);
		const preview = previewPolicy(host, key, version, false, {
			uri: event.uri,
			value: presentationText(record)
		});
		expect(JSON.stringify(preview)).not.toContain(cid);
		// The stored record is left as it was.
		expect(record.media).toEqual([generated]);
	});

	it('falls back to the normal priorities among unmarked images', () => {
		const media = [generated, item('header'), flyer];
		expect(eventCover(media)?.role).toBe('thumbnail');
		expect(presentationText({ ...value, media }).media).toEqual([flyer]);
		expect(policyCid(media, 'public')).toBe(other);
		expect(policyCid(media, 'member')).toBe(other);
		expect(currentCover(media, other, version, version)?.role).toBe('flyer');
		expect(currentCover(media, cid, version, version)).toBeNull();
		const header = { ...flyer, role: 'header' };
		expect(presentationText({ ...value, media: [generated, header] }).media).toEqual([header]);
		const played = bridge(
			{ event, value: { ...value, media, extra: 'kept' }, rsvp: null, rsvpRkey: key },
			vi.fn()
		);
		expect(played.params).toMatchObject({
			value: { extra: 'kept', media: [item('header'), flyer] }
		});
	});

	it('leaves explicit, legacy and other markers unchanged', () => {
		for (const marker of [undefined, 'Default', 'preset', true, { default: true }]) {
			const media = [
				{ ...item('thumbnail'), ...(marker !== undefined && { atmoGenerated: marker }) }
			];
			expect(invitationValue({ ...value, media }).media).toBe(media);
			expect(policyCid(media, 'public')).toBe(cid);
			expect(presentationText({ ...value, media }).media).toEqual([item('thumbnail')]);
			expect(currentCover(media, cid, version, version)).not.toBeNull();
		}
		const unchanged = { ...value };
		expect(invitationValue(unchanged)).toBe(unchanged);
	});

	it('omits it from private member and link playback without leaking the marker', () => {
		const page = { uri: `at://${presetPublisher}/ing.dasl.masl/page`, cid: version };
		const presentation = {
			did: host,
			key,
			event: privateEvent,
			space: eventSpace(singleEvent(host, key)),
			value: presentationText({ ...value, media: [generated] }),
			selection: page
		};
		for (const viewer of [null, { account: host, profile: null, rsvp: null }]) {
			const policy = privateBridge(
				presentation as never,
				viewer,
				vi.fn(),
				vi.fn(),
				viewer ? undefined : 'a'.repeat(22)
			);
			expect(policy.params).toMatchObject({ value: { name: 'Dinner' } });
			expect(JSON.stringify(policy)).not.toContain(cid);
			expect(JSON.stringify(policy)).not.toContain('atmoGenerated');
			expect(policy).not.toHaveProperty('blob');
		}
	});
});

describe('invitation presentation', () => {
	it('projects only a known accent and the one native cover, not extensions or image URLs', () => {
		const details = {
			...value,
			poster: { url: 'https://example.test/image' },
			theme: { accentColor: 'sky', name: 'secret' },
			media: [
				item('header'),
				item('flyer'),
				{
					role: 'thumbnail',
					alt: 'secret',
					content: { ...content, ref: { ...content.ref, url: 'secret' }, secret: true }
				}
			]
		};
		expect(presentationText(details)).toEqual({
			$type: EVENT_COLLECTION,
			...value,
			theme: { accentColor: 'sky' }
		});
		expect(presentationText({ ...value, media: [item('header'), item('flyer')] }).media).toEqual([
			item('flyer')
		]);
		expect(presentationText({ ...value, media: [item('header')] }).media).toEqual([item('header')]);
		for (const accentColor of ['Sky', 'red;background:url()', '__proto__', ['blue'], 1])
			expect(presentationText({ ...value, theme: { accentColor } })).not.toHaveProperty('theme');
	});
	it('never grants an opengraph output as the next preview input', () => {
		const og = {
			role: 'opengraph',
			content: { ...content, ref: { $link: cid.replace('hdwd', 'adwd') } }
		};
		for (const media of [[og], [og, item('thumbnail')]]) {
			const projected = presentationText({ ...value, media });
			const policy = previewPolicy(host, key, version, false, { uri: event.uri, value: projected });
			expect(projected.media).toEqual(media.length === 1 ? undefined : value.media);
			expect(policy?.blob?.cid).toBe(media.length === 1 ? undefined : cid);
			expect(coverPolicy(host, event, { ...value, media }, 'public').blob?.cid).toBe(
				media.length === 1 ? undefined : cid
			);
		}
	});
	it('omits unsupported, noncanonical and oversized images', () => {
		for (const media of [
			[null, item('other')],
			...[
				{ $type: 'url' },
				{ ref: { $link: version } },
				{ ref: { $link: cid.slice(0, -1) + 'v' } },
				{ mimeType: 'image/svg+xml' },
				{ size: 0 },
				{ size: MAX_PICTURE_BYTES + 1 },
				{ size: 0.5 }
			].map((patch) => [{ role: 'thumbnail', content: { ...content, ...patch } }])
		]) {
			expect(presentationText({ ...value, media })).not.toHaveProperty('media');
		}
	});
	it('binds only the event author and correct public or Space URI, not a preset or another record', () => {
		expect(coverPolicy(presetPublisher, event, value, 'public')).toEqual({});
		expect(coverPolicy(host, privateEvent, value, 'public')).toEqual({});
		expect(coverPolicy(host, event, value, 'member')).toEqual({});
		expect(coverPolicy(host, { ...event, uri: event.uri + '/a' }, value, 'public')).toEqual({});
		expect(
			previewPolicy(host, key, version, true, { uri: event.uri, value: presentationText(value) })
		).toBeNull();
	});
	it('shares a lazy gallery transfer, revalidates the record and fails closed on a later stale response', async () => {
		const send = vi
			.fn()
			.mockResolvedValueOnce(image())
			.mockResolvedValueOnce(new Response(null, { status: 304 }))
			.mockResolvedValueOnce(new Response(null, { status: 404 }));
		vi.stubGlobal('fetch', send);
		const { blob } = coverPolicy(host, event, value, 'public');
		expect(send).not.toHaveBeenCalled();
		const [one, two] = await Promise.all([blob!.get(signal()), blob!.get(signal())]);
		expect(one).toBe(two);
		expect(send).toHaveBeenCalledOnce();
		expect(send).toHaveBeenCalledWith(
			`/p/${encodeURIComponent(host)}/e/${key}/picture/${cid}`,
			expect.objectContaining({ credentials: 'omit', redirect: 'error' })
		);
		expect(await blob!.get(signal())).toBe(one);
		expect(send.mock.calls[1][1].headers.get('if-none-match')).toBe(`"${cid}"`);
		await expect(blob!.get(signal())).rejects.toThrow();
	});
	it('cancels the public download only when the last preview leaves', async () => {
		const request = Promise.withResolvers<Response>();
		const send = vi.fn().mockReturnValue(request.promise);
		vi.stubGlobal('fetch', send);
		const { blob } = coverPolicy(host, event, value, 'public');
		const a = new AbortController();
		const b = new AbortController();
		const results = Promise.allSettled([blob!.get(a.signal), blob!.get(b.signal)]);
		const transport = send.mock.calls[0][1].signal;
		a.abort();
		expect(transport.aborted).toBe(false);
		b.abort();
		expect(transport.aborted).toBe(true);
		request.resolve(image());
		expect((await results).map((result) => result.status)).toEqual(['rejected', 'rejected']);
	});
	it('keeps link proof and member requests separate and never reuses a private grant', async () => {
		const inviteId = 'a'.repeat(22);
		const send = vi
			.fn()
			.mockResolvedValueOnce(image())
			.mockResolvedValueOnce(new Response(null, { status: 404 }))
			.mockResolvedValueOnce(image());
		vi.stubGlobal('fetch', send);
		const guest = coverPolicy(host, privateEvent, value, { inviteId }).blob!;
		expect(JSON.stringify(guest)).not.toContain(inviteId);
		await guest.get(signal());
		expect(send.mock.calls[0][0]).toBe(`/invite/${inviteId}/picture/${cid}`);
		expect(send.mock.calls[0][1].headers.get('x-atmo-event-uri')).toBe(privateEvent.uri);
		expect(send.mock.calls[0][1].headers.get('x-atmo-event-cid')).toBe(version);
		await expect(guest.get(signal())).rejects.toThrow();
		const member = coverPolicy(host, privateEvent, value, 'member').blob!;
		await member.get(signal());
		expect(send.mock.calls[2][0]).toBe(
			`/p/${encodeURIComponent(host)}/private/${key}/picture/${cid}`
		);
		for (const [, init] of send.mock.calls)
			expect(init).toMatchObject({
				credentials: 'same-origin',
				cache: 'no-store',
				redirect: 'error',
				referrerPolicy: 'no-referrer'
			});
	});
	it('discards late results after cancellation, wrong MIME and mismatched lengths', async () => {
		const send = vi
			.fn()
			.mockResolvedValueOnce(image())
			.mockResolvedValueOnce(new Response('abc'))
			.mockResolvedValueOnce(new Response('ab', { headers: { 'content-type': 'image/png' } }));
		vi.stubGlobal('fetch', send);
		const member = coverPolicy(host, privateEvent, value, 'member').blob!;
		const controller = new AbortController();
		const loading = member.get(controller.signal);
		controller.abort();
		await expect(loading).rejects.toThrow();
		await expect(member.get(signal())).rejects.toThrow();
		await expect(member.get(signal())).rejects.toThrow();
	});
});
