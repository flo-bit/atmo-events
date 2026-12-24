import { GroupsError, isRefusal, kemKey, pdsOrigin, type GroupAt } from '@atmo-dev/groups';
import { MEMBERSHIP_COLLECTION, membershipRkey, membersSpaceUri } from '@atmo-dev/groups/ids';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { credentialSpaceReader, type SpaceHolder } from '#lib/spaces/server/space-read.js';
import { groups } from './groups';

// Live policy and CID checks before a write, or a public picture by CID.
// Pin the authority to the approved origin and resolve every other writer separately.
export function groupReader(holder: SpaceHolder | null, group: GroupAt) {
	const client = groups();
	return credentialSpaceReader(holder, {
		async repoHost(did) {
			const host =
				did === group.did ? group.origin : pdsOrigin(await client.identity.resolveDid(did));
			const origin = client.allowedOrigin(host);
			if (!origin) throw new GroupsError('not-a-group-host', 'Blocked Space host');
			return origin;
		},
		async kemKey(did, fresh) {
			const key = kemKey(await client.identity.resolveDid(did, { fresh }));
			if (!key) throw new GroupsError('unavailable', 'Missing Space verification key');
			return key;
		}
	});
}

/** Whether the host counts them a member now, read live, before their confirmation is written. The
 *  host refuses the members space to someone who is not one, so its refusal is a no. */
export async function isMember(caller: CallerSession, group: GroupAt): Promise<boolean> {
	try {
		const found = await groupReader(caller, group).get({
			space: membersSpaceUri(group.did),
			repo: group.did,
			collection: MEMBERSHIP_COLLECTION,
			rkey: membershipRkey(caller.did)
		});
		return found !== null;
	} catch (e) {
		if (
			isRefusal(e) &&
			e.source === 'host' &&
			(e.reason === 'space-not-found' || e.reason === 'no-permission')
		) {
			return false;
		}
		throw e;
	}
}
