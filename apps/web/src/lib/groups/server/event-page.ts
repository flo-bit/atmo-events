// A group's members-only event page, for both its addresses: `/groups/<group>/events/<key>` for
// the group's own event, `/groups/<group>/events/<author>/<key>` for one a member posted in the
// group's calendar from their own repo, as atmo.garden lets any member. Read with the member's own
// access, or, for the group's own only, as the group through a link that may post them. Every step
// before the read is the same at any address, so it says nothing about whether this event exists;
// a member's event is read only from a repo the calendar's authority lists as a writer there, and
// every refusal is the same 404. Nothing here reaches the index or a public URL.
import { error, redirect } from '@sveltejs/kit';
import { getProfileBlobUrl } from '#lib/contrail.js';
import { groupAccess } from '#lib/groups/permissions-asked.js';
import { callerSession } from '#lib/private-events/server/caller.js';
import { spacesServer } from '#lib/private-events/server/spaces-server.js';
import { holdsGuestGrant } from '#lib/private-events/scopes.js';
import { parseEventDescription } from '#lib/server/event-description.js';
import { isUngranted, membersOnlyEvent } from './calendar-read';
import { groupView, requireGroupWriter } from './context';
import { requireGroupsEnabled } from './enabled';
import { calendarPrivacyAsGroup, readMembersOnlyEventAsGroup } from './group-events';
import {
	holdsOwnAnswerTo,
	NO_ATTENDEES,
	pinnedGroup,
	readMembersOnlyEventPage,
	type MembersOnlyEventPage
} from './member-rsvp';
import { errorKind } from './xrpc';

/** Byte for byte, so someone kept out can't tell an event that exists from one that doesn't. */
export const EVENT_NOT_FOUND =
	'Event not found. If this is a members-only event, sign in as a member to see it.';

export interface EventPageRequest {
	/** `author` only at a member's event's address. */
	params: { actor: string; rkey: string; author?: string };
	locals: App.Locals;
	url: URL;
	setHeaders: (headers: Record<string, string>) => void;
}

export async function loadMembersOnlyEventPage({
	params,
	locals,
	url,
	setHeaders
}: EventPageRequest) {
	requireGroupsEnabled();
	setHeaders({ 'cache-control': 'no-store' });
	const person = locals.did ? await callerSession(locals.session ?? null) : null;
	const group = await groupView(params.actor, locals.did, person);
	// The group's own event has one address; this says nothing of whether it is there.
	if (params.author === group.did) {
		// The actor as the group page links it: it named this group, so it is a DID or a handle.
		redirect(308, `/groups/${params.actor}/events/${encodeURIComponent(params.rkey)}`);
	}
	const author = params.author ?? group.did;
	const own = author === group.did;
	const base = {
		pageTitle: 'Members-only event',
		group: { did: group.did, handle: group.handle, name: group.name }
	};
	if (!person) return { ...base, view: 'signed-out' as const };
	/** What every refusal is, except for someone with an RSVP of their own to this event on their own
	 *  server: they may take it back. That says nothing of the event or the group (no name, no
	 *  confirmation it exists): it is built from the address and their own record alone. */
	const notFound = async () => {
		if (await holdsOwnAnswerTo(person, group.did, params.rkey, author)) {
			return {
				pageTitle: 'Members-only event',
				view: 'take-back' as const,
				did: person.did,
				groupDid: group.did,
				rkey: params.rkey,
				author
			};
		}
		error(404, EVENT_NOT_FOUND);
	};

	const reads = group.member === true && holdsGuestGrant(person.scope);
	const asGroup = !reads && Boolean(group.linked?.can.membersOnly);
	if (!reads && !asGroup) {
		// A member, or someone who could not be told one, whose own sign-in lacks what reading takes.
		if (group.member === true || group.askAccess) {
			return {
				...base,
				view: 'grant' as const,
				did: person.did,
				access: groupAccess(url, person.did),
				spacesServer: spacesServer()
			};
		}
		return notFound();
	}

	let found: MembersOnlyEventPage | null = null;
	// Their own server refused what their sign-in grants, before any key was read.
	let ungranted = false;
	try {
		// Read at the group's host, as a host this site asks.
		const pinned = reads ? await pinnedGroup(group.did) : null;
		if (pinned) {
			found = await readMembersOnlyEventPage(person, pinned, params.rkey, author).catch((e) => {
				if (!isUngranted(e)) throw e;
				ungranted = true;
				return null;
			});
		}
		// A member the host does not let read it themselves, as one who holds only a role the
		// calendar's policy gives no `read`, may still hold a link that reads it: the group's own
		// events alone, since a member's records are read with a member's own access, never as the
		// group. No one else gets here.
		if (!found && own && group.linked?.can.membersOnly) {
			const writer = await requireGroupWriter(group.did, locals.did);
			const stored = await readMembersOnlyEventAsGroup(writer, params.rkey);
			const event = stored && membersOnlyEvent(group.did, stored);
			const privacy = event ? await calendarPrivacyAsGroup(writer) : 'unknown';
			// Members' answers are read with a member's own access, never as the group.
			found = event
				? {
						event,
						host: null,
						viewerStatus: null,
						viewerKey: null,
						privacy,
						attendees: NO_ATTENDEES,
						answersPartial: false
					}
				: null;
		}
	} catch (e) {
		console.error(`[groups] a members-only event unread for its page: ${errorKind(e)}`);
		error(503, 'This event could not be read right now. Try again shortly.');
	}
	if (!found && ungranted) {
		return {
			...base,
			view: 'grant' as const,
			did: person.did,
			access: groupAccess(url, person.did),
			spacesServer: spacesServer()
		};
	}
	if (!found) return notFound();

	const { event, host, viewerStatus, viewerKey, privacy, attendees, answersPartial } = found;
	return {
		...base,
		view: 'event' as const,
		pageTitle: event.name,
		// Answers are taken only while its calendar is for members alone: past that, the page shows
		// a member's own answer to take back, and offers no new one.
		eventData: privacy === 'private' ? event : { ...event, rsvpExpected: false },
		description: parseEventDescription(event),
		/** Who posted it: the group, or the member whose event it is. */
		actorDid: author,
		rkey: params.rkey,
		hostProfile: host
			? {
					did: author,
					handle: host.handle,
					displayName: host.value?.displayName,
					avatar: getProfileBlobUrl(author, host.value?.avatar)
				}
			: { did: group.did, handle: group.handle ?? undefined, displayName: group.name },
		// Who is going, for members; each answer sits in its member's own repo.
		attendees,
		answersPartial,
		viewerRsvpStatus: viewerStatus,
		/** Shown as members-only only while its calendar is, as read now. */
		calendarPrivacy: privacy,
		/** The key of their own answer, which atmo.garden may have chosen: a save keeps it. */
		viewerRsvpRkey: viewerKey,
		loggedIn: true,
		/** Their own sign-in may RSVP; a link's admin without it is told how. */
		canRsvp: holdsGuestGrant(person.scope),
		/** Only the group's own, through a link. A member's event is edited by its author, who the view
		 *  offers Edit itself (rsvp-adapter.ts): only they can write it. */
		canEdit: own && Boolean(group.linked?.can.membersOnly)
	};
}

export type MembersOnlyEventPageData = Awaited<ReturnType<typeof loadMembersOnlyEventPage>>;
