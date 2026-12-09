// A person's own acts at a group's host: join, cancel a request, leave, the list of their groups,
// and their own request read back. Each is @atmo-dev/groups' `PersonClient`: it goes to the group's
// own host, the PDS its DID document names, as the person, by service auth their PDS signs for
// that host's checked DID and the exact method. A host this site does not ask, or whose DID is not
// its own, is refused before any pass is asked for (`not-a-group-host`). The host decides every
// act: there is no check here it does not also make. Every failure is a `GroupsError`.
import {
	describeError,
	isGroupsError,
	type GroupAt as HostedGroup,
	type PersonClient
} from '@atmo-dev/groups';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import type { ResolvedGroup } from './group';
import { groups } from './groups';

/** A group as its DID document names its host. */
export type GroupAt = Pick<ResolvedGroup, 'did' | 'pds'>;

/** The group for the package, which checks its host against the hosts this site asks. */
export const hosted = (group: GroupAt): HostedGroup => ({ did: group.did, origin: group.pds });

/** The person, for one request. */
export const personAt = (caller: CallerSession): PersonClient => groups().person(caller);

export type JoinOutcome = 'joined' | 'pending';

/** An open group admits at once; one that approves its members queues the request, and asking
 *  again is answered with the request still waiting. A member is answered with their membership.
 *  The confirmation is the caller's to write (../members.remote.ts). */
export async function requestJoin(
	caller: CallerSession,
	group: GroupAt,
	message: string | null
): Promise<JoinOutcome> {
	const { status } = await personAt(caller).requestJoin(hosted(group), {
		...(message ? { message } : {}),
		confirm: false
	});
	return status === 'admitted' ? 'joined' : 'pending';
}

/** `cancelled` now; `not-waiting` when the host had no request waiting, which it answers alike for
 *  one its admins admitted, one they declined and one withdrawn elsewhere: the caller looks into
 *  which. */
export function cancelJoinRequest(
	caller: CallerSession,
	group: GroupAt
): Promise<'cancelled' | 'not-waiting'> {
	return personAt(caller).cancelJoinRequest(hosted(group));
}

/** Whether the person's own request to join still waits, by the host's own
 *  `org.atgrp.internal.getJoinRequest`. The host answers with none once its admins decided it,
 *  either way, or it was withdrawn, and never says which. */
export async function ownJoinRequest(caller: CallerSession, group: GroupAt): Promise<boolean> {
	return (await personAt(caller).getJoinRequest(hosted(group))) !== null;
}

/** The spec asks a member who leaves to delete their confirmation too, in no order. It goes only
 *  once the host has taken the leave, so a leave it refuses, such as the last admin's, or one that
 *  fails, leaves them a member who is still confirmed. Not a member already is what they asked
 *  for, and their confirmation goes as well. A confirmation with no membership confirms nothing,
 *  so one that could not be deleted does not undo the leave. */
export async function leaveGroup(caller: CallerSession, group: GroupAt): Promise<void> {
	const { confirmationDeleted } = await personAt(caller).leaveGroup(hosted(group));
	if (!confirmationDeleted) {
		console.warn(`[groups] ${caller.did}'s confirmation in ${group.did} stays`);
	}
}

export interface ActorGroup {
	did: string;
	handle: string;
	/** Only when the person may read the group's meta space. */
	displayName: string | null;
}

/** Groups listed at one host, at most. */
const ACTOR_GROUPS_MAX = 500;

export interface ActorGroups {
	groups: ActorGroup[];
	/** The host had more pages when listing stopped, or offered more that could not be read, so a
	 *  group missing from `groups` may still be one the person is in. */
	cutOff: boolean;
}

/** The groups the person is in at the group host at `origin`. The spec has no way to list them, so
 *  this is the host's own `org.atgrp.internal.getActorGroups`, and the one place that calls it. */
export async function actorGroups(caller: CallerSession, origin: string): Promise<ActorGroups> {
	const { groups: listed, cutOff } = await personAt(caller).getGroups(origin, {
		max: ACTOR_GROUPS_MAX
	});
	return {
		groups: listed.map(({ did, handle, displayName }) => ({
			did,
			handle,
			displayName: displayName?.trim() || null
		})),
		cutOff
	};
}

/** A host that has no such method, as the reference host's own `org.atgrp.internal.*` ones are
 *  not the spec's: XRPC's 501 `MethodNotImplemented`, or a 404 that names nothing else, bare as a
 *  router without the route sends it, or as `XRPCNotSupported`. The package has one word for it and
 *  for an outage (`unavailable`); here it is no failure, only a host that cannot say. */
export function hostLacksMethod(e: unknown): boolean {
	if (!isGroupsError(e) || e.source !== 'host') return false;
	if (e.status === 501 || e.error === 'MethodNotImplemented') return true;
	return e.status === 404 && (e.error === undefined || e.error === 'XRPCNotSupported');
}

export { describeError };
