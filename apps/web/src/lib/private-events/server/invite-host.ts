// What atmo does with a host's stored session when someone else holds a link to their event.
// Exactly two things, both written out here and nowhere else:
//
//   1. read that one event's record from the host's own repo in the event's space, and
//   2. put the signed-in guest's own DID on that one space's list, after reading that space's
//      policy to see it is still a single private event's.
//
// Nothing in a request chooses the account to restore, the space or the person to add: the account
// and the space come from the link's row, which only a proven secret selects (`VerifiedInvite`),
// and the person is the request's own signed-in session. The restored session never leaves this
// file, and is restored anew for each call: the library pins it to the grant it came from, and it
// must not outlive the request.
import type { Did } from '@atcute/lexicons';
import { guardedSession } from '#lib/spaces/server/other-servers.js';
import { getAuth } from '#lib/atproto/server/oauth.js';
import type { SpaceRecord } from '#lib/spaces/server/space-read.js';
import { errorKind, xrpc, XrpcError, type XrpcHandle } from '#lib/spaces/server/xrpc.js';
import { EVENT_COLLECTION, eventUri, privateEventSpace, singleEvent } from '../ids';
import type { CallerSession } from './caller';
import { policyRefusal } from './events';
import { isVerifiedInvite, type VerifiedInvite } from './invite-store';

/** Why the host's session could not do it.
 *  `host-away`: there is no usable grant (they signed out, it expired or was revoked, or it does not
 *  cover private events); only the host signing in again helps.
 *  `unavailable`: not known, or a failure that may pass; the same request may work in a moment.
 *  `gone`: the host's server says the event or its space is not there. */
export type HostFailure = 'host-away' | 'unavailable' | 'gone';

export class InviteHostError extends Error {
	constructor(readonly reason: HostFailure) {
		super(`the host's session: ${reason}`);
		this.name = 'InviteHostError';
	}
}

/** What a PDS names a request its grant has no scope for. */
const SCOPE_MISSING: Record<string, true> = {
	ScopeMissingError: true,
	insufficient_scope: true,
	InsufficientScope: true
};
/** What it names an event, a space or a repo that is not there. */
const NOT_THERE: Record<string, true> = {
	RecordNotFound: true,
	SpaceNotFound: true,
	SpaceDeleted: true,
	RepoNotFound: true
};

/** Whether a grant is still stored for the host. The library deletes it when the host's server
 *  says it is over, so "nothing stored" is the proof that only a new sign-in helps. */
async function grantIsGone(hostDid: Did): Promise<boolean> {
	try {
		return (await getAuth().api.getGrantInfo(hostDid)) === null;
	} catch {
		return false;
	}
}

/** A failed call, sorted. Someone is told "the host must sign in again" only on proof; anything
 *  unproven is `unavailable`, so nobody is sent to act when trying again would do. */
async function sort(hostDid: Did, e: unknown): Promise<InviteHostError> {
	if (e instanceof XrpcError) {
		if (e.status === 400 && e.error && NOT_THERE[e.error]) return new InviteHostError('gone');
		if (e.status === 403 && e.error && SCOPE_MISSING[e.error]) {
			return new InviteHostError('host-away');
		}
		// A 401 also comes back when the token could not be refreshed just now, or when the host
		// signed in again since the restore.
		if (e.status !== 401) return new InviteHostError('unavailable');
	}
	// A 401, or the request never went out (refresh failed, lock busy, network).
	return new InviteHostError((await grantIsGone(hostDid)) ? 'host-away' : 'unavailable');
}

/** The longest one use of the host's session may take, with every request it makes. */
const USE_LIMIT_MS = 20_000;

/** One call with the host's session. Not exported: the two functions below are its only callers. */
async function asHost(
	invite: VerifiedInvite,
	what: string,
	call: (handle: XrpcHandle) => Promise<Record<string, unknown>>
): Promise<Record<string, unknown>> {
	// A link's row made by anything but a proven secret is refused, whatever its shape.
	if (!isVerifiedInvite(invite)) throw new TypeError('not a verified invite');
	const hostDid = invite.hostDid as Did;
	let restored;
	try {
		// Does no authorization of its own: the verified link is the authorization.
		restored = await getAuth().api.restoreSession(hostDid);
	} catch (e) {
		// Not known whether the grant is gone (storage, network, busy lock).
		console.error(`[invites] host session not restored for ${what}: ${errorKind(e)}`);
		throw new InviteHostError('unavailable');
	}
	if (!restored) throw new InviteHostError('host-away');
	const { session } = restored;
	try {
		// The host chose their server, and someone else's request is what sends atmo there: no
		// request follows a redirect, and the whole use has a time limit.
		return await call(guardedSession(session, AbortSignal.timeout(USE_LIMIT_MS)));
	} catch (e) {
		const sorted = await sort(hostDid, e);
		// The operation and the failure's kind; never the link, the host, the space or the guest.
		console.error(`[invites] ${what} failed (${sorted.reason}): ${errorKind(e)}`);
		throw sorted;
	}
}

/** 1. The event's record, from the host's own repo in the event's own space. Its address is the
 *  link's, whole: host, space key and record key. Throws `InviteHostError`. */
export async function readInvitedEvent(invite: VerifiedInvite): Promise<SpaceRecord> {
	const address = singleEvent(invite.hostDid, invite.eventKey);
	const found = await asHost(invite, 'event read', (handle) =>
		xrpc(handle, 'com.atproto.space.getRecord', {
			query: {
				space: privateEventSpace(address.host, address.spaceKey),
				repo: address.host,
				collection: EVENT_COLLECTION,
				rkey: address.rkey
			}
		})
	);
	// The host's own server, over the host's own session, so there is no MAC to check; still only
	// the record asked for is taken.
	const uri = eventUri(address);
	if (found.uri !== uri || typeof found.cid !== 'string') {
		console.error('[invites] event read answered another record');
		throw new InviteHostError('unavailable');
	}
	const value = found.value && typeof found.value === 'object' ? found.value : {};
	return { uri, cid: found.cid, rkey: address.rkey, value: value as Record<string, unknown> };
}

/** 2. Puts the guest on the event's list, to read it and to write their own answer. The guest is
 *  the request's own signed-in session, never a DID from its input. Adding someone twice changes
 *  nothing, so this can be tried again. The space's policy is read first, as before any change a
 *  host makes themselves: it was a single private event's when the link was made, and may not be
 *  any more, and membership of a space of another shape is more than an invitation to one event.
 *  Throws `InviteHostError`. */
export async function admitGuest(invite: VerifiedInvite, guest: CallerSession): Promise<void> {
	// The host is on their own event already.
	if (guest.did === invite.hostDid) return;
	const space = privateEventSpace(invite.hostDid, invite.eventKey);
	let shape: string | null = null;
	await asHost(invite, 'guest admission', async (handle) => {
		const found = await xrpc(handle, 'com.atproto.space.getSpace', { query: { space } });
		shape = policyRefusal(found.policy);
		if (shape) return {};
		return xrpc(handle, 'com.atproto.memberspace.putMembers', {
			body: { space, members: [{ did: guest.did, read: true, write: true }] }
		});
	});
	if (shape) {
		console.error(`[invites] guest not admitted: the space is ${shape}`);
		throw new InviteHostError('gone');
	}
}
