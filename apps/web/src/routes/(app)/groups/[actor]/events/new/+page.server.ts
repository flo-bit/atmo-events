import { error, redirect } from '@sveltejs/kit';
import { now as tidNow } from '@atcute/tid';
import {
	GROUP_NOT_FOUND,
	groupPath,
	groupView,
	NO_POSTING,
	requireGroupWriter
} from '#lib/groups/server/context.js';
import { requireGroupsEnabled } from '#lib/groups/server/enabled.js';
import { calendarSpaceState, membersOnlyOnApproval } from '#lib/groups/server/group-events.js';
import { pinnedGroup } from '#lib/groups/server/member-rsvp.js';
import { errorKind } from '#lib/groups/server/xrpc.js';
import { callerSession } from '#lib/private-events/server/caller.js';
import { holdsGuestGrant } from '#lib/private-events/scopes.js';

/** Why members-only is not offered, by the state of the group's calendar space. */
const MEMBERS_ONLY_UNAVAILABLE = {
	missing: "Members-only events aren't turned on for this group. Turn them on from its page.",
	readable: "This group's calendar can be read by more than its members.",
	unusable: "This group's calendar wasn't set up for atmo to post members-only events to.",
	unchecked: "Whether members-only events are on couldn't be checked just now. Reload to try again."
} as const;

/** A link that was approved before the calendar space was made. */
const APPROVE_ONCE_MORE =
	"Finish turning them on from the group's page: approve at the group host, to post these.";

/** A link approved before they were turned on, whose person's role may post them: as the group's
 *  page says it. */
const ONE_MORE_APPROVAL =
	'Members-only events need one more approval at the group host. Finish it in Posting tools.';

/** Whether approving the link again would let it post members-only events, as the group's page reads
 *  it with the person's own sign-in; null when that could not be read. */
async function onApproval(groupDid: string, session: App.Locals['session']) {
	try {
		const person = await callerSession(session ?? null);
		if (!person || !holdsGuestGrant(person.scope)) return null;
		const pinned = await pinnedGroup(groupDid);
		return pinned ? await membersOnlyOnApproval(person, pinned) : null;
	} catch (e) {
		console.info(`[groups] the calendar unread for a link approved before it: ${errorKind(e)}`);
		return null;
	}
}

export async function load({ params, locals, setHeaders }) {
	requireGroupsEnabled();
	setHeaders({ 'cache-control': 'no-store' });
	const group = await groupView(params.actor, locals.did);
	if (!group.linked) {
		// Their link was dropped just now, since their role no longer lets it post: the group's page
		// says so. A link that can neither post nor turn members-only events on is never `linked`.
		if (group.roleRefused) redirect(303, `${groupPath(group.did)}?link=no-posting`);
		// Still linked, but not by a link that works now (the host can't be reached, won't show the
		// group, or the link stopped working): the group's page offers what can still be done.
		if (group.hasLink) redirect(303, groupPath(group.did));
		error(404, GROUP_NOT_FOUND);
	}
	const { can } = group.linked;
	if (!can.post && !can.membersOnly) error(403, NO_POSTING);

	let membersOnlyUnavailable: string | null = null;
	if (can.membersOnly || can.turnOnMembersOnly) {
		// Asked here, since the editor reports any failed save in the same words.
		const state = await calendarSpaceState(await requireGroupWriter(group.did, locals.did)).catch(
			() => 'unchecked' as const
		);
		if (state !== 'ready') membersOnlyUnavailable = MEMBERS_ONLY_UNAVAILABLE[state];
		else if (!can.membersOnly) membersOnlyUnavailable = APPROVE_ONCE_MORE;
	} else {
		membersOnlyUnavailable =
			(await onApproval(group.did, locals.session)) === 'ready'
				? ONE_MORE_APPROVAL
				: "Your role in this group doesn't let you post members-only events.";
	}
	return {
		pageTitle: `New event - ${group.name}`,
		group: { did: group.did, handle: group.handle, name: group.name },
		rkey: tidNow(),
		/** Public posting, for a link whose scope allows it. */
		postsPublic: can.post,
		/** Why members-only is not offered; null when it is. */
		membersOnlyUnavailable
	};
}
