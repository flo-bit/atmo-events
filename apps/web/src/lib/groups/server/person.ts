// A group as the signed-in person may see it, read with their own access through main's space
// credential: their PDS signs a delegation for the group's space, and the group host, its
// authority, gives a credential for it only to someone the space's policy lets read it. So a
// public group's meta space is read by anyone whose PDS has spaces, and a private one, and the
// members space, by its members alone.
import type { CallerSession } from '#lib/private-events/server/caller.js';
import {
	didSpaceHosts,
	isSpaceAccessDenied,
	type SpaceHosts
} from '#lib/spaces/server/space-credential.js';
import { credentialSpaceReader, type SpaceReader } from '#lib/spaces/server/space-read.js';
import { groupJoinPolicy } from '../fields';
import {
	GROUP_ABOUT_COLLECTION,
	GROUP_ABOUT_RKEY,
	GROUP_CONFIG_COLLECTION,
	GROUP_CONFIG_RKEY,
	GROUP_MEMBERSHIP_COLLECTION,
	membershipRkey,
	membersSpaceUri,
	metaSpaceUri,
	SPACE_POLICY_COLLECTION,
	SPACE_POLICY_RKEY,
	type GroupJoinPolicy
} from '../ids';
import { groupMetaOf, type GroupMeta } from './group';
import { allowedHostOrigin, NotAGroupHost } from './host-api';

export interface PersonalMeta extends GroupMeta {
	/** From the group's config. The host treats a group with none as one that approves its
	 *  members, so this does too. */
	joinPolicy: GroupJoinPolicy;
}

/** A group and the origin of its host, as already checked. */
export interface PinnedGroup {
	did: string;
	origin: string;
}

/** Where a person's reads go: their own repo to their own PDS; any other, a group's, only to a
 *  group host this site asks (`allowedHostOrigin`), at its origin, or `NotAGroupHost` with no
 *  request made. A `pinned` group is read at the origin given, with no lookup of its own. */
export function personSpaces(personDid: string, pinned?: PinnedGroup): SpaceHosts {
	return {
		repoHost: async (did) => {
			if (pinned && did === pinned.did) return pinned.origin;
			const pds = await didSpaceHosts.repoHost(did);
			if (did === personDid) return pds;
			const origin = allowedHostOrigin(pds);
			if (!origin) throw new NotAGroupHost(`${did}'s host is not one this site asks`);
			return origin;
		},
		kemKey: (did, fresh) => didSpaceHosts.kemKey(did, fresh)
	};
}

/** One for each request, since it holds the credentials it buys. Reads go as `personSpaces`
 *  sends them. */
export function personReader(caller: CallerSession, pinned?: PinnedGroup): SpaceReader {
	return credentialSpaceReader(caller, personSpaces(caller.did, pinned));
}

/** The about record, the config and the published policy. Throws `SpaceAccessDenied` when the host
 *  does not let the person read the meta space. */
export async function readMetaAsPerson(
	reader: SpaceReader,
	groupDid: string
): Promise<PersonalMeta> {
	const space = metaSpaceUri(groupDid);
	const read = (collection: string, rkey: string) =>
		reader.get({ space, repo: groupDid, collection, rkey });
	const [about, config, policy] = await Promise.all([
		read(GROUP_ABOUT_COLLECTION, GROUP_ABOUT_RKEY),
		read(GROUP_CONFIG_COLLECTION, GROUP_CONFIG_RKEY),
		read(SPACE_POLICY_COLLECTION, SPACE_POLICY_RKEY)
	]);
	return {
		...groupMetaOf(about?.value ?? null, policy?.value ?? null),
		joinPolicy: groupJoinPolicy(config?.value.joinPolicy) ?? 'approval'
	};
}

/** A refusal of this app or of the permission it holds, by their PDS or the host: it says nothing
 *  of whether they are a member, only that they need to allow atmo again. */
export const isPermissionRefusal = (e: unknown): boolean =>
	isSpaceAccessDenied(e) && /(ScopeMissingError|ScopeMissing|AppNotAuthorized)$/.test(e.reason);

/** A member has a membership in the group's repo in its members space, keyed by their DID, which
 *  only members may read. A person the host does not let in is not a member; any other failure
 *  throws, SpaceNotFound among them: their PDS answers it for a refusal and also when it could not
 *  reach the host, so it says nothing either way. So does a refusal of the permission or the app
 *  (`isPermissionRefusal`). */
export async function isMemberAsPerson(
	reader: SpaceReader,
	groupDid: string,
	personDid: string
): Promise<boolean> {
	try {
		const found = await reader.get({
			space: membersSpaceUri(groupDid),
			repo: groupDid,
			collection: GROUP_MEMBERSHIP_COLLECTION,
			rkey: membershipRkey(personDid)
		});
		return found !== null;
	} catch (e) {
		if (isSpaceAccessDenied(e) && !e.reason.endsWith('SpaceNotFound') && !isPermissionRefusal(e)) {
			return false;
		}
		throw e;
	}
}
