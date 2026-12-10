// The calendar space's policy: the one atmo makes for a group's members-only events, and what atmo
// needs of a calendar's policy to use it, whoever made it. Both are here and nowhere else, so what
// members-only events need of a calendar (who reads it, who is in its writer set, who posts as the
// group) changes in one place, for the calendars atmo makes and the ones it finds alike.
//
// Writing an event there as the group takes a grant in that space's own policy, since the group
// host counts a role record's `space:` permissions there only for labels (Policy::writes and
// label_writes in its rbac.rs), though the spec counts them too.
import { holdsSpace, mayRead, type GroupPolicy, type GroupRole } from '@atmo-dev/groups';
import { ADMIN_ROLE, MEMBER_ROLE } from '@atmo-dev/groups/ids';
import { CALENDAR_SPACE_TYPE, calendarSkeyOf } from '../calendar';
import { GROUP_EVENT_COLLECTION, SELF_KEY } from '../ids';
import { grantsRepoWrites } from '../scopes';

/** Writing the group's events in its calendar space, as the group. */
const EVENT_WRITE_GRANT = [`space:${CALENDAR_SPACE_TYPE}?collection=${GROUP_EVENT_COLLECTION}`];

/** The calendar space's policy: private; admins write its events as the group; members read it and
 *  write there. `write` puts its holders in the space's writer set, whose own records sync to every
 *  reader: a member's RSVP goes into their own repo in the space through their own PDS, so members
 *  see each other's RSVPs, as Tom decided on 2026-12-08. Writing as the group takes only
 *  `permissions`. Admins read and write there too: the group host puts `member` on every
 *  membership, but the spec gives a group's creator only `admin`, and a person may grant only the
 *  `read` they hold there.
 *
 *  It is the policy atmo.garden gives the calendar it makes, so either app may make it. */
export const CALENDAR_POLICY: GroupPolicy = {
	publicRead: false,
	unlisted: false,
	grants: [
		{ role: ADMIN_ROLE, read: true, write: true, permissions: EVENT_WRITE_GRANT },
		{ role: MEMBER_ROLE, read: true, write: true, permissions: [] }
	]
};

/** The policy a calendar space is made with: `CALENDAR_POLICY`, and the same grant as `admin`'s for
 *  each of `posters`, the group's other roles that may post its public events, so their holders may
 *  post members-only ones too. */
export function calendarPolicy(posters: readonly string[]): GroupPolicy {
	const [admin, member] = CALENDAR_POLICY.grants;
	const others = [...new Set(posters)].filter(
		(role) => role !== ADMIN_ROLE && role !== MEMBER_ROLE
	);
	return {
		...CALENDAR_POLICY,
		grants: [admin, ...others.map((role) => ({ ...admin, role })), member]
	};
}

/** Of the group's roles, those whose own permissions write its public events as the group (`repo:`
 *  naming events or every collection, with every write): never `admin`, already granted, nor
 *  `member` or a role marked `default`, which every member holds. A role with only `space:`
 *  permissions posts no public events, so is not one. */
export function postingRolesOf(roles: readonly GroupRole[]): string[] {
	return roles
		.filter((role) => {
			if (role.id === ADMIN_ROLE || role.id === MEMBER_ROLE || role.default) return false;
			return grantsRepoWrites(role.permissions.join(' '), GROUP_EVENT_COLLECTION);
		})
		.map((role) => role.id);
}

const EVENT_WRITES = ['create', 'update', 'delete'] as const;

/** Whether a permission in the policy of the group's calendar space keyed `skey` lets its holder
 *  write events there as the group, as the host reads one there: every write, of events, at that
 *  space, by the package's reading of a `space:` scope. */
function postsEvents(permission: string, groupDid: string, skey: string): boolean {
	const space = { authority: groupDid, type: CALENDAR_SPACE_TYPE, key: skey };
	return EVENT_WRITES.every((action) =>
		holdsSpace(permission, { space, self: groupDid, action, collection: GROUP_EVENT_COLLECTION })
	);
}

/** What a calendar's policy is for members-only events. `readable`: anyone may read it, or its
 *  policy is not a group's, which may let anyone. `ready`: atmo may use it. `unusable`: private,
 *  but not one atmo may use. */
export interface PolicyFit {
	state: 'readable' | 'ready' | 'unusable';
	/** The roles whose grant lets a link post events as the group; empty unless `ready`. */
	posters: string[];
	/** Whether members read it, which a calendar must for atmo to use it. */
	membersRead: boolean;
}

/** What posting needs of the policy of `space`, as the host keeps it (null for one that is not a
 *  group's): a grant whose permissions write events there as the group, as the host gives a link
 *  at its approval from the approving person's roles' grants, and members reading the space, for
 *  whom the events are, `readers` being the roles members hold. */
export function policyFit(
	groupDid: string,
	space: string,
	policy: GroupPolicy | null,
	readers: string[] = [MEMBER_ROLE]
): PolicyFit {
	if (!policy || policy.publicRead) return { state: 'readable', posters: [], membersRead: false };
	const skey = calendarSkeyOf(space, groupDid) ?? SELF_KEY;
	const posters = policy.grants
		.filter((grant) => grant.permissions.some((p) => postsEvents(p, groupDid, skey)))
		.map((grant) => grant.role);
	// A role with `write` puts its holders' records there, a member's RSVP among them, in the writer
	// set, whose records reach every reader: members see each other's RSVPs, as this site's own
	// policy lets them, so a calendar is used with `write` or without it.
	const membersRead = mayRead(policy, readers);
	return membersRead && posters.length > 0
		? { state: 'ready', posters, membersRead }
		: { state: 'unusable', posters: [], membersRead };
}

/** `policyFit`, with members counted by the group's default roles when `member` reads nothing
 *  there: a group may rename or delete `member`, and the role it gives everyone who joins is the one
 *  its role record marks `default`. `defaultRoles` is asked only then, and none leaves the first
 *  answer, so setting a calendar up and approving a link again read a policy alike. */
export async function policyFitByDefaults(
	groupDid: string,
	space: string,
	policy: GroupPolicy | null,
	defaultRoles: () => Promise<string[]>
): Promise<PolicyFit> {
	const fit = policyFit(groupDid, space, policy);
	if (fit.state !== 'unusable' || fit.membersRead) return fit;
	const defaults = await defaultRoles();
	return defaults.length > 0 ? policyFit(groupDid, space, policy, defaults) : fit;
}
