// What atmo does with a host's stored session when someone else holds a link to their event.
// Exactly four things, all written out here and nowhere else. Each is a call to the host's own
// server, as the host:
//
//   1. read that one event's record from the host's own repo in the event's space;
//   2. read who is on that one space's list, to see whether the signed-in visitor is on it
//      already. The whole list is asked for and looked through here: nothing about the visitor
//      is sent, so the host's server learns only that its own app asked;
//   3. put the signed-in guest's own DID on that one space's list, after reading that space's
//      policy to see it is still a single private event's;
//   4. read one picture from the host's own repo in that space, after reading the event's record
//      to see that it cites the picture, by CID, in a way atmo would serve.
//
// Nothing in a request chooses the account to restore, the repo or the space: they come from the
// link's row, which only a proven secret selects (`VerifiedInvite`). The person looked for or
// added is the request's own signed-in session. The one thing a request does choose is a
// picture's CID, and only among those the event's own record cites. The restored session never
// leaves this file, and is restored anew for each call: the library pins it to the grant it came
// from, and it must not outlive the request.
import type { Did } from '@atcute/lexicons';
import { guardedSession } from '#lib/spaces/server/other-servers.js';
import { getAuth } from '#lib/atproto/server/oauth.js';
import { readUpTo, type SpaceRecord } from '#lib/spaces/server/space-read.js';
import {
	answerError,
	errorKind,
	readXrpc,
	xrpc,
	XrpcError,
	type XrpcHandle
} from '#lib/spaces/server/xrpc.js';
import { EVENT_COLLECTION, eventUri, privateEventSpace, singleEvent } from '../ids';
import { citedPicture, MAX_PICTURE_BYTES } from '../pictures';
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

/** One use of the host's session. Not exported: the four functions below are its only callers. */
async function asHost<T>(
	invite: VerifiedInvite,
	what: string,
	call: (handle: XrpcHandle) => Promise<T>
): Promise<T> {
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
		// Already sorted by the call itself.
		if (e instanceof InviteHostError) throw e;
		const sorted = await sort(hostDid, e);
		// The operation and the failure's kind; never the link, the host, the space or the guest.
		console.error(`[invites] ${what} failed (${sorted.reason}): ${errorKind(e)}`);
		throw sorted;
	}
}

/** The event's record, asked of the host's own server. Its address is the link's, whole: host,
 *  space key and record key. */
async function eventRecord(invite: VerifiedInvite, handle: XrpcHandle): Promise<SpaceRecord> {
	const address = singleEvent(invite.hostDid, invite.eventKey);
	const found = await xrpc(handle, 'com.atproto.space.getRecord', {
		query: {
			space: privateEventSpace(address.host, address.spaceKey),
			repo: address.host,
			collection: EVENT_COLLECTION,
			rkey: address.rkey
		}
	});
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

/** 1. The event's record, from the host's own repo in the event's own space. Throws
 *  `InviteHostError`. */
export async function readInvitedEvent(invite: VerifiedInvite): Promise<SpaceRecord> {
	return asHost(invite, 'event read', (handle) => eventRecord(invite, handle));
}

/** The most the host's server gives in one answer. */
const MEMBERS_PAGE = 1000;
/** Past this many pages, a visitor is not looked for any further. */
const MAX_MEMBER_PAGES = 5;

/** 2. Whether the signed-in visitor is on the event's list now, so someone the host took off it is
 *  not. The list is read page by page as the host and looked through here. The visitor's DID is
 *  compared on this side and goes into no request: the host's server must not learn who opened a
 *  link, and a lookup by DID would tell it. The visitor is the request's own signed-in session,
 *  never a DID from its input. Past the page limit the answer is no, and they see what a
 *  stranger sees. Throws `InviteHostError`. */
export async function isOnGuestList(
	invite: VerifiedInvite,
	visitor: CallerSession
): Promise<boolean> {
	const space = privateEventSpace(invite.hostDid, invite.eventKey);
	return asHost(invite, 'guest list read', async (handle) => {
		let cursor: string | undefined;
		for (let page = 0; page < MAX_MEMBER_PAGES; page++) {
			const found = await xrpc(handle, 'com.atproto.memberspace.listMembers', {
				query: { space, limit: String(MEMBERS_PAGE), ...(cursor ? { cursor } : {}) }
			});
			const members = Array.isArray(found.members) ? found.members : [];
			for (const member of members) {
				const one = member as { did?: unknown; read?: unknown } | null;
				if (one?.did === visitor.did) return one.read === true;
			}
			cursor = typeof found.cursor === 'string' ? found.cursor : undefined;
			if (!cursor || members.length === 0) return false;
		}
		return false;
	});
}

/** 3. Puts the guest on the event's list, to read it and to write their own answer. The guest is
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
		if (shape) return;
		await xrpc(handle, 'com.atproto.memberspace.putMembers', {
			body: { space, members: [{ did: guest.did, read: true, write: true }] }
		});
	});
	if (shape) {
		console.error(`[invites] guest not admitted: the space is ${shape}`);
		throw new InviteHostError('gone');
	}
}

const GET_BLOB = 'com.atproto.space.getBlob';

/** 4. One of the event's pictures, as bytes, from the host's own repo in the event's space. The
 *  event's record is read first, and only a picture it cites under this CID, in a way atmo would
 *  serve (an image type that never runs, within the size limit), is asked for: the CID is the one
 *  thing here that a request chooses, and it chooses among those. Null for a CID the event does
 *  not cite, and for a blob the host's server does not have or that is too long. `type` is the
 *  record's, from the allowed image types, never what the host's server sends. Throws
 *  `InviteHostError`. */
export async function readInvitedPicture(
	invite: VerifiedInvite,
	cid: string
): Promise<{ bytes: Uint8Array<ArrayBuffer>; type: string } | null> {
	const space = privateEventSpace(invite.hostDid, invite.eventKey);
	return asHost(invite, 'picture read', async (handle) => {
		const event = await eventRecord(invite, handle);
		const picture = citedPicture(event.value.media, cid);
		if (!picture) return null;
		// The CID as the record has it, which `citedPicture` matched and checked.
		const query = new URLSearchParams({
			space,
			repo: invite.hostDid,
			cid: picture.content.ref.$link
		});
		const res = await handle(`/xrpc/${GET_BLOB}?${query}`, { method: 'GET' });
		if (!res.ok) {
			const answer = await readXrpc(res);
			const error = answer.ok ? null : answer.error;
			// Only these say the blob isn't there; anything else is sorted as a failure.
			if (res.status === 404 || (res.status === 400 && error === 'BlobNotFound')) return null;
			throw answerError(GET_BLOB, { status: res.status, error });
		}
		const bytes = await readUpTo(res, MAX_PICTURE_BYTES);
		return bytes && { bytes, type: picture.content.mimeType };
	});
}
