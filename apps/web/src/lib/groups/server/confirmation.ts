// The member's own half of a membership: their `org.atgrp.confirmation`, in their repo in the
// group's members space, written through their own PDS. The group writes the membership; the
// confirmation says the member agrees to it, so it is written only after an act of theirs: joining
// an open group here, confirming on the group's page, or asking here to join, by a note of the
// request kept here. That note has the first load of the group's page that finds them a member
// write it, whatever brought the load: a visit, another site's link, or the site loading the page
// ahead when they point at a link to it. The note of a request turned down stays until a load of
// the page, while they are not a member, finds it gone at the host, or for 90 days, so a
// membership they come by in another way meanwhile, by an invite say, is confirmed by it too.
// Deleted when they leave.
import { env } from 'cloudflare:workers';
import { getRequestEvent } from '$app/server';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import type { SpaceReader } from '#lib/spaces/server/space-read.js';
import { GROUP_CONFIRMATION_COLLECTION, GROUP_CONFIRMATION_RKEY, membersSpaceUri } from '../ids';
import { holdsConfirmationGrant } from '../scopes';
import { listKeys } from './kv';
import { errorKind, xrpc, XrpcError } from './xrpc';

/** A create, so an existing confirmation keeps its date and nothing need be read first. `skipped`
 *  when the session lacks the grant, as on a PDS without spaces. */
export async function writeConfirmation(
	member: CallerSession,
	groupDid: string,
	now: Date = new Date()
): Promise<'written' | 'present' | 'skipped'> {
	if (!holdsConfirmationGrant(member.scope, 'create', groupDid)) return 'skipped';
	try {
		await xrpc(member.handle, 'com.atproto.space.createRecord', {
			body: {
				space: membersSpaceUri(groupDid),
				repo: member.did,
				collection: GROUP_CONFIRMATION_COLLECTION,
				rkey: GROUP_CONFIRMATION_RKEY,
				record: { $type: GROUP_CONFIRMATION_COLLECTION, createdAt: now.toISOString() }
			}
		});
		return 'written';
	} catch (e) {
		// The reference PDS's name for a record already there.
		if (e instanceof XrpcError && e.status === 400 && e.error === 'RecordAlreadyExists') {
			return 'present';
		}
		throw e;
	}
}

/** `skipped` when the session lacks the grant. */
export async function deleteConfirmation(
	member: CallerSession,
	groupDid: string
): Promise<'deleted' | 'skipped'> {
	if (!holdsConfirmationGrant(member.scope, 'delete', groupDid)) return 'skipped';
	await xrpc(member.handle, 'com.atproto.space.deleteRecord', {
		body: {
			space: membersSpaceUri(groupDid),
			repo: member.did,
			collection: GROUP_CONFIRMATION_COLLECTION,
			rkey: GROUP_CONFIRMATION_RKEY
		}
	});
	return 'deleted';
}

/** For a member's own act. A failure leaves them unconfirmed, and the group's page offers it. */
export async function confirmMembership(member: CallerSession, groupDid: string): Promise<void> {
	try {
		await writeConfirmation(member, groupDid);
	} catch (e) {
		console.warn(`[groups] ${member.did} has no confirmation in ${groupDid} yet: ${errorKind(e)}`);
	}
}

/** Whether the member's confirmation is in their repo, read with their own access. */
export async function hasConfirmation(
	reader: SpaceReader,
	groupDid: string,
	memberDid: string
): Promise<boolean> {
	const found = await reader.get({
		space: membersSpaceUri(groupDid),
		repo: memberDid,
		collection: GROUP_CONFIRMATION_COLLECTION,
		rkey: GROUP_CONFIRMATION_RKEY
	});
	return found !== null;
}

// A request to join made here, noted so the first load of the page after the host admits it writes
// the confirmation. The note is forgotten then, when they cancel or leave, or when a load finds the
// request gone. The spec has no way to read a request back; a host with the reference host's own
// getJoinRequest is asked whether it still waits (./context.ts), but answers alike once it was
// admitted, turned down or withdrawn, so a visit that finds the person a member goes by the note.
// A note their cancel could not forget is cancelled in their browser instead, for as long as the
// note could last, so the page's next load there neither shows the request nor writes the
// confirmation by it; asking again here clears that.

const REQUESTED_PREFIX = 'group:join-requested:';
/** Long enough for admins to decide; past it, the page offers confirming instead. */
const REQUESTED_TTL_SECONDS = 90 * 24 * 60 * 60;

const requestedKey = (personDid: string, groupDid: string) =>
	`${REQUESTED_PREFIX}${personDid}/${groupDid}`;

/** Holds the key of the note cancelled. */
const CANCELLED_COOKIE = 'group-join-cancelled';

const cancelledHere = (key: string) => getRequestEvent().cookies.get(CANCELLED_COOKIE) === key;

export async function rememberJoinRequest(personDid: string, groupDid: string): Promise<void> {
	const key = requestedKey(personDid, groupDid);
	if (cancelledHere(key)) getRequestEvent().cookies.delete(CANCELLED_COOKIE, { path: '/' });
	await env.OAUTH_SESSIONS?.put(key, '1', { expirationTtl: REQUESTED_TTL_SECONDS });
}

/** False when it could not be read, or was cancelled in this browser: then the page offers
 *  confirming. */
export async function joinRequested(personDid: string, groupDid: string): Promise<boolean> {
	const key = requestedKey(personDid, groupDid);
	if (cancelledHere(key)) return false;
	const kept = await env.OAUTH_SESSIONS?.get(key, 'text').catch(() => null);
	return kept !== null && kept !== undefined;
}

/** The groups the person has a request to join noted here for, by DID. */
export async function requestedGroups(personDid: string): Promise<string[]> {
	const kv = env.OAUTH_SESSIONS;
	if (!kv) return [];
	return (await listKeys(kv, `${REQUESTED_PREFIX}${personDid}/`)).filter((did) =>
		did.startsWith('did:')
	);
}

/** Whether it was forgotten. */
export async function forgetJoinRequest(personDid: string, groupDid: string): Promise<boolean> {
	try {
		await env.OAUTH_SESSIONS?.delete(requestedKey(personDid, groupDid));
		return true;
	} catch (e) {
		console.warn(`[groups] ${personDid}'s request to ${groupDid} was not forgotten:`, e);
		return false;
	}
}

/** For their cancel, which no load after it may undo. */
export async function forgetCancelledRequest(personDid: string, groupDid: string): Promise<void> {
	if (await forgetJoinRequest(personDid, groupDid)) return;
	getRequestEvent().cookies.set(CANCELLED_COOKIE, requestedKey(personDid, groupDid), {
		path: '/',
		httpOnly: true,
		sameSite: 'lax',
		maxAge: REQUESTED_TTL_SECONDS
	});
}

/** On the first visit after the host admitted a request made here: the confirmation, then the
 *  note forgotten. Whether the confirmation is there now; a failure keeps the note, for the next
 *  visit. */
export async function confirmAdmitted(member: CallerSession, groupDid: string): Promise<boolean> {
	try {
		const written = await writeConfirmation(member, groupDid);
		await forgetJoinRequest(member.did, groupDid);
		return written !== 'skipped';
	} catch (e) {
		console.warn(`[groups] ${member.did} has no confirmation in ${groupDid} yet: ${errorKind(e)}`);
		return false;
	}
}

/** Once the host has taken a leave. A confirmation with no membership confirms nothing, so a
 *  failure here does not undo the leave. */
export async function withdrawConfirmation(member: CallerSession, groupDid: string): Promise<void> {
	try {
		await deleteConfirmation(member, groupDid);
	} catch (e) {
		console.warn(`[groups] ${member.did}'s confirmation in ${groupDid} stays: ${errorKind(e)}`);
	}
}
