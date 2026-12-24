import { env } from 'cloudflare:workers';
import type { ActorIdentifier } from '@atcute/lexicons';
import { getServerClient } from '#lib/contrail/index.js';
import { EMPTY_ONGOING, ongoingQuery } from '#lib/contrail/ongoing.js';
import {
	flattenEventRecords,
	listAuthoredEventsFromContrail,
	type FlatEventRecord
} from '#lib/contrail.js';
import { hasEnded } from '#lib/past-events.js';
import { getProfileCounts } from '#lib/server/profile-counts.js';
import { readsOfThisRequest } from '#lib/groups/server/request-reads.js';
import { holdsJoin } from '#lib/groups/scopes.js';
import { groupAccess } from '#lib/groups/permissions-asked.js';
import {
	isUngranted,
	listMembersOnlyEvents,
	MEMBERS_ONLY_LIST_LIMIT,
	upcoming,
	type CalendarPrivacy,
	type MembersOnlyList
} from '#lib/groups/server/calendar-read.js';
import {
	groupView,
	requireGroupWriter,
	type GroupView,
	type LinkedGroup
} from '#lib/groups/server/context.js';
import type { GroupAbilities } from '#lib/groups/scopes.js';
import { requireGroupsEnabled } from '#lib/groups/server/enabled.js';
import {
	calendarOnApproval,
	readCalendarSpace,
	type CalendarSpaceState
} from '#lib/groups/server/group-events.js';
import { pinnedGroup } from '#lib/groups/server/member-rsvp.js';
import { readRolesAsPerson } from '#lib/groups/server/person.js';
import { callerSession, type CallerSession } from '#lib/private-events/server/caller.js';
import { spacesServer } from '#lib/private-events/server/spaces-server.js';
import { holdsGuestGrant } from '#lib/private-events/scopes.js';
import { indexedNames } from '#lib/private-events/server/people.js';
import { errorKind } from '#lib/groups/server/xrpc.js';

/** Back from the group host with nothing new approved, to someone whose link still works, which the
 *  group host left as it was. */
const UNCHANGED_NOTICES = {
	'not-approved':
		"Posting for this group wasn't approved again at the group host. What you had approved before is unchanged.",
	unreachable: "The group host couldn't be reached, so nothing changed. Try again shortly."
} as const;

/** Back from asking to post as the group, to someone signed in with no working link. */
const NOT_POSTING_NOTICES = {
	declined: "Posting for this group wasn't approved at the group host, so nothing changed.",
	unreachable: "The group host couldn't be reached, so nothing changed. Try again shortly.",
	'no-posting':
		"Your role in this group doesn't include posting events. An admin can change that at the group host; then try again here."
} as const;

/** Back from approving at the group host, worded from what the link may do: a link is kept only
 *  when it lets atmo post, public or members-only, or turn members-only events on. */
const linkedNotice = (can: GroupAbilities) =>
	can.post || can.membersOnly
		? 'Approved. You can now post its events here.'
		: "Approved, but your role in this group doesn't include posting events. An admin can change that at the group host.";

/** After a link, only to the person who holds it and only while it works, worded from what it
 *  may do; to anyone else signed in, only what asking to post can come back with. A made-up
 *  `?link=` is no notice. */
function linkNotice(
	link: string | null,
	linked: LinkedGroup | null,
	signedIn: boolean
): string | null {
	if (!link) return null;
	if (!linked) {
		// A link that no longer works leaves nothing approved before: a refusal is just declined.
		const notice = link === 'not-approved' ? 'declined' : link;
		return signedIn && Object.hasOwn(NOT_POSTING_NOTICES, notice)
			? NOT_POSTING_NOTICES[notice as keyof typeof NOT_POSTING_NOTICES]
			: null;
	}
	// A working link is unchanged by a refusal, whatever the approval was started for.
	const notice = link === 'declined' ? 'not-approved' : link;
	if (Object.hasOwn(UNCHANGED_NOTICES, notice)) {
		return UNCHANGED_NOTICES[notice as keyof typeof UNCHANGED_NOTICES];
	}
	return link === 'linked' ? linkedNotice(linked.can) : null;
}

/** Members-only events are on, and the link may post them. */
const membersOnlyOn = (linked: LinkedGroup | null, calendar: CalendarSetup | null) =>
	calendar === 'ready' && Boolean(linked?.can.membersOnly);

/** Back from the group host with members-only events on: shown as done, not as a hint. */
const membersOnlyDone = (
	link: string | null,
	linked: LinkedGroup | null,
	calendar: CalendarSetup | null
) => link === 'linked' && membersOnlyOn(linked, calendar);

/** Back from the group host to someone whose link may turn members-only events on or post them, or
 *  could post them once approved again, worded from where that stands now: on, or still waiting for
 *  the host's approval of the calendar, the calendar being made already. Null otherwise, for the
 *  link's own notice. */
function membersOnlyNotice(
	link: string | null,
	linked: LinkedGroup | null,
	calendar: CalendarSetup | null,
	groupName: string
): string | null {
	if (!link || !linked || !calendar) return null;
	const on = membersOnlyOn(linked, calendar);
	if (link === 'linked') {
		if (on) return `Done. Members-only events are on for ${groupName}.`;
		// One whose role can't post there and who can't turn them on gets the link's own notice.
		return calendar === 'ready' || (calendar === 'no-role' && linked.can.turnOnMembersOnly)
			? "Approved, but the group host didn't let atmo post to the members' calendar, so members-only events aren't on yet."
			: null;
	}
	if (on || calendar !== 'ready') return null;
	if (link === 'not-approved') {
		return "Members-only events aren't on yet: the group host wasn't approved.";
	}
	if (link === 'unreachable') {
		return "Members-only events aren't on yet: the group host couldn't be reached. Try again shortly.";
	}
	return null;
}

/** `unread` says why `events` is empty when they could not be read; `stoppedAt`, the limit the list
 *  stopped at with more to read, so an upcoming event may be missing. */
interface MembersOnlySlice {
	/** The group's own and those members posted there, each by its author (`did`). */
	events: FlatEventRecord[];
	unread: boolean;
	stoppedAt: number | null;
	/** Events members posted may be missing: not every member's could be read. */
	membersPartial: boolean;
	/** Who posted each member's event, by their DID: their public name or handle as atmo's index
	 *  already holds it, or null where it holds neither. */
	postedBy: Record<string, string | null>;
	/** Whether their calendar is still for members alone, as read with them. */
	privacy: CalendarPrivacy;
}

/** The members who posted `events`, named from atmo's index alone: no request, and nothing told. */
async function postedBy(
	groupDid: string,
	events: FlatEventRecord[]
): Promise<Record<string, string | null>> {
	const authors = [...new Set(events.map((event) => event.did))].filter((did) => did !== groupDid);
	const names = await indexedNames(authors);
	return Object.fromEntries(
		authors.map((did) => [did, names.get(did)?.displayName ?? names.get(did)?.handle ?? null])
	);
}

/** The group's members-only events, for a member whose own sign-in may read them, or else through
 *  a link that may post them. Null for anyone else, so the page is the same whether the group has
 *  any or not; and null when the host lets neither read the calendar space, or it is not there. */
async function membersOnlySlice(
	group: GroupView,
	person: CallerSession | null,
	checks: (() => Promise<boolean>)[]
): Promise<MembersOnlySlice | 'ungranted' | null> {
	const own = person && group.member === true && holdsGuestGrant(person.scope) ? person : null;
	const link = !own && group.linked?.can.membersOnly && person ? person.did : null;
	if (!own && !link) return null;
	try {
		/** Through the person's link, as the group, at the host the link was approved at. */
		const asGroup = async (did: string) => {
			const writer = await requireGroupWriter(group.did, did);
			return listMembersOnlyEvents(writer, { did: group.did, origin: writer.origin });
		};
		let list: MembersOnlyList | 'ungranted' | null;
		if (own) {
			// At the group's host, as a host this site asks.
			const pinned = await pinnedGroup(group.did);
			list = !pinned
				? null
				: await listMembersOnlyEvents(own, pinned).catch((e) => {
						// Their own server's refusal of what their sign-in grants, not the group's of them.
						if (isUngranted(e)) return 'ungranted' as const;
						throw e;
					});
		} else list = await asGroup(link!);
		// A member the host does not let read it themselves, as one who holds only a role the
		// calendar's policy gives no `read`, may still hold a link that reads it.
		// Its failure leaves what their own read said, which a page shows as it would without one.
		if ((!list || list === 'ungranted') && own && group.linked?.can.membersOnly) {
			try {
				list = (await asGroup(own.did)) ?? list;
			} catch (e) {
				console.info(
					`[groups] members-only events unread through a member's link: ${errorKind(e)}`
				);
			}
		}
		if (!list || list === 'ungranted') return list || null;
		if (list.still) checks.push(list.still);
		const stoppedAt = list.cutOff ? MEMBERS_ONLY_LIST_LIMIT : null;
		const events = upcoming(list.events);
		return {
			events,
			unread: false,
			stoppedAt,
			membersPartial: list.membersPartial,
			postedBy: await postedBy(group.did, events),
			privacy: list.privacy
		};
	} catch (e) {
		console.error(`[groups] members-only events unread for a group page: ${errorKind(e)}`);
		return {
			events: [],
			unread: true,
			stoppedAt: null,
			membersPartial: false,
			postedBy: {},
			privacy: 'unknown'
		};
	}
}

/** Whether every read behind the page's members-only events still holds. A check that fails
 *  counts as a no. */
async function stillReadable(checks: (() => Promise<boolean>)[]): Promise<boolean> {
	try {
		return (await Promise.all(checks.map((check) => check()))).every(Boolean);
	} catch (e) {
		console.error(`[groups] members-only events not confirmed for a group page: ${errorKind(e)}`);
		return false;
	}
}

/** As many of each kind of event as a person's profile shows of theirs. */
const PREVIEW_LIMIT = 6;

/** The group's public events, read as a person's profile reads theirs: those under way, those
 *  coming and those past, a few of each, and how many it has made. */
async function hostedEvents(actor: ActorIdentifier) {
	// The three event lists read the same things in the same turns: each turn is one query.
	const client = getServerClient(env.DB, { shareReads: true });
	const now = new Date().toISOString();
	const authored = (order: 'asc' | 'desc') =>
		listAuthoredEventsFromContrail(client, {
			hydrateRsvps: 5,
			profiles: true,
			sort: 'startsAt',
			order,
			...(order === 'asc' ? { startsAtMin: now } : { startsAtMax: now }),
			actor,
			limit: PREVIEW_LIMIT + 1
		});
	const [upcomingResponse, pastResponse, ongoing] = await Promise.all([
		authored('asc'),
		authored('desc'),
		// An optional section, so a failure is an empty one, never a failed page.
		ongoingQuery(client, { actor }).catch(() => EMPTY_ONGOING)
	]);
	const upcoming = upcomingResponse ? flattenEventRecords(upcomingResponse.records) : [];
	const past = (pastResponse ? flattenEventRecords(pastResponse.records) : []).filter((e) =>
		hasEnded(e, now)
	);
	return {
		ongoingEvents: ongoing.events.slice(0, PREVIEW_LIMIT),
		ongoingTotal: ongoing.total,
		ongoingTotalIsFloor: ongoing.totalIsFloor,
		upcomingEvents: upcoming.slice(0, PREVIEW_LIMIT),
		hasMoreUpcoming: upcoming.length > PREVIEW_LIMIT,
		pastEvents: past.slice(0, PREVIEW_LIMIT),
		hasMorePast: past.length > PREVIEW_LIMIT
	};
}

/** `no-role`: the calendar is ready, but the person's roles have no grant in its policy that posts
 *  there, so approving their link again would not let it. */
type CalendarSetup = CalendarSpaceState | 'no-role';

/** Whether members-only events are on, for a link that may turn them on or post them, or whose
 *  member could post them once it is approved again; null for any other caller, and for a link the
 *  host refuses now. */
async function calendarState(
	group: GroupView,
	callerDid: string | null,
	person: CallerSession | null
): Promise<CalendarSetup | null> {
	const can = group.linked?.can;
	if (!can) return null;
	if (!(can.turnOnMembersOnly || can.membersOnly)) {
		// Approved before members-only events were on: whether approving again would let it post them.
		return group.member === true ? calendarOnApproval(person, group.did) : null;
	}
	let space;
	let writer;
	try {
		writer = await requireGroupWriter(group.did, callerDid);
		space = await readCalendarSpace(writer);
	} catch (e) {
		console.warn(`[groups] the calendar space was not checked for a link: ${errorKind(e)}`);
		return null;
	}
	if (space.state !== 'ready' || can.membersOnly || !person) return space.state;
	// Read at the host the link was approved at, the group's host still.
	const at = { did: group.did, origin: writer.origin };
	const roles = await readRolesAsPerson(person, at).catch((e) => {
		console.info(`[groups] roles unread for the calendar's setup: ${errorKind(e)}`);
		return null;
	});
	return roles && !roles.some((role) => space.posters.includes(role)) ? 'no-role' : 'ready';
}

export async function load({ params, locals, url, setHeaders }) {
	requireGroupsEnabled();
	// What's on it depends on who's asking.
	setHeaders({ 'cache-control': 'no-store' });
	const person = locals.did ? await callerSession(locals.session ?? null) : null;
	const group = await groupView(params.actor, locals.did, person);
	/** A member whose own sign-in can't open members-only events. */
	const needsGuest = group.member === true && person !== null && !holdsGuestGrant(person.scope);
	const checks: (() => Promise<boolean>)[] = [];
	const [events, eventCounts, read, calendar] = await Promise.all([
		hostedEvents(group.did as ActorIdentifier),
		getProfileCounts(readsOfThisRequest(env.DB), group.did),
		membersOnlySlice(group, person, checks),
		calendarState(group, locals.did, person)
	]);
	// Names and the page's other reads were awaited since the list was read: a member removed
	// meanwhile, or one whose read can no longer be confirmed, is shown none of it.
	const slice = (await stillReadable(checks)) ? read : null;
	// Or one whose own server refused what their sign-in grants.
	const forMembersOnly = needsGuest || slice === 'ungranted';
	// With no calendar made, there is nothing to say of one: not that it is empty, nor unchecked.
	const noCalendar = calendar === 'missing' && slice !== 'ungranted' && !slice?.events.length;
	const membersOnly = slice === 'ungranted' || noCalendar ? null : slice;
	const access =
		(group.askAccess || forMembersOnly) && person ? groupAccess(url, person.did) : null;
	const link = url.searchParams.get('link');
	const notice =
		membersOnlyNotice(link, group.linked, calendar, group.name) ??
		linkNotice(link, group.linked, Boolean(locals.did));
	return {
		pageTitle: group.name,
		pageDescription: group.description ?? `Events from ${group.name}.`,
		group,
		...events,
		/** How many public events it has made, as a profile counts a person's. */
		eventsCreated: eventCounts?.created ?? null,
		/** Members-only events, only for someone who may see them. */
		membersOnly,
		/** Whether members-only events are on, for a link that may turn them on or post them. */
		calendar,
		signedIn: Boolean(locals.did),
		you: locals.did,
		/** Their sign-in lacks some of what joining asks for, as one granted before it was all asked
		 *  may: a join goes to their server for it first. */
		joinAsks: person !== null && !holdsJoin(person.scope),
		/** What the person's own sign-in needs before they can join or see the group as a member. */
		access,
		/** The ask is for members-only events: they are a member already. */
		accessForMembersOnly: forMembersOnly,
		spacesServer: access === 'refused' ? spacesServer() : null,
		notice,
		/** The notice says their role doesn't include posting events: posting is offered again. */
		noPosting: notice === NOT_POSTING_NOTICES['no-posting'],
		/** The notice says something just finished, and is shown as done. */
		noticeDone: membersOnlyDone(link, group.linked, calendar)
	};
}
