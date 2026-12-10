// A group as the signed-in person may see it, read with their own access by @atmo-dev/groups: their
// PDS signs a delegation for the group's space, and the group host, its authority, gives a
// credential for it only to someone the space's policy lets read it. So a public group's meta
// space is read by anyone whose PDS has spaces, and a private one, and the members space, by its
// members alone. Each read goes to the group's host at the origin given, as already checked.
import {
	isGroupsError,
	isRefusal,
	parseMembership,
	parseRole,
	ROLES_MAX,
	type GroupAt as HostedGroup
} from '@atmo-dev/groups';
import {
	MEMBERSHIP_COLLECTION,
	membershipRkey,
	membersSpaceUri,
	ROLE_COLLECTION
} from '@atmo-dev/groups/ids';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import type { GroupJoinPolicy } from '../ids';
import { shownMeta, type GroupMeta } from './group';
import { personAt } from './host';
import { errorKind } from './xrpc';

export interface PersonalMeta extends GroupMeta {
	/** From the group's config. The host treats a group with none as one that approves its
	 *  members, so this does too. */
	joinPolicy: GroupJoinPolicy;
}

/** A group and the origin of its host, as already checked. */
export type PinnedGroup = HostedGroup;

/** The about record, the config and the published policy. Throws a refusal when the host does not
 *  let the person read the meta space. */
export async function readMetaAsPerson(
	caller: CallerSession,
	group: PinnedGroup
): Promise<PersonalMeta> {
	const meta = await personAt(caller).readMeta(group);
	return { ...shownMeta(meta), joinPolicy: meta.joinPolicy ?? 'approval' };
}

/** A refusal of the permission atmo holds, by their PDS or the host: it says nothing of whether
 *  they are a member, only that they need to allow atmo again. A space that does not take this
 *  app is a refusal (`app-not-authorized`), which allowing again would not change. */
export const isPermissionRefusal = (e: unknown): boolean =>
	isGroupsError(e, 'reauthorize') && e.reason === 'no-permission';

/** A space said to be not there. The group's host, its authority, answers so for someone it does
 *  not let read it; a person's own PDS answers the same for a refusal and also when it could not
 *  reach the host: a reason to hide the space, never to act on it. */
export const isAmbiguousDenial = (e: unknown): boolean => isRefusal(e, 'space-not-found');

/** A member has a membership in the group's repo in its members space, keyed by their DID, which
 *  only members may read. A person the host does not let in is not a member; any other failure
 *  throws, a space their own PDS says is not there among them: it answers so for a refusal and
 *  also when it could not reach the host, so it says nothing either way. So does a refusal of the
 *  permission (`isPermissionRefusal`) or of the app. */
export function isMemberAsPerson(caller: CallerSession, group: PinnedGroup): Promise<boolean> {
	return personAt(caller).isMember(group);
}

/** The person's own roles, from their membership in the group's members space, read with their
 *  own access at the group's host as pinned, as `isMemberAsPerson` reads it; null when they hold
 *  none. Throws when it could not be read, a refusal included. The package reads whether there is
 *  a membership, not its roles, so this reads the record itself. */
export async function readRolesAsPerson(
	caller: CallerSession,
	group: PinnedGroup
): Promise<string[] | null> {
	const found = await personAt(caller)
		.reader(group)
		.get({
			space: membersSpaceUri(group.did),
			repo: group.did,
			collection: MEMBERSHIP_COLLECTION,
			rkey: membershipRkey(caller.did)
		});
	const membership = found && parseMembership(found.rkey, found.value);
	return membership && membership.roles.length > 0 ? membership.roles : null;
}

/** The group's roles marked `default`, which everyone who joins holds, from its role records in its
 *  members space, read with the person's own access as `readRolesAsPerson` reads theirs; none when
 *  they could not be read. */
export async function defaultRolesAsPerson(
	caller: CallerSession,
	group: PinnedGroup
): Promise<string[]> {
	try {
		const { records } = await personAt(caller)
			.reader(group)
			.list({
				space: membersSpaceUri(group.did),
				repo: group.did,
				collection: ROLE_COLLECTION,
				max: ROLES_MAX
			});
		return records.flatMap(({ rkey, value }) => {
			const role = parseRole(rkey, value);
			return role?.default ? [role.id] : [];
		});
	} catch (e) {
		console.info(`[groups] the group's roles unread as a member: ${errorKind(e)}`);
		return [];
	}
}
