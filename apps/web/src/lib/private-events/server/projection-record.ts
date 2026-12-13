// What the private projection takes of an event. The package checks each record against the
// lexicon, strictly, and leaves out one it refuses, whole, for every guest. A page reading the PDS
// leaves out only a picture that is refused and shows the rest (`flatEvent` in ./events.ts), so the
// projection is given the same: this is its `prepareRecord` hook (./projection.ts). It runs on
// every event as it is synced, whoever wrote it and whenever, and may only remove: every value
// kept is as the author wrote it. The PDS keeps the record whole, and an edit starts from there.
import * as v from '@atcute/lexicons/validations';
import {
	mediaSchema,
	uriSchema
} from '../../../lexicon-types/types/community/lexicon/calendar/event';

/** As many pictures as the event's lexicon takes. */
export const MAX_MEDIA = 16;

/** As the package checks: a blob's size and type count, and one in the old form is refused. */
const STRICT = { strict: true };

/** A link that would load an outside image by itself, as the kit takes one named so. */
export function isEventImage(link: unknown): boolean {
	return (link as { name?: unknown } | null)?.name === 'Event Image';
}

/** A picture as the event's lexicon takes one: as stored, or else without its optional size and
 *  alt text, which events saved before the lexicon checked them may carry in a shape it refuses.
 *  Null when even that is refused. */
export function shownPicture<T extends Record<string, unknown>>(
	picture: T,
	options?: v.ValidationOptions
): T | null {
	if (v.safeParse(mediaSchema, picture, options).ok) return picture;
	if (!picture || typeof picture !== 'object') return null;
	const plain: Record<string, unknown> = { ...picture };
	delete plain.aspect_ratio;
	delete plain.alt;
	return v.safeParse(mediaSchema, plain, options).ok ? (plain as T) : null;
}

/** A URI's scheme as the package's validator takes one. The one used here takes a few it refuses
 *  (a leading digit, an underscore), so a link is kept only when both take it. */
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

function isLink(link: unknown): boolean {
	return v.safeParse(uriSchema, link, STRICT).ok && SCHEME.test((link as { uri: string }).uri);
}

/** The event without the pictures the lexicon refuses: an "Event Image" link that is no link, an
 *  item of `media` that is no picture even without its size and alt text, and pictures past the
 *  sixteenth. Nothing else: an event refused for another reason is still left out whole, as its
 *  page reading the PDS shows none. The same record comes back when there is nothing to remove. */
export function eventForProjection(record: Record<string, unknown>): Record<string, unknown> {
	const event = { ...record };
	let removed = false;
	if (Array.isArray(record.uris)) {
		const links = record.uris.filter((link) => !isEventImage(link) || isLink(link));
		if (links.length !== record.uris.length) {
			event.uris = links;
			removed = true;
		}
	}
	if (Array.isArray(record.media)) {
		const stored: unknown[] = record.media;
		const pictures = stored
			.map((picture) => shownPicture(picture as Record<string, unknown>, STRICT))
			.filter((picture) => picture !== null)
			.slice(0, MAX_MEDIA);
		if (pictures.length !== stored.length || pictures.some((picture, i) => picture !== stored[i])) {
			event.media = pictures;
			removed = true;
		}
	}
	return removed ? event : record;
}
