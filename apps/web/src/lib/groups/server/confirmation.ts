// The member's own half of a membership: their `org.atgrp.confirmation`, in their repo in the
// group's members space, written through their own PDS. The group writes the membership; the
// confirmation says the member agrees to it, so it is written only after an act of theirs: joining
// an open group here, or confirming on the group's page, as a member admitted later does.
// Deleted when they leave (../members.remote.ts).
import { type GroupAt as HostedGroup } from '@atmo-dev/groups';
import { membersSpaceUri, CONFIRMATION_COLLECTION, SELF_KEY } from '@atmo-dev/groups/ids';
import { createSpaceRepo } from '@atmo-dev/groups/space';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { holdsConfirmationGrant } from '../scopes';
import { groups } from './groups';
import { errorKind } from './xrpc';

// Each takes the group with its host's origin, as already checked, so nothing is looked up to
// write to the member's own PDS.

/** A create, so an existing confirmation keeps its date and nothing need be read first. `skipped`
 *  when the session lacks the grant, as on a PDS without spaces. */
export async function writeConfirmation(
	member: CallerSession,
	group: HostedGroup
): Promise<'written' | 'present' | 'skipped'> {
	if (!holdsConfirmationGrant(member.scope, 'create', group.did)) return 'skipped';
	return groups().person(member).confirmMembership(group);
}

/** For a member's own act. A failure leaves them unconfirmed, and the group's page offers it. */
export async function confirmMembership(member: CallerSession, group: HostedGroup): Promise<void> {
	try {
		await writeConfirmation(member, group);
	} catch (e) {
		console.warn(`[groups] a confirmation not written: ${errorKind(e)}`);
	}
}

export async function hasConfirmation(member: CallerSession, group: HostedGroup) {
	return !!(await createSpaceRepo(member).get(
		membersSpaceUri(group.did),
		CONFIRMATION_COLLECTION,
		SELF_KEY
	));
}
