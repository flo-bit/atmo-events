// A member changing an event they posted in the group's calendar, as atmo.garden lets any member:
// the record in their own repo in the calendar space, written with their own session, as an RSVP
// is (./member-rsvp.ts), never as the group and never through its link. Only the author can write
// their repo there, so an admin can moderate the event but not edit it. The record keeps its space
// and its key, so Garden shows the change. Reading it takes what viewing it takes: the host lets
// them read the calendar, and its authority lists them as a writer there.
import { createSpaceRepo, type SpaceRecord } from '@atmo-dev/groups/space';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import * as v from '@atcute/lexicons/validations';
import { mainSchema as eventSchema } from '../../../lexicon-types/types/community/lexicon/calendar/event';
import { calendarSpaceUri, membersOnlyEventUri } from '../calendar';
import { GROUP_EVENT_COLLECTION } from '../ids';
import { holdsMemberEventGrant } from '../scopes';
import {
	isKeptOut,
	isUngranted,
	readCalendarPrivacy,
	readWriters,
	writesThere
} from './calendar-read';
import { groupReader } from './group-reader';
import { pinnedGroup } from './member-rsvp';
import { afterAccepted, groupIndex, ownDelegation } from './projection';
import { errorKind, isGroupsError, isLinkBroken, XrpcError } from './xrpc';

const REFUSALS = {
	'no-grant':
		"atmo doesn't have your permission to change your events in groups yet, so nothing was saved.",
	'no-event': "This event isn't there for you anymore, so nothing was saved.",
	'not-an-event': 'That is not a valid event, so nothing was saved.',
	'not-private':
		"This group's calendar isn't members-only anymore, so atmo won't save changes to the event there.",
	unchecked: "Your event couldn't be saved just now. Try again shortly.",
	refused: "Your server didn't take the change, so nothing was saved."
} as const;

/** In words a page can show; a server's own message is never kept. */
export class OwnEventRefused extends Error {
	constructor(readonly reason: keyof typeof REFUSALS) {
		super(REFUSALS[reason]);
		this.name = 'OwnEventRefused';
	}
}

/** A failed read or write at their own server or the host, in the page's words. */
function refusedFor(e: unknown): OwnEventRefused {
	if (isUngranted(e) || isGroupsError(e, 'reauthorize') || isLinkBroken(e))
		return new OwnEventRefused('no-grant');
	if (e instanceof XrpcError) {
		if (e.error === 'ScopeMissing' || e.error === 'ScopeMissingError')
			return new OwnEventRefused('no-grant');
		if (e.status === 429 || e.status >= 500 || !e.error) return new OwnEventRefused('unchecked');
		return new OwnEventRefused('refused');
	}
	if (isGroupsError(e, 'unavailable') || !isGroupsError(e)) return new OwnEventRefused('unchecked');
	return new OwnEventRefused('refused');
}

/** The calendar as the member reads it, at the group's host as pinned. Null at a host this site
 *  does not ask, where there is no event for anyone here. */
async function openCalendar(caller: CallerSession, groupDid: string) {
	const group = await pinnedGroup(groupDid);
	if (!group) return null;
	return { reader: groupReader(caller, group), space: calendarSpaceUri(groupDid), group };
}

/** The member's own record of the event `rkey`, as stored, from where they may read it. Null when
 *  it is not there, or the host keeps them out, or its authority does not list them as a writer:
 *  the same answer for each, as the event's page gives. Any other failure throws. */
export async function readOwnMembersOnlyEvent(
	caller: CallerSession,
	groupDid: string,
	rkey: string
): Promise<SpaceRecord | null> {
	const calendar = await openCalendar(caller, groupDid);
	if (!calendar) return null;
	const { reader, space } = calendar;
	const writers = await readWriters(reader, space);
	if (!writers || !writesThere(writers, caller.did)) return null;
	try {
		return await reader.get({
			space,
			repo: caller.did,
			collection: GROUP_EVENT_COLLECTION,
			rkey
		});
	} catch (e) {
		if (isKeptOut(e)) return null;
		throw e;
	}
}

const isEventImage = (link: unknown) => (link as { name?: unknown } | null)?.name === 'Event Image';

/** What the editor sends (`sent` has no `media`), with the pictures the record already holds put
 *  back as they were. A members-only event takes no image from this editor, which has none to
 *  show, but one posted from atmo.garden may carry one, which saving here must not take away. */
function keepingPictures(stored: Record<string, unknown>, sent: Record<string, unknown>) {
	const next = { ...sent };
	if (stored.media !== undefined) next.media = stored.media;
	const links = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
	const others = links(next.uris).filter((link) => !isEventImage(link));
	const images = links(stored.uris).filter(isEventImage);
	if (others.length + images.length > 0) next.uris = [...others, ...images];
	else delete next.uris;
	return next;
}

/** Saves the event over the member's own record under the same key, in the same calendar space.
 *  Only an event that is there for them, while the calendar is still for its members alone, and
 *  only with the permission to write their own events in groups. */
export async function putOwnMembersOnlyEvent(
	caller: CallerSession,
	groupDid: string,
	input: { rkey: string; record: Record<string, unknown> }
): Promise<{ uri: string; cid: string }> {
	if (!holdsMemberEventGrant(caller.scope, groupDid, caller.did))
		throw new OwnEventRefused('no-grant');
	const sent: Record<string, unknown> = { ...input.record, $type: GROUP_EVENT_COLLECTION };
	delete sent.media;
	// A space record is not validated by the host, and an event with no start is shown nowhere. Any
	// picture sent is dropped, since the record's own are kept, as they were written.
	if (typeof sent.startsAt !== 'string' || !v.safeParse(eventSchema, sent).ok)
		throw new OwnEventRefused('not-an-event');
	const unread = (e: unknown): never => {
		console.error(`[groups] a member's own event unread for a save: ${errorKind(e)}`);
		throw refusedFor(e);
	};
	const stored = await readOwnMembersOnlyEvent(caller, groupDid, input.rkey).catch(unread);
	// Saving keeps what is there; it never makes an event, which is posted where it is made.
	if (!stored) throw new OwnEventRefused('no-event');
	const calendar = await openCalendar(caller, groupDid).catch(unread);
	if (!calendar) throw new OwnEventRefused('no-event');
	const { reader, space, group } = calendar;
	// A record there says who may read it: past this, a change could publish what was kept for
	// members.
	const privacy = await readCalendarPrivacy(reader, groupDid, space);
	if (privacy === 'public') throw new OwnEventRefused('not-private');
	if (privacy !== 'private') throw new OwnEventRefused('unchecked');

	const record = keepingPictures(stored.value, sent);
	let saved: { cid: string };
	try {
		saved = await createSpaceRepo(caller).put(space, GROUP_EVENT_COLLECTION, input.rkey, record);
	} catch (e) {
		console.error(`[groups] a member's own event not saved: ${errorKind(e)}`);
		throw refusedFor(e);
	}
	// Their write is taken whether or not the index hears of it.
	await afterAccepted("a member's own event saved", () =>
		groupIndex(group.origin).changed({
			group: groupDid,
			space,
			repo: caller.did,
			delegation: ownDelegation(caller)
		})
	);
	return {
		uri: membersOnlyEventUri(groupDid, input.rkey, space, caller.did),
		cid: saved.cid
	};
}
