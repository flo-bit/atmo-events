// A private event's pictures: images uploaded through atmo and cited by the event's own `media`.
// Kept in the event's space, so only atmo can show them, to the people who can see the event; never
// a public CDN. Values only, so the server and the pages can both import them.
import { getEventThumbnail, type EventMediaUrl } from '@atmo-dev/kit/events-data';
import { CODEC_RAW, fromString, toString } from '@atcute/cid';

/** Image types a browser shows as an image and never runs; SVG, which can carry a script, is not
 *  one. A picture's response says its type from this list, never what a PDS sent. */
export const PICTURE_TYPES: readonly string[] = [
	'image/jpeg',
	'image/png',
	'image/webp',
	'image/gif',
	'image/avif'
];

/** The editor shrinks an image below 1 MB before it uploads it, so anything near this is not one of
 *  atmo's, and a picture's response stops reading here. */
export const MAX_PICTURE_BYTES = 5 * 1024 * 1024;

/** A blob's CID as a PDS gives it: CIDv1, base32. It goes into a path and a query, so nothing else
 *  is taken. */
const CID = /^b[a-z2-7]{20,100}$/;

export function isPictureCid(value: unknown): value is string {
	return typeof value === 'string' && CID.test(value);
}

interface PictureBlob {
	$type: 'blob';
	ref: { $link: string };
	mimeType: string;
	size: number;
}

interface Picture {
	role: string;
	content: PictureBlob;
	[key: string]: unknown;
}

function isPictureBlob(value: unknown): value is PictureBlob {
	const blob = value as Partial<PictureBlob> | null;
	return (
		!!blob &&
		typeof blob === 'object' &&
		blob.$type === 'blob' &&
		isPictureCid(blob.ref?.$link) &&
		typeof blob.mimeType === 'string' &&
		PICTURE_TYPES.includes(blob.mimeType) &&
		Number.isInteger(blob.size) &&
		blob.size! > 0 &&
		blob.size! <= MAX_PICTURE_BYTES
	);
}

/** One item of an event's `media` that atmo can show: an image blob it would serve. */
export function isPicture(item: unknown): item is Picture {
	const picture = item as { role?: unknown; content?: unknown } | null;
	return (
		!!picture &&
		typeof picture === 'object' &&
		typeof picture.role === 'string' &&
		isPictureBlob(picture.content)
	);
}

/** The cover Kit drew for a new event without the host choosing one. Only this exact marker
 *  counts; native pages keep showing it, custom invitations never see it. */
export function isGeneratedDefault(item: unknown): boolean {
	return !!item && typeof item === 'object' && Reflect.get(item, 'atmoGenerated') === 'default';
}

/** `media` as an invitation may use it: without the generated default. The same array comes back
 *  when there is nothing to leave out, and the stored record is never changed. */
export function invitationMedia(media: unknown): unknown {
	if (!Array.isArray(media) || !media.some(isGeneratedDefault)) return media;
	return media.filter((item) => !isGeneratedDefault(item));
}

/** The event as an invitation template receives it: the whole record except the generated
 *  default, so neither old nor third-party templates can select it. */
export function invitationValue<T extends Record<string, unknown>>(value: T): T {
	const media = invitationMedia(value.media);
	if (media === value.media) return value;
	const shown: Record<string, unknown> = { ...value };
	if (Array.isArray(media) && media.length > 0) shown.media = media;
	else delete shown.media;
	return shown as T;
}

/** An invitation's cover: EventView's normal priorities among the images that are not the
 *  generated default. */
export function invitationCover(media: unknown) {
	return eventCover(invitationMedia(media));
}

/** EventView's native cover only. Never copy other fields, even inside the blob reference. */
export function eventCover(media: unknown) {
	if (!Array.isArray(media)) return;
	const items = media.filter((item) => item && typeof item === 'object');
	const image = getEventThumbnail(items) ?? items.find((item) => item.role === 'header');
	if (!isPicture(image)) return;
	const { mimeType, size, ref } = image.content;
	try {
		const cid = fromString(ref.$link);
		if (cid.codec !== CODEC_RAW || toString(cid) !== ref.$link) return;
	} catch {
		return;
	}
	return {
		role: image.role,
		content: { $type: 'blob' as const, ref: { $link: ref.$link }, mimeType, size }
	};
}

/** A tile request is bound to the exact event version, not just any cited picture, and never to
 *  the generated default. */
export function currentCover(
	media: unknown,
	cid: string,
	version: string | null | undefined,
	expected: string
) {
	if (!expected || version !== expected) return null;
	const cover = invitationCover(media);
	return cover?.content.ref.$link === cid ? cover : null;
}

/** The picture `media` cites under this CID, if it does. */
export function citedPicture(media: unknown, cid: string): Picture | null {
	if (!Array.isArray(media)) return null;
	return media.find((item) => isPicture(item) && item.content.ref.$link === cid) ?? null;
}

/** Where an invite link's page loads one of the event's pictures: atmo's own route for that link,
 *  which serves it only to a browser that showed the link's secret a short while ago. */
export function invitePictureUrl(id: string): EventMediaUrl {
	return ({ blob }) =>
		`/invite/${encodeURIComponent(id)}/picture/${encodeURIComponent(blob.ref.$link)}`;
}

/** Where a page loads one of a private event's pictures: atmo's own route, which serves it only to
 *  someone who can see the event. The kit's components load it from a public CDN without this. */
export function pictureUrl(rkey: string): EventMediaUrl {
	return ({ did, blob }) =>
		`/p/${encodeURIComponent(did)}/private/${encodeURIComponent(rkey)}/picture/${encodeURIComponent(blob.ref.$link)}`;
}
