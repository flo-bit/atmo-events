// A group's members-only events, written as the group into its calendar space at its group host,
// never into its public repo, so they never reach the index or a public URL. They go in the group's
// calendar `self`, which atmo.garden shows too: turning them on uses it when the group has it, or
// else makes it, under the policy in ./calendar-policy.ts, which also says when atmo may use it,
// and which of the group's roles may post there. The group's own records there are read
// and written with its session, as the package
// reads and writes an account's own records in spaces: no credential, and no MAC, since the host
// answering is the one that keeps them.
import * as v from '@atcute/lexicons/validations';
import {
	isGroupsError,
	isRefusal,
	parsePublishedPolicy,
	type GroupRole,
	type GroupsError,
	type SpaceRecord
} from '@atmo-dev/groups';
import { createSpaceRepo } from '@atmo-dev/groups/space';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { holdsGuestGrant } from '#lib/private-events/scopes.js';
import { mainSchema as eventSchema } from '../../../lexicon-types/types/community/lexicon/calendar/event';
import { CALENDAR_SPACE_TYPE, calendarSpaceUri, membersOnlyEventUri } from '../calendar';
import { GROUP_EVENT_COLLECTION, SELF_KEY } from '../ids';
import { calendarPolicy, policyFitByDefaults, postingRolesOf } from './calendar-policy';
import { readCalendarPrivacy, readPublishedPolicy, type CalendarPrivacy } from './calendar-read';
import type { GroupWriter } from './context';
import { groups } from './groups';
import { personAt } from './host';
import { pinnedGroup } from './member-rsvp';
import {
	defaultRolesAsPerson,
	isPermissionRefusal,
	readRolesAsPerson,
	type PinnedGroup
} from './person';
import { errorKind, isLinkBroken, isRecordNotFound, isRoleRefused, xrpc } from './xrpc';

const REFUSALS = {
	'not-an-event': 'That is not a valid event, so nothing was saved.',
	'has-image': 'A members-only event takes no image, so nothing was saved.',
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
	moved: 'This event is public, and a public event stays public. Nothing was saved.',
	'members-only':
		'This event is members-only, and a members-only event stays members-only. Nothing was saved.',
	'key-unchecked':
		"The group's calendar couldn't be checked for this event, so it was not saved. Try again shortly.",
	'reserved-key': 'A members-only event cannot be saved under that key. Nothing was saved.',
	'roles-unchecked':
		"The group's roles couldn't be read, so members-only events weren't turned on. Try again shortly."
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
const groupClient = (writer: GroupWriter) =>
	groups().group({ did: writer.did, handle: writer.handle }, { origin: writer.origin });

/** The group's own records in its spaces, through its session. */
const groupRepo = (writer: GroupWriter) =>
	createSpaceRepo({ did: writer.did, handle: writer.handle }, { context: 'group-session' });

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
	return {
		...(await policyFitByDefaults(writer.did, space, policy, () => defaultRoles(writer))),
		space
	};
}

/** The group's roles, read as the group from its members space; none when the link may not read
 *  them, or they could not be read. */
async function groupRoles(writer: GroupWriter): Promise<GroupRole[]> {
	try {
		return await groupClient(writer).listRoles();
	} catch (e) {
		console.info(`[groups] the group's roles unread for its calendar: ${errorKind(e)}`);
		return [];
	}
}

/** The group's roles, for the policy of a calendar made here, which atmo never changes after: none
 *  only when the link may not read them or the host keeps it out, so the calendar is made for
 *  admins alone; a broken link throws as any write would; any other failure throws
 *  `roles-unchecked`, and nothing is made, so an outage never leaves the group's posting roles out
 *  for good. */
async function rolesForPolicy(writer: GroupWriter): Promise<GroupRole[]> {
	try {
		return await groupClient(writer).listRoles();
	} catch (e) {
		if (isLinkBroken(e)) throw e;
		if (
			isPermissionRefusal(e) ||
			isRefusal(e, 'no-permission') ||
			isRefusal(e, 'space-not-found')
		) {
			console.info(`[groups] the group's roles not readable for its calendar: ${errorKind(e)}`);
			return [];
		}
		console.error(`[groups] the group's roles unread for its calendar: ${errorKind(e)}`);
		throw new GroupEventRefused('roles-unchecked');
	}
}

/** The group's roles marked `default`. */
async function defaultRoles(writer: GroupWriter): Promise<string[]> {
	return (await groupRoles(writer)).filter((role) => role.default).map((role) => role.id);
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
	group: PinnedGroup
): Promise<'ready' | 'no-role' | null> {
	const space = calendarSpaceUri(group.did);
	const [published, roles] = await Promise.all([
		readPublishedPolicy(personAt(caller).reader(group), group.did, space),
		readRolesAsPerson(caller, group).catch((e) => {
			console.info(`[groups] the person's roles unread for the calendar: ${errorKind(e)}`);
			return null;
		})
	]);
	const policy = published && parsePublishedPolicy(published);
	const fit = policy
		? await policyFitByDefaults(group.did, space, policy, () => defaultRolesAsPerson(caller, group))
		: null;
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
 *  under that key. One its members read whose policy lets no role post is refused, and so is one
 *  anyone may read, or that members cannot read: each is left as it is. Never changes a policy,
 *  and never deletes a space: one made here lets `admin`, and each role then able to post the
 *  group's public events, post there; a role made later is not added. One already there is taken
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
	// The roles that may post the group's public events may post its members-only ones too. Not
	// readable by the link, the space is made for admins alone; not read for another reason, nothing
	// is made.
	const policy = calendarPolicy(postingRolesOf(await rolesForPolicy(writer)));
	try {
		await groupClient(writer).createSpace(CALENDAR_SPACE_TYPE, policy, { key: SELF_KEY });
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

/** Whether the group's public repo has an event under `rkey`: one there stays there, since a put
 *  into the space would only copy it. */
async function isPublic(writer: GroupWriter, rkey: string): Promise<boolean> {
	try {
		await xrpc(writer.handle, 'com.atproto.repo.getRecord', {
			query: { repo: writer.did, collection: GROUP_EVENT_COLLECTION, rkey }
		});
		return true;
	} catch (e) {
		if (isRecordNotFound(e)) return false;
		if (isLinkBroken(e) || isRoleRefused(e)) throw e;
		console.error(`[groups] a members-only event's key could not be checked: ${errorKind(e)}`);
		throw new GroupEventRefused('calendar-space-unchecked');
	}
}

/** Into the calendar space, never the public repo, and nothing to the index. A write into a space
 *  that was never made would succeed anyway, so each one checks the space first. */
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
	// A blob is public wherever its record is.
	if (Array.isArray(record.media) ? record.media.length > 0 : record.media !== undefined) {
		throw new GroupEventRefused('has-image');
	}
	const { state, space } = await readCalendarSpace(writer);
	if (state !== 'ready') throw new GroupEventRefused(SPACE_REFUSALS[state]);
	if (await isPublic(writer, input.rkey)) throw new GroupEventRefused('moved');

	const { cid } = await groupRepo(writer).put(space, GROUP_EVENT_COLLECTION, input.rkey, record);
	return { uri: membersOnlyEventUri(writer.did, input.rkey, space), cid };
}

/** Before a public save: refused when the calendar space already has a members-only event under
 *  `rkey`, which stays members-only, so no public copy is made under its key. A group with no
 *  calendar space has none to find. A link the host refuses the read for goes ahead, whatever the
 *  refusal: it could not have opened a members-only event to save it as public. Fails closed in an
 *  outage, which says to try again. */
export async function refuseMembersOnlyKey(writer: GroupWriter, rkey: string): Promise<void> {
	let found: SpaceRecord | null;
	try {
		found = await groupRepo(writer).get(calendarSpaceUri(writer.did), GROUP_EVENT_COLLECTION, rkey);
	} catch (e) {
		if (isSpaceNotFound(e) || isNotGranted(e)) return;
		if (isLinkBroken(e)) throw e;
		if (isGroupsError(e, 'refused')) return;
		console.error(`[groups] a public event's key could not be checked: ${errorKind(e)}`);
		throw new GroupEventRefused('key-unchecked');
	}
	if (found) throw new GroupEventRefused('members-only');
}

/** The host answers the same for an event already gone. Members' RSVPs to it stay in their own
 *  repos, answering nothing. */
export async function deleteMembersOnlyEvent(writer: GroupWriter, rkey: string): Promise<void> {
	await groupRepo(writer).delete(calendarSpaceUri(writer.did), GROUP_EVENT_COLLECTION, rkey);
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
