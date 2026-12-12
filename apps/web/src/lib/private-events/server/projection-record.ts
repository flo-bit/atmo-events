// What the private projection takes of an event. The package checks each record against the
// lexicon and leaves out one it refuses, whole, for every guest. An event's page leaves out only
// the picture that is refused (`flatEvent` in ./events.ts), so the projection is given the same:
// this is its `prepareRecord` hook (./projection.ts). It runs on every record as it is synced,
// whoever wrote it and whenever, and may only remove: every value kept is as the author wrote it.
import * as v from '@atcute/lexicons/validations';
import {
	mediaSchema,
	uriSchema
} from '../../../lexicon-types/types/community/lexicon/calendar/event';

/** As many pictures as the event's lexicon takes. */
export const MAX_MEDIA = 16;

/** A picture as the event's lexicon takes one: as stored, or else without its optional size and
 *  alt text, which events saved before the lexicon checked them may carry in a shape it refuses.
 *  Null when even that is refused. */
export function shownPicture<T extends Record<string, unknown>>(picture: T): T | null {
	if (v.safeParse(mediaSchema, picture).ok) return picture;
	if (!picture || typeof picture !== 'object') return null;
	const plain: Record<string, unknown> = { ...picture };
	delete plain.aspect_ratio;
	delete plain.alt;
	return v.safeParse(mediaSchema, plain).ok ? (plain as T) : null;
}

/** The event without the pictures the lexicon refuses: a link in `uris` (an "Event Image" link is
 *  one) that is no link, an item of `media` that is no picture even without its size and alt text,
 *  and pictures past the sixteenth. Everything else is left for the package to check: an event
 *  that is refused for another reason is still left out whole. The same record comes back when
 *  there is nothing to remove. */
export function eventForProjection(record: Record<string, unknown>): Record<string, unknown> {
	const event = { ...record };
	let removed = false;
	if (Array.isArray(record.uris)) {
		const links = record.uris.filter((link) => v.safeParse(uriSchema, link).ok);
		if (links.length !== record.uris.length) {
			event.uris = links;
			removed = true;
		}
	}
	if (Array.isArray(record.media)) {
		const stored: unknown[] = record.media;
		const pictures = stored
			.map((picture) => shownPicture(picture as Record<string, unknown>))
			.filter((picture) => picture !== null)
			.slice(0, MAX_MEDIA);
		if (pictures.length !== stored.length || pictures.some((picture, i) => picture !== stored[i])) {
			event.media = pictures;
			removed = true;
		}
	}
	return removed ? event : record;
}
