import { CODEC_RAW, create, toString } from '@atcute/cid';
import type { Client } from '@atcute/client';
import { error } from '@sveltejs/kit';
import * as v from 'valibot';
import { EVENT_COLLECTION } from '../private-events/ids';
import { allowedPublicEvent } from './creators';
import { eventPage } from './page';
import { presentationText } from './private';
import { previewLimit, validPreviewPng } from './preview-png.server';

const mode = v.picklist(['generated', 'uploaded']);
export const previewChange = v.variant('mode', [
	v.strictObject({ mode: v.literal('default') }),
	v.strictObject({
		mode,
		image: v.pipe(v.instance(File), v.mimeType(['image/png']), v.maxSize(previewLimit))
	})
]);
export type PreviewChange = v.InferOutput<typeof previewChange>;

const rawCid = v.pipe(v.string(), v.regex(/^bafkrei[a-z2-7]{51}[aeimquy4]$/));
const image = v.strictObject({
	$type: v.literal('blob'),
	mimeType: v.literal('image/png'),
	ref: v.strictObject({ $link: rawCid }),
	size: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(previewLimit))
});
const dimensions = { width: 1200, height: 630 };
const mediaItem = v.object({
	role: v.literal('opengraph'),
	content: image,
	aspect_ratio: v.object({ width: v.literal(1200), height: v.literal(630) })
});
const metadata = v.strictObject({ mode, cid: rawCid, source: rawCid });
type EventValue = Record<string, unknown>;

export function publicEventValue(
	value: EventValue
): value is EventValue & { name: string; startsAt: string } {
	return (
		value.$type === EVENT_COLLECTION &&
		(value.visibility === undefined || value.visibility === 'public') &&
		typeof value.name === 'string' &&
		value.name.trim() !== '' &&
		typeof value.startsAt === 'string'
	);
}

// A freshness check, not an authorization token. Bind both modes to this event
// and exact pin. Only generated pixels depend on the presentation. Recompute on
// reads too, since other editors can carry an old extension through an edit.
async function source(
	did: string,
	rkey: string,
	value: EventValue,
	kind: 'generated' | 'uploaded'
) {
	const pin = eventPage(value, did);
	if (!pin || !publicEventValue(value)) return null;
	const presentation = kind === 'generated' ? presentationText(value) : null;
	// RSVP controls close with the clock. That flag isn't artwork; the actual
	// status and event dates still participate in the fingerprint.
	if (presentation) delete presentation.rsvpExpected;
	const bytes = new TextEncoder().encode(JSON.stringify([did, rkey, pin, presentation]));
	return toString(await create(CODEC_RAW, bytes));
}

export function isOpenGraph(item: unknown) {
	return (item as { role?: unknown } | null)?.role === 'opengraph';
}
function mediaCid(item: unknown) {
	if (isOpenGraph(item))
		return (item as { content?: { ref?: { $link?: unknown } } }).content?.ref?.$link;
}

// Repeated roles are valid. Only an unambiguous CID match belongs to us, never
// another client's first opengraph item. Ambiguous entries stay untouched.
function ownedSlot(value: EventValue) {
	const meta = v.safeParse(metadata, value.atmoLinkPreview);
	if (!meta.success || !Array.isArray(value.media)) return null;
	const matches = value.media.flatMap((item, i) => (mediaCid(item) === meta.output.cid ? [i] : []));
	if (matches.length !== 1) return null;
	const index = matches[0];
	const item = v.safeParse(mediaItem, value.media[index]);
	return item.success ? { index, ...meta.output, image: item.output.content } : null;
}

export async function savedPreview(did: string, rkey: string, value: EventValue) {
	if (!Array.isArray(value.media) || value.media.length > 16) return null;
	const slot = ownedSlot(value);
	if (!slot || slot.source !== (await source(did, rkey, value, slot.mode))) return null;
	return slot;
}

export async function linkPreview(did: string, rkey: string, value: EventValue) {
	const uri = `at://${did}/${EVENT_COLLECTION}/${rkey}`;
	if (!allowedPublicEvent({ did, rkey, uri })) return null;
	const preview = await savedPreview(did, rkey, value);
	if (!preview) return null;
	return {
		mode: preview.mode,
		url: `/p/${encodeURIComponent(did)}/page/${encodeURIComponent(rkey)}/og.png?cid=${preview.cid}`
	};
}

// Called on a copy of the live record, or an ordinary edit with the live OG
// entries restored. Never mutate the fetched record or another media slot.
export async function updatePreview(
	client: Client,
	did: string,
	rkey: string,
	record: EventValue,
	change?: PreviewChange
) {
	if (!change && record.atmoLinkPreview === undefined) return;
	const slot = ownedSlot(record);
	if (!change || change.mode === 'default') {
		if (!change && slot && slot.source === (await source(did, rkey, record, slot.mode))) return;
		delete record.atmoLinkPreview;
		if (slot && Array.isArray(record.media)) {
			const remaining = record.media.filter((_, i) => i !== slot.index);
			if (remaining.length) record.media = remaining;
			else delete record.media;
		}
		return;
	}
	const { mode, image: png } = change;
	const binding = await source(did, rkey, record, mode);
	if (!binding || png.type !== 'image/png' || png.size > previewLimit)
		error(400, 'Invalid preview.');
	const media = record.media ?? [];
	if (!Array.isArray(media) || media.length > 16 || (!slot && media.length === 16))
		error(409, 'No room for another event image.');
	const bytes = new Uint8Array(await png.arrayBuffer());
	if (!validPreviewPng(bytes)) error(400, 'Invalid preview.');
	const cid = toString(await create(CODEC_RAW, bytes));
	if (media.some((item, i) => i !== slot?.index && mediaCid(item) === cid))
		error(409, 'Another preview already uses this image.');
	const uploaded = await client.post('com.atproto.repo.uploadBlob', { input: png });
	const blob = v.safeParse(image, uploaded.ok && uploaded.data.blob);
	if (!blob.success || blob.output.size !== bytes.length || blob.output.ref.$link !== cid)
		error(502, 'Preview upload failed.');
	const next = media.slice();
	next[slot?.index ?? next.length] = {
		role: 'opengraph',
		content: blob.output,
		aspect_ratio: dimensions
	};
	record.media = next;
	record.atmoLinkPreview = { mode, cid, source: binding };
}
