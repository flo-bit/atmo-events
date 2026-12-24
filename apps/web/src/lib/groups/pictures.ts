// A members-only group event's pictures: images uploaded through atmo or atmo.garden and cited by
// the event's own `media`. Kept in the group's calendar space, so only the group's members can see
// them, through atmo's own route for that event; never a public CDN. Values only, so the pages and
// the server can both import them.
import type { EventMediaUrl } from '@atmo-dev/kit/events-data';
import { isPicture } from '#lib/private-events/pictures.js';

/** Where a page loads a picture of the members-only event `rkey` posted by `author` (the group's
 *  DID for the group's own) in `group`'s calendar: the route that serves it only to a member who
 *  can read the event, and only if the event cites it. */
export function groupPictureUrl(group: string, author: string, rkey: string): EventMediaUrl {
	return ({ blob }) =>
		`/groups/${encodeURIComponent(group)}/events/${encodeURIComponent(author)}/${encodeURIComponent(rkey)}/picture/${encodeURIComponent(blob.ref.$link)}`;
}

/** An event's `media` that holds only pictures atmo would serve (`isPicture`), or none. What a
 *  new event may carry: anything else is never shown, and would be kept for no reason. */
export function onlyPictures(media: unknown): boolean {
	return media === undefined || (Array.isArray(media) && media.every(isPicture));
}

function same(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	const keys = Object.keys(a);
	return (
		keys.length === Object.keys(b).length &&
		keys.every((key) =>
			same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
		)
	);
}

/** As `onlyPictures`, for a change to an event that has `stored` media: an item the record already
 *  held may stay as it is, whatever it is, since the editor sends back what it loaded (a record
 *  atmo.garden wrote may hold more than pictures); anything it adds must be a picture. */
export function picturesOrAsStored(media: unknown, stored: unknown): boolean {
	if (media === undefined) return true;
	if (!Array.isArray(media)) return false;
	const held = Array.isArray(stored) ? stored : [];
	return media.every((item) => isPicture(item) || held.some((was) => same(was, item)));
}
