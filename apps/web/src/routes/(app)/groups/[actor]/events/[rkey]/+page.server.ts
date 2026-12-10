import { error } from '@sveltejs/kit';
import { groupAccess } from '#lib/groups/permissions-asked.js';
import { isUngranted, membersOnlyEvent } from '#lib/groups/server/calendar-read.js';
import { groupView, requireGroupWriter } from '#lib/groups/server/context.js';
import { requireGroupsEnabled } from '#lib/groups/server/enabled.js';
import {
	calendarPrivacyAsGroup,
	readMembersOnlyEventAsGroup
} from '#lib/groups/server/group-events.js';
import {
	NO_ATTENDEES,
	pinnedGroup,
	readMembersOnlyEventPage,
	type MembersOnlyEventPage
} from '#lib/groups/server/member-rsvp.js';
import { callerSession } from '#lib/private-events/server/caller.js';
import { spacesServer } from '#lib/private-events/server/spaces-server.js';
import { holdsGuestGrant } from '#lib/private-events/scopes.js';
import { parseEventDescription } from '#lib/server/event-description.js';
import { errorKind } from '#lib/groups/server/xrpc.js';

/** Byte for byte, so someone kept out can't tell an event that exists from one that doesn't. */
const EVENT_NOT_FOUND =
	'Event not found. If this is a members-only event, sign in as a member to see it.';

// A group's members-only event, read with the member's own access, or as the group through a link
// that may post them. Every step before the read is the same at any key, so it says nothing about
// whether this event exists; nothing here reaches the index or a public URL.
export async function load({ params, locals, url, setHeaders }) {
	requireGroupsEnabled();
	setHeaders({ 'cache-control': 'no-store' });
	const person = locals.did ? await callerSession(locals.session ?? null) : null;
	const group = await groupView(params.actor, locals.did, person);
	const base = {
		pageTitle: 'Members-only event',
		group: { did: group.did, handle: group.handle, name: group.name }
	};
	if (!person) return { ...base, view: 'signed-out' as const };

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
		error(404, EVENT_NOT_FOUND);
	}

	let found: MembersOnlyEventPage | null = null;
	// Their own server refused what their sign-in grants, before any key was read.
	let ungranted = false;
	try {
		// Read at the group's host, as a host this site asks.
		const pinned = reads ? await pinnedGroup(group.did) : null;
		if (pinned) {
			found = await readMembersOnlyEventPage(person, pinned, params.rkey).catch((e) => {
				if (!isUngranted(e)) throw e;
				ungranted = true;
				return null;
			});
		}
		// A member the host does not let read it themselves, as one who holds only a role the
		// calendar's policy gives no `read`, may still hold a link that reads it. No one else gets here.
		if (!found && group.linked?.can.membersOnly) {
			const writer = await requireGroupWriter(group.did, locals.did);
			const stored = await readMembersOnlyEventAsGroup(writer, params.rkey);
			const event = stored && membersOnlyEvent(group.did, stored);
			const privacy = event ? await calendarPrivacyAsGroup(writer) : 'unknown';
			// Members' answers are read with a member's own access, never as the group.
			found = event
				? {
						event,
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
	if (!found) error(404, EVENT_NOT_FOUND);

	const { event, viewerStatus, viewerKey, privacy, attendees, answersPartial } = found;
	return {
		...base,
		view: 'event' as const,
		pageTitle: event.name,
		// Answers are taken only while its calendar is for members alone: past that, the page shows
		// a member's own answer to take back, and offers no new one.
		eventData: privacy === 'private' ? event : { ...event, rsvpExpected: false },
		description: parseEventDescription(event),
		actorDid: group.did,
		rkey: params.rkey,
		hostProfile: { did: group.did, handle: group.handle ?? undefined, displayName: group.name },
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
		canEdit: Boolean(group.linked?.can.membersOnly)
	};
}
