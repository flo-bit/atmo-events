// A group's members-only events: ordinary calendar events, kept in one calendar space the group
// owns at its group host, which only the group's roles may read. Its type is the one private
// events use, so the same scopes and calendar apps read it. Values only, so the pages and the
// login settings can import them: relative, as the Vite config loads those.
import { parseSpaceUri, spaceRecordUri, spaceUri } from '@atmo-dev/groups/ids';
import { EVENT_COLLECTION, PRIVATE_CALENDAR_TYPE } from '../private-events/ids.ts';

export const CALENDAR_SPACE_TYPE = PRIVATE_CALENDAR_TYPE;

/** One calendar space a group: who may read it is decided by role, so every members-only event
 *  shares it, where a private event has a space of its own for its own guest list. Keyed `self`,
 *  as the group's other spaces are, and as atmo.garden keeps the same calendar. */
export function calendarSpaceUri(groupDid: string, skey?: string): string {
	return spaceUri(groupDid, CALENDAR_SPACE_TYPE, skey);
}

/** The key of `space` when it is one of the group's own calendar spaces; null for anything else. */
export function calendarSkeyOf(space: string, groupDid: string): string | null {
	const parsed = parseSpaceUri(space);
	return parsed?.authority === groupDid && parsed.type === CALENDAR_SPACE_TYPE ? parsed.key : null;
}

/** An event in the group's calendar space: the URI a member's RSVP names. The group's own, or,
 *  with `author`, one a member wrote in their own repo there, as atmo.garden lets any member. */
export function membersOnlyEventUri(
	groupDid: string,
	rkey: string,
	space = calendarSpaceUri(groupDid),
	author = groupDid
): string {
	return spaceRecordUri(space, author, EVENT_COLLECTION, rkey);
}
