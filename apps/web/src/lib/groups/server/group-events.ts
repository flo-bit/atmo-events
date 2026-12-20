// A group's members-only events, written as the group into its calendar space at its group host,
// never into its public repo, so they never reach the public index or a public URL. They go in the group's
// calendar `self`, which atmo.garden shows too: turning them on uses it when the group has it, or
// else makes it, under the policy in ./calendar-policy.ts, which also says when atmo may use it,
// and which roles post there. The group's own records there are read
// and written with its session, as the package
// reads and writes an account's own records in spaces: no credential, and no MAC, since the host
// answering is the one that keeps them.
import { groupReader } from './group-reader';
import { afterAccepted, groupIndex } from './projection';
import * as v from '@atcute/lexicons/validations';
import { parsePublishedPolicy, type GroupAt, type GroupsError } from '@atmo-dev/groups';
import { type SpaceRecord, createSpaceRepo } from '@atmo-dev/groups/space';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { holdsGuestGrant } from '#lib/private-events/scopes.js';
import { mainSchema as eventSchema } from '../../../lexicon-types/types/community/lexicon/calendar/event';
import { CALENDAR_SPACE_TYPE, calendarSpaceUri, membersOnlyEventUri } from '../calendar';
import { GROUP_EVENT_COLLECTION, SELF_KEY } from '../ids';
import { onlyPictures } from '../pictures';
import { CALENDAR_POLICY, policyFit } from './calendar-policy';
import { readCalendarPrivacy, readPublishedPolicy, type CalendarPrivacy } from './calendar-read';
import type { GroupWriter } from './context';
import { groups } from './groups';
import { pinnedGroup } from './member-rsvp';
import { readRolesAsPerson } from './person';
import { errorKind, isGroupsError, isRefusal, isLinkBroken, isRoleRefused } from './xrpc';

const REFUSALS = {
	'not-an-event': 'That is not a valid event, so nothing was saved.',
	'not-a-picture':
		"A picture on this event can't be used here, so nothing was saved. Try another, or none.",
	'no-calendar-space':
		"Members-only events aren't turned on for this group, so the event was not saved.",
	'calendar-space-readable':
		"This group's calendar can be read by more than its members, so the members-only event was not saved.",
	'calendar-space-unchecked':
		"The group's calendar couldn't be checked, so the members-only event was not saved. Try again shortly.",
	'calendar-space-unusable':
		"This group's calendar wasn't set up for atmo to post members-only events to, so the event was not saved.",
	'calendar-space-not-granted':
		'This group already has a calendar for its members, but its settings let no role post events to it from atmo. An admin can allow it at the group host.',
	'calendar-space-public':
		"This group's calendar can be read by more than its members, so atmo won't use it for members-only events. Nothing was turned on.",
	'reserved-key': 'A members-only event cannot be saved under that key. Nothing was saved.'
} as const;

export type GroupEventRefusal = keyof typeof REFUSALS;

/** A write refused before it was sent, in words a page can show. */
export class GroupEventRefused extends Error {
	constructor(readonly reason: GroupEventRefusal) {
		super(REFUSALS[reason]);
		this.name = 'GroupEventRefused';
	}
}

/** The group's session as the package's client, reading at the host the link was approved at. */
export const groupClient = (writer: GroupWriter) =>
	groups().group({ did: writer.did, handle: writer.handle });

/** The group's own records in its spaces, through its session. */
const groupRepo = (writer: GroupWriter) =>
	createSpaceRepo({ did: writer.did, handle: writer.handle }, { context: 'group-session' });

/** The index is told of a write the host took, which stands whether or not it hears. */
const written = (writer: GroupWriter, space: string) =>
	afterAccepted('a members-only event written', () =>
		groupIndex(writer.origin).changed({ group: writer.did, space, repo: writer.did })
	);

/** A space the host says is not there. */
const isSpaceNotFound = (e: unknown) => isRefusal(e, 'space-not-found');

/** A refusal of the session's grant, or of the approving person's roles, for a space: the group
 *  host's `ScopeMissing`, `NotAuthorized` or `Forbidden`. */
const isNotGranted = (e: unknown): e is GroupsError =>
	isGroupsError(e) &&
	(e.kind === 'reauthorize' || e.kind === 'refused') &&
	e.reason === 'no-permission';

/** `ready` when members-only events can go in: the space is there and its policy, as the host keeps
 *  it, fits (./calendar-policy.ts). `unusable` for a private space whose policy does not, such as
 *  one made some other way. */
export type CalendarSpaceState = 'ready' | 'missing' | 'readable' | 'unusable' | 'unchecked';

export interface CalendarSpace {
	state: CalendarSpaceState;
	/** The roles whose grant in the policy lets a link post events as the group; empty unless
	 *  `ready`. */
	posters: string[];
	/** The calendar space checked. */
	space: string;
}

/** And whether the policy lets members read it, which a calendar must for atmo to use it. */
interface CheckedSpace extends CalendarSpace {
	membersRead: boolean;
}

const unread = (state: 'missing' | 'unchecked', space: string): CheckedSpace => ({
	state,
	posters: [],
	space,
	membersRead: false
});

/** Read as the group (`getSpacePolicy`, by the group host's own `com.atproto.space.getSpace`, which
 *  it serves a group's session as a PDS serves its account's). A refused or broken link throws, as
 *  any write would; an outage is `unchecked`. */
async function checkSpace(writer: GroupWriter, space: string): Promise<CheckedSpace> {
	let policy;
	try {
		policy = await groupClient(writer).getSpacePolicy(space);
	} catch (e) {
		if (isSpaceNotFound(e)) return unread('missing', space);
		if (isLinkBroken(e) || isRoleRefused(e)) throw e;
		console.error(`[groups] the calendar space could not be checked: ${errorKind(e)}`);
		return unread('unchecked', space);
	}
	return { ...policyFit(writer.did, space, policy), space };
}

const shown = ({ state, posters, space }: CheckedSpace): CalendarSpace => ({
	state,
	posters,
	space
});

/** The group's calendar space for members-only events, `self`, checked at the host. Nothing is
 *  made by looking. */
export async function readCalendarSpace(writer: GroupWriter): Promise<CalendarSpace> {
	return shown(await checkSpace(writer, calendarSpaceUri(writer.did)));
}

export async function calendarSpaceState(writer: GroupWriter): Promise<CalendarSpaceState> {
	return (await readCalendarSpace(writer)).state;
}

/** For a link approved before members-only events were on, which may not read the calendar: read
 *  with the person's own sign-in, at the group's host as pinned, as a member reads it. `ready` when
 *  the policy the host publishes there lets one of their roles post events there as the group, so
 *  approving the link again lets it post them too; `no-role` when it lets none, as for a role made
 *  after they were turned on. Null when it is not ready for them, or their roles could not be read.
 *  Throws when the calendar could not be read, as when it is not there or they may not read it. */
export async function membersOnlyOnApproval(
	caller: CallerSession,
	group: GroupAt
): Promise<'ready' | 'no-role' | null> {
	const space = calendarSpaceUri(group.did);
	const [published, roles] = await Promise.all([
		readPublishedPolicy(groupReader(caller, group), group.did, space),
		readRolesAsPerson(caller, group).catch((e) => {
			console.info(`[groups] the person's roles unread for the calendar: ${errorKind(e)}`);
			return null;
		})
	]);
	const policy = published && parsePublishedPolicy(published);
	const fit = policy ? policyFit(group.did, space, policy) : null;
	if (fit?.state !== 'ready' || !roles) return null;
	return roles.some((role) => fit.posters.includes(role)) ? 'ready' : 'no-role';
}

/** `membersOnlyOnApproval` for a page, for a person whose own sign-in holds what reading the
 *  calendar takes, at the group's host as pinned. Null for anyone else, and when it could not be
 *  read: a page then offers nothing it can't back. */
export async function calendarOnApproval(
	person: CallerSession | null,
	groupDid: string
): Promise<'ready' | 'no-role' | null> {
	if (!person || !holdsGuestGrant(person.scope)) return null;
	try {
		const pinned = await pinnedGroup(groupDid);
		return pinned ? await membersOnlyOnApproval(person, pinned) : null;
	} catch (e) {
		console.info(`[groups] the calendar unread for a link approved before it: ${errorKind(e)}`);
		return null;
	}
}

/** Turns members-only events on: with the group's calendar `self` when it has one, private, that
 *  its members read and some role may post events to as the group; or else with one made here,
 *  under that key, with `CALENDAR_POLICY`, where admins post. One its members read whose policy
 *  lets no role post is refused, and so is one anyone may read, or that members cannot read: each
 *  is left as it is. Never changes a policy, and never deletes a space. One already there is taken
 *  as made, so turning them on again finishes what stopped partway; this is refused unless it is
 *  then ready. */
export async function turnOnMembersOnly(writer: GroupWriter): Promise<CalendarSpace> {
	const own = calendarSpaceUri(writer.did);
	const found = await checkSpace(writer, own);
	if (found.state === 'ready') return shown(found);
	if (found.state === 'unchecked') throw new GroupEventRefused('calendar-space-unchecked');
	// A calendar anyone may read is one atmo would have to post into, since it cannot make another
	// under that key: members-only events never go into a public space, so nothing is turned on.
	if (found.state === 'readable') throw new GroupEventRefused('calendar-space-public');
	if (found.state === 'unusable') {
		throw new GroupEventRefused(
			found.membersRead ? 'calendar-space-not-granted' : 'calendar-space-unusable'
		);
	}
	try {
		await groupClient(writer).createSpace(CALENDAR_SPACE_TYPE, CALENDAR_POLICY, { key: SELF_KEY });
	} catch (e) {
		if (!isRefusal(e, 'already-exists')) throw e;
	}
	const made = await checkSpace(writer, own);
	if (made.state === 'readable') throw new GroupEventRefused('calendar-space-public');
	// One already there that members may not use, or one not seen since: nothing is on yet.
	if (made.state !== 'ready') throw new GroupEventRefused(SPACE_REFUSALS[made.state]);
	return shown(made);
}

const RESERVED_RKEY = 'self';

const SPACE_REFUSALS = {
	missing: 'no-calendar-space',
	readable: 'calendar-space-readable',
	unusable: 'calendar-space-unusable',
	unchecked: 'calendar-space-unchecked'
} as const;

/** Into the calendar space, never the public repo, and nothing to the index. A write into a space
 *  that was never made would succeed anyway, so each one checks the space first. The key comes
 *  from the page: a fresh TID for a new event, the event's own for an edit, so a public and a
 *  members-only event never share one. A key sent by hand writes only what its sender could post
 *  as the group anyway. */
export async function putMembersOnlyEvent(
	writer: GroupWriter,
	input: { rkey: string; record: Record<string, unknown> }
): Promise<{ uri: string; cid: string }> {
	// `self` is the key private events give the one event in a space of their own; a group event
	// under it would read there as someone's private event.
	if (input.rkey === RESERVED_RKEY) throw new GroupEventRefused('reserved-key');
	const record: Record<string, unknown> = { ...input.record, $type: GROUP_EVENT_COLLECTION };
	// A space record is not validated at all. A start, too, which every page needs: an event saved
	// without one would be in the calendar and shown nowhere, its edit page included.
	if (typeof record.startsAt !== 'string' || !v.safeParse(eventSchema, record).ok) {
		throw new GroupEventRefused('not-an-event');
	}
	// Only a picture atmo serves, to the members who read the calendar: it is uploaded to the group,
	// and only this record in the calendar space cites it, so the host gives it to no one else.
	if (!onlyPictures(record.media)) throw new GroupEventRefused('not-a-picture');
	const { state, space } = await readCalendarSpace(writer);
	if (state !== 'ready') throw new GroupEventRefused(SPACE_REFUSALS[state]);

	const { cid } = await groupRepo(writer).put(space, GROUP_EVENT_COLLECTION, input.rkey, record);
	await written(writer, space);
	return { uri: membersOnlyEventUri(writer.did, input.rkey, space), cid };
}

/** The host answers the same for an event already gone. Members' RSVPs to it stay in their own
 *  repos, answering nothing. */
export async function deleteMembersOnlyEvent(writer: GroupWriter, rkey: string): Promise<void> {
	const space = calendarSpaceUri(writer.did);
	await groupRepo(writer).delete(space, GROUP_EVENT_COLLECTION, rkey);
	await written(writer, space);
}

/** A members-only event as stored, read as the group, for its edit page; null when it is not
 *  there, or the host does not let the link read the space. */
export async function readMembersOnlyEventAsGroup(
	writer: GroupWriter,
	rkey: string
): Promise<SpaceRecord | null> {
	try {
		return await groupRepo(writer).get(calendarSpaceUri(writer.did), GROUP_EVENT_COLLECTION, rkey);
	} catch (e) {
		if (isNotGranted(e) || isSpaceNotFound(e)) return null;
		throw e;
	}
}

/** Whether the group's calendar is still for its members alone, read as the group, for a page that
 *  shows one of its events as members-only. `unknown`, never a throw, when it could not be read. */
export function calendarPrivacyAsGroup(writer: GroupWriter): Promise<CalendarPrivacy> {
	return readCalendarPrivacy(writer, writer.did, calendarSpaceUri(writer.did));
}
