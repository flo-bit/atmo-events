// The permissions groups need: the person's own sign-in, to join a group, and a session signed in
// as a group, read from the scope its group host granted it. The host narrows what this site asks
// for to what the approving person's roles allow, and gives back a concrete scope (`authority=self`
// becomes the group's DID), so the granted scope, not the asked one, says which controls a page
// offers. The host checks the person's roles again at each write, so a role taken away since the
// approval is still refused then. Values and pure checks only, so the OAuth config, pages and tests
// can import them.
import {
	CONFIRMED_GROUPS_SCOPE,
	GROUP_META_READ_SCOPE,
	holdsConfirmationGrant,
	holdsConfirmedGroups,
	holdsMetaRead,
	holdsParticipate as holdsJoinAndLeave,
	holdsRepoWrites,
	holdsRpc,
	JOIN_REQUEST_SCOPE,
	MY_GROUPS_SCOPE,
	PARTICIPATE_SET_SCOPE
} from '@atmo-dev/groups';
import { GET_ACTOR_GROUPS, GET_JOIN_REQUEST } from '@atmo-dev/groups/ids';
import { GROUP_EVENT_COLLECTION } from './ids.ts';

// The scope strings and the checks of a granted scope are @atmo-dev/groups'. Here: which of them
// this site asks for, and the two questions its pages put to a granted scope.

export {
	CONFIRMED_GROUPS_SCOPE,
	GROUP_META_READ_SCOPE,
	holdsConfirmationGrant,
	holdsConfirmedGroups,
	holdsMetaRead,
	holdsRpc,
	JOIN_REQUEST_SCOPE,
	PARTICIPATE_SET_SCOPE
};

/** The group host's own method listing the groups a person is in, not the spec's, which has none
 *  (bluesky-social/group-host's `org.atgrp.internal.getActorGroups`). */
export const ACTOR_GROUPS_NSID = GET_ACTOR_GROUPS;

/** The group host's own method reading back the person's own request to join while it waits, which
 *  the spec has no way to do (`org.atgrp.internal.getJoinRequest`). */
export const JOIN_REQUEST_NSID = GET_JOIN_REQUEST;

// ---- the person's own permissions, all of them here ----
//
// The spec's own permission set (`PARTICIPATE_SET_SCOPE`), with the group host's methods it lacks
// beside it. Every rpc grant is for any audience, since a group may live at any group host; each
// call's service auth is still minted for the one host being called. The set also grants what
// nothing here uses: the person's invite inbox, the spec's three moderation methods and the
// confirmation's update.

/** "Your groups", by the host's own method, which the spec does not have. */
export const YOUR_GROUPS_SCOPE = MY_GROUPS_SCOPE;

/** What a person is asked for at their first group action: joining, or seeing their groups. */
export const PARTICIPATE_SCOPES: readonly string[] = [
	PARTICIPATE_SET_SCOPE,
	YOUR_GROUPS_SCOPE,
	JOIN_REQUEST_SCOPE,
	CONFIRMED_GROUPS_SCOPE
];

/** What joining a group asks for: the participate grants. */
export const JOIN_SCOPES: readonly string[] = [...PARTICIPATE_SCOPES];

/** Declared in the person's client metadata while groups are on; each asked for only when they
 *  first act in a group, never at sign-in. */
export const GROUP_PERSON_SCOPES: readonly string[] = [...PARTICIPATE_SCOPES];

/** Whether the person's sign-in holds all a group page asks of it: the spec's set as a PDS hands it
 *  back expanded, or the same grants one by one, with "your groups" and their own request read
 *  back. Their PDS's list of the groups they confirmed in is left out, so a sign-in granted before
 *  it was asked is not sent back to their server for it: "Your groups" goes by the hosts' lists,
 *  and the next ask brings it. */
export function holdsParticipate(scope: string): boolean {
	return (
		holdsJoinAndLeave(scope) &&
		holdsRpc(scope, ACTOR_GROUPS_NSID) &&
		holdsRpc(scope, JOIN_REQUEST_NSID)
	);
}

// A group session's read of the group's meta space is `GROUP_META_READ_SCOPE`, its own scope so
// that a member whose roles grant no writes keeps it. It names the space's key, which is always
// `self`: the host's approval page shows one row per space type, owner and key, and two rows for
// the one space, one with the key and one without, break it.

/** The calendar's permission set, the one a person's own sign-in asks for: making, changing and
 *  deleting events and RSVPs. A group host gives a group's session the parts of it the approving
 *  member's roles allow, so a role that may post events but not write RSVPs keeps the event writes,
 *  and hands them back as `repo:` grants, one for each collection, the set expanded. Nothing here
 *  writes an RSVP as a group. No set covers the meta read or image uploads, which stay scopes of
 *  their own. */
export const GROUP_CALENDAR_SET_SCOPE = 'include:community.lexicon.calendar.authFull';

/** Whether `scope` lets a session make, change and delete records of `collection` in its repo. */
export const grantsRepoWrites = holdsRepoWrites;

/** What the page offers someone who linked the group. */
export interface GroupAbilities {
	/** Post, edit and delete the group's public events. */
	post: boolean;
}

export function groupAbilities(scope: string): GroupAbilities {
	return {
		post: grantsRepoWrites(scope, GROUP_EVENT_COLLECTION)
	};
}
