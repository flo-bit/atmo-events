// A member posting, or changing, an event of their own in the group's calendar, as atmo.garden lets
// any member: the record in their own repo in the calendar space, written with their own session,
// as an RSVP is (./member-rsvp.ts), never as the group and never through its link. Only the author
// can write their repo there, so an admin can moderate the event but not edit it. The record keeps its space
// and its key, so Garden shows the change. Reading it takes what viewing it takes: the host lets
// them read the calendar, and its authority lists them as a writer there.
import { mayWrite, parsePublishedPolicy } from '@atmo-dev/groups';
import { createSpaceRepo, type SpaceRecord } from '@atmo-dev/groups/space';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import * as v from '@atcute/lexicons/validations';
import { mainSchema as eventSchema } from '../../../lexicon-types/types/community/lexicon/calendar/event';
import { calendarSpaceUri, membersOnlyEventUri } from '../calendar';
import { GROUP_EVENT_COLLECTION } from '../ids';
import { onlyPictures, picturesOrAsStored } from '../pictures';
import { holdsMemberEventGrant } from '../scopes';
import {
	isKeptOut,
	isUngranted,
	readCalendarPrivacy,
	readPublishedPolicy,
	readWriters,
	writesThere
} from './calendar-read';
import { groupReader } from './group-reader';
import { pinnedGroup } from './member-rsvp';
import { readRolesAsPerson } from './person';
import { afterAccepted, groupIndex, ownDelegation } from './projection';
import { errorKind, isGroupsError, isLinkBroken, XrpcError } from './xrpc';

const REFUSALS = {
	'no-grant':
		"atmo doesn't have your permission to write your events in groups yet, so nothing was saved.",
	'no-calendar':
		"This group's members-only calendar isn't open to you, so nothing was posted. It may not be turned on, or your role may not let you post there.",
	'no-write':
		"Your role in this group doesn't let you post events of your own anymore, so nothing was posted. An admin can allow it at the group host.",
	'not-a-picture':
		"A picture on this event can't be used here, so nothing was saved. Try another, or none.",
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

/** What the editor sends, with the links to pictures the record already holds put back as they
 *  were: the editor takes none of them, and one posted from atmo.garden may carry some, which
 *  saving here must not take away. Its `media` is what the editor sends. */
function keepingPictures(stored: Record<string, unknown>, sent: Record<string, unknown>) {
	const next = { ...sent };
	const links = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
	const others = links(next.uris).filter((link) => !isEventImage(link));
	const images = links(stored.uris).filter(isEventImage);
	if (others.length + images.length > 0) next.uris = [...others, ...images];
	else delete next.uris;
	return next;
}

/** Saves the event over the member's own record under the same key, in the same calendar space.
 *  Only an event that is there for them, while the calendar is still for its members alone, and
 *  only with the permission to write their own events in groups. There for them means the host,
 *  asked just before the write, still lists them as a writer in the calendar, and the host takes
 *  a writer out once their roles or the calendar's policy stop them writing there: so unlike a
 *  post, a save needs no read of their roles. */
export async function putOwnMembersOnlyEvent(
	caller: CallerSession,
	groupDid: string,
	input: { rkey: string; record: Record<string, unknown> }
): Promise<{ uri: string; cid: string }> {
	if (!holdsMemberEventGrant(caller.scope, groupDid, caller.did))
		throw new OwnEventRefused('no-grant');
	const sent: Record<string, unknown> = { ...input.record, $type: GROUP_EVENT_COLLECTION };
	// A space record is not validated by the host, and an event with no start is shown nowhere.
	if (typeof sent.startsAt !== 'string' || !v.safeParse(eventSchema, sent).ok)
		throw new OwnEventRefused('not-an-event');
	const unread = (e: unknown): never => {
		console.error(`[groups] a member's own event unread for a save: ${errorKind(e)}`);
		throw refusedFor(e);
	};
	const stored = await readOwnMembersOnlyEvent(caller, groupDid, input.rkey).catch(unread);
	// Saving keeps what is there; it never makes an event, which is posted where it is made.
	if (!stored) throw new OwnEventRefused('no-event');
	if (!picturesOrAsStored(sent.media, stored.value.media))
		throw new OwnEventRefused('not-a-picture');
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

/** Whether a member may post an event of their own in the group's calendar now, as the page that
 *  offers it can tell and as a post checks right before it writes: `ready`; `not-private` when the
 *  calendar can be read by more than members; `no-write` when none of their roles is a writer
 *  there; `unavailable` when the calendar is not open to them (not turned on, or they are kept out)
 *  or could not be read. Nothing is written or asked of the host beyond reads. */
export type MemberPosting = 'ready' | 'not-private' | 'no-write' | 'unavailable';

/** `MemberPosting` in the calendar opened, by the policy its authority publishes there and their
 *  roles as the index holds them; throws when either could not be read. */
async function postingIn(
	caller: CallerSession,
	calendar: NonNullable<Awaited<ReturnType<typeof openCalendar>>>
): Promise<MemberPosting> {
	const { reader, space, group } = calendar;
	// Both at once, since neither needs the other and a post waits on both before its write; then
	// taken in this order, as if one after the other: the policy first, their roles only for a
	// calendar for members alone.
	const [published, roles] = await Promise.allSettled([
		readPublishedPolicy(reader, group.did, space),
		readRolesAsPerson(caller, group)
	]);
	if (published.status === 'rejected') throw published.reason;
	const policy = published.value ? parsePublishedPolicy(published.value) : null;
	if (!policy) return 'unavailable';
	if (policy.publicRead) return 'not-private';
	if (roles.status === 'rejected') throw roles.reason;
	if (!roles.value) return 'unavailable';
	return mayWrite(policy, roles.value) ? 'ready' : 'no-write';
}

export async function readMemberPosting(
	caller: CallerSession,
	groupDid: string
): Promise<MemberPosting> {
	try {
		const calendar = await openCalendar(caller, groupDid);
		if (!calendar) return 'unavailable';
		return await postingIn(caller, calendar);
	} catch (e) {
		if (isKeptOut(e)) return 'unavailable';
		console.info(`[groups] a member's posting unchecked: ${errorKind(e)}`);
		return 'unavailable';
	}
}

/** Posts the event as the member's own record in the group's calendar, under `rkey`, in the same
 *  space and way as an edit saves it, with their own session: never as the group. The member needs
 *  the permission to write their own events in groups, and right before the write the calendar
 *  must still be for members alone and a role of theirs a writer there, as `readMemberPosting`
 *  tells the page. Nothing else would stop it: their own server takes the record whatever their
 *  roles, and the host leaves a writer it does not allow out of the calendar, so the group would
 *  never see an event the page called posted. Saving again under the same key, as a retry after a
 *  lost answer does, writes over their own record only. */
export async function postOwnMembersOnlyEvent(
	caller: CallerSession,
	groupDid: string,
	input: { rkey: string; record: Record<string, unknown> }
): Promise<{ uri: string; cid: string }> {
	if (!holdsMemberEventGrant(caller.scope, groupDid, caller.did))
		throw new OwnEventRefused('no-grant');
	// `self` is the key a private event has in a space of its own.
	if (input.rkey === 'self') throw new OwnEventRefused('not-an-event');
	const sent: Record<string, unknown> = { ...input.record, $type: GROUP_EVENT_COLLECTION };
	if (typeof sent.startsAt !== 'string' || !v.safeParse(eventSchema, sent).ok)
		throw new OwnEventRefused('not-an-event');
	if (!onlyPictures(sent.media)) throw new OwnEventRefused('not-a-picture');
	const calendar = await openCalendar(caller, groupDid).catch((e) => {
		console.error(`[groups] a member's own event not posted, calendar unopened: ${errorKind(e)}`);
		throw refusedFor(e);
	});
	if (!calendar) throw new OwnEventRefused('no-calendar');
	const { space, group } = calendar;
	const posting = await postingIn(caller, calendar).catch((e): never => {
		if (isKeptOut(e)) throw new OwnEventRefused('no-calendar');
		console.error(`[groups] a member's own event not posted, posting unchecked: ${errorKind(e)}`);
		const refused = refusedFor(e);
		throw refused.reason === 'no-grant' ? refused : new OwnEventRefused('unchecked');
	});
	if (posting === 'not-private') throw new OwnEventRefused('not-private');
	if (posting === 'no-write') throw new OwnEventRefused('no-write');
	if (posting !== 'ready') throw new OwnEventRefused('no-calendar');

	let saved: { cid: string };
	try {
		saved = await createSpaceRepo(caller).put(space, GROUP_EVENT_COLLECTION, input.rkey, sent);
	} catch (e) {
		console.error(`[groups] a member's own event not posted: ${errorKind(e)}`);
		throw refusedFor(e);
	}
	await afterAccepted("a member's own event posted", () =>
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
