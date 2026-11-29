// Collections, space types and URIs for groups, as the Atmosphere Groups spec names them.
// Values only, so the contrail config and the pages can import them.

/** Where people can read what Atmosphere groups are. */
export const ATMOSPHERE_GROUPS_URL = 'https://atgrp.org';

/** In the group's public repo while its meta space is public: its group host writes it. */
export const GROUP_DECLARATION_COLLECTION = 'org.atgrp.declaration';
export const GROUP_DECLARATION_RKEY = 'self';

export const META_SPACE_TYPE = 'org.atgrp.meta';
export const GROUP_ABOUT_COLLECTION = 'org.atgrp.about';
export const GROUP_ABOUT_RKEY = 'self';
/** Who may join, in the meta space. */
export const GROUP_CONFIG_COLLECTION = 'org.atgrp.config';
export const GROUP_CONFIG_RKEY = 'self';
export const GROUP_JOIN_POLICIES = ['open', 'approval', 'invite'] as const;
export type GroupJoinPolicy = (typeof GROUP_JOIN_POLICIES)[number];
/** Who is in the group: the group's memberships, and each member's own confirmation. */
export const MEMBERS_SPACE_TYPE = 'org.atgrp.members';
/** In the group's repo in the members space, keyed by the member's DID: `{roles, createdAt}`. */
export const GROUP_MEMBERSHIP_COLLECTION = 'org.atgrp.membership';
/** In the member's own repo in the members space: `{createdAt}`, their side of the membership. */
export const GROUP_CONFIRMATION_COLLECTION = 'org.atgrp.confirmation';
export const GROUP_CONFIRMATION_RKEY = 'self';
/** Where the host publishes a space's `org.atgrp.policy`, which says whether it is public. */
export const SPACE_POLICY_COLLECTION = 'com.atproto.space.policy';
export const SPACE_POLICY_RKEY = 'self';

/** A group's public events are ordinary events in its public repo. */
export const GROUP_EVENT_COLLECTION = 'community.lexicon.calendar.event';

/** Every group space is keyed `self`, so its URI follows from the group's DID alone. */
export const SPACE_SKEY = 'self';

/** In the `at:space/` form. */
export function spaceUri(ownerDid: string, type: string, skey = SPACE_SKEY): string {
	return `at:space/${ownerDid}/${type}/${skey}`;
}

export function metaSpaceUri(groupDid: string): string {
	return spaceUri(groupDid, META_SPACE_TYPE);
}

export function membersSpaceUri(groupDid: string): string {
	return spaceUri(groupDid, MEMBERS_SPACE_TYPE);
}

/** A membership's record key: the member's DID, with a did:web port's `%3A` written as `:`, as the
 *  group host keys it. */
export function membershipRkey(memberDid: string): string {
	return memberDid.replaceAll('%3A', ':');
}

export function declarationUri(groupDid: string): string {
	return `at://${groupDid}/${GROUP_DECLARATION_COLLECTION}/${GROUP_DECLARATION_RKEY}`;
}

/** Where this site serves a public group's picture: the blob its about record names, by its CID. */
export function groupPicturePath(groupDid: string, cid: string): string {
	return `/groups/${groupDid}/picture/${cid}`;
}
