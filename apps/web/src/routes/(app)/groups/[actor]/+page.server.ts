import { env } from 'cloudflare:workers';
import type { ActorIdentifier } from '@atcute/lexicons';
import { getServerClient } from '#lib/contrail/index.js';
import { EMPTY_ONGOING, ongoingQuery } from '#lib/contrail/ongoing.js';
import { flattenEventRecords, listAuthoredEventsFromContrail } from '#lib/contrail.js';
import { hasEnded } from '#lib/past-events.js';
import { getProfileCounts } from '#lib/server/profile-counts.js';
import { groupAccess } from '#lib/groups/permissions-asked.js';
import { groupView, type LinkedGroup } from '#lib/groups/server/context.js';
import { requireGroupsEnabled } from '#lib/groups/server/enabled.js';
import { callerSession } from '#lib/private-events/server/caller.js';
import { spacesServer } from '#lib/private-events/server/spaces-server.js';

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

/** Back from approving at the group host. A link is kept only when it lets atmo post. */
const LINKED_NOTICE = 'Approved. You can now post its events here.';

/** After a link, only to the person who holds it and only while it works; to anyone else signed
 *  in, only what asking to post can come back with. A made-up `?link=` is no notice. */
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
	return link === 'linked' ? LINKED_NOTICE : null;
}

/** As many of each kind of event as a person's profile shows of theirs. */
const PREVIEW_LIMIT = 6;

/** The group's public events, read as a person's profile reads theirs: those under way, those
 *  coming and those past, a few of each, and how many it has made. */
async function hostedEvents(actor: ActorIdentifier) {
	const client = getServerClient(env.DB);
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

export async function load({ params, locals, url, setHeaders }) {
	requireGroupsEnabled();
	// What's on it depends on who's asking.
	setHeaders({ 'cache-control': 'no-store' });
	const person = locals.did ? await callerSession(locals.session ?? null) : null;
	const group = await groupView(params.actor, locals.did, person);
	const access = group.askAccess && person ? groupAccess(url, person.did) : null;
	const [events, eventCounts] = await Promise.all([
		hostedEvents(group.did as ActorIdentifier),
		getProfileCounts(env.DB, group.did)
	]);
	// A link just dropped for the person's role says why, as one that couldn't post when approved.
	const notice = group.roleRefused
		? NOT_POSTING_NOTICES['no-posting']
		: linkNotice(url.searchParams.get('link'), group.linked, Boolean(locals.did));
	return {
		pageTitle: group.name,
		pageDescription: group.description ?? `Events from ${group.name}.`,
		group,
		...events,
		/** How many public events it has made, as a profile counts a person's. */
		eventsCreated: eventCounts?.created ?? null,
		signedIn: Boolean(locals.did),
		you: locals.did,
		/** What the person's own sign-in needs before they can join or see the group as a member. */
		access,
		spacesServer: access === 'refused' ? spacesServer() : null,
		notice,
		/** The notice says their role doesn't include posting events: posting is offered again. */
		noPosting: notice === NOT_POSTING_NOTICES['no-posting']
	};
}
