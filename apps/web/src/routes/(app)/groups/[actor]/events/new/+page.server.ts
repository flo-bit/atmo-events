import { error, redirect } from '@sveltejs/kit';
import { now as tidNow } from '@atcute/tid';
import { groupAccess } from '#lib/groups/permissions-asked.js';
import { holdsMemberEventGrant } from '#lib/groups/scopes.js';
import {
	GROUP_NOT_FOUND,
	groupPath,
	groupView,
	NO_POSTING,
	requireGroupWriter
} from '#lib/groups/server/context.js';
import { requireGroupsEnabled } from '#lib/groups/server/enabled.js';
import { calendarOnApproval, calendarSpaceState } from '#lib/groups/server/group-events.js';
import { readMemberPosting, type MemberPosting } from '#lib/groups/server/member-event.js';
import { holdsGuestGrant } from '#lib/private-events/scopes.js';
import { callerSession, type CallerSession } from '#lib/private-events/server/caller.js';
import { spacesServer } from '#lib/private-events/server/spaces-server.js';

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

/** Why a member can't post an event of their own just now, as the page words it. */
const OWN_UNAVAILABLE: Record<Exclude<MemberPosting, 'ready'>, string> = {
	'not-private': "This group's calendar can be read by more than its members.",
	'no-write':
		"Your role in this group doesn't let you post events of your own. An admin can allow it at the group host.",
	unavailable:
		"This group's members-only calendar isn't open to you. It may not be turned on, or couldn't be read just now."
};

/** A member posting an event of their own, in their own repo in the group's calendar: what their
 *  own sign-in needs first, and whether the calendar takes it. The group's link plays no part. */
async function ownEvent(group: { did: string; name: string }, person: CallerSession, url: URL) {
	const asked = {
		did: person.did,
		access: groupAccess(url, person.did),
		spacesServer: spacesServer()
	};
	// Reading the calendar to check it takes the guest grant, as its pages do.
	if (!holdsGuestGrant(person.scope)) return { ...asked, view: 'grant' as const };
	if (!holdsMemberEventGrant(person.scope, group.did, person.did)) {
		return { ...asked, view: 'allow-posting' as const };
	}
	const posting = await readMemberPosting(person, group.did);
	if (posting !== 'ready') {
		return { view: 'unavailable' as const, reason: OWN_UNAVAILABLE[posting] };
	}
	return { view: 'edit' as const, did: person.did };
}

export async function load({ params, locals, url, setHeaders }) {
	requireGroupsEnabled();
	setHeaders({ 'cache-control': 'no-store' });
	const person = locals.did ? await callerSession(locals.session ?? null) : null;
	const group = await groupView(params.actor, locals.did, person);
	const asGroup = Boolean(group.linked && (group.linked.can.post || group.linked.can.membersOnly));
	// Any member may post their own; the host checks their roles at the write.
	const asMember = group.member === true && person !== null;
	if (!asGroup && !asMember) {
		if (!group.linked) {
			// Still linked, but not by a link that works now (it needs approving again, can't post, or
			// couldn't be read): the group's page says so, and offers what can still be done.
			if (group.hasLink) redirect(303, groupPath(group.did));
			error(404, GROUP_NOT_FOUND);
		}
		error(403, NO_POSTING);
	}
	const base = {
		group: { did: group.did, handle: group.handle, name: group.name },
		rkey: tidNow(),
		/** Who the person may post as; both is a choice for them. */
		canPostAs: { group: asGroup, member: asMember }
	};
	// As the group by default, which is what the link is for; `?as=me` for their own.
	if (asMember && (!asGroup || url.searchParams.get('as') === 'me')) {
		return {
			...base,
			pageTitle: `New event - ${group.name}`,
			postingAs: 'me' as const,
			own: await ownEvent(group, person!, url)
		};
	}
	const { can } = group.linked!;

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
			(await calendarOnApproval(person, group.did)) === 'ready'
				? ONE_MORE_APPROVAL
				: "Your role in this group doesn't let you post members-only events.";
	}
	return {
		...base,
		pageTitle: `New event - ${group.name}`,
		postingAs: 'group' as const,
		/** Public posting, for a link whose scope allows it. */
		postsPublic: can.post,
		/** Why members-only is not offered; null when it is. */
		membersOnlyUnavailable
	};
}
