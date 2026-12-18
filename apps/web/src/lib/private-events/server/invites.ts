// Invite links, end to end: a host makes and revokes them, and someone holding one opens it and
// answers through it. What is done with the host's session for a link's holder is in
// ./invite-host.ts, and only there.
import { env } from 'cloudflare:workers';
import { dev } from '$app/env';
import type { Cookies } from '@sveltejs/kit';
import type { Did } from '@atcute/lexicons';
import type { GrantInfo } from '@svelte-atproto/oauth/server';
import type { RichTextDocument } from '@atmo-dev/kit/richtext';
import { privatePresentation } from '#lib/event-pages/private.js';
import { getAuth } from '#lib/atproto/server/oauth.js';
import { getProfileBlobUrl, type FlatEventRecord } from '#lib/contrail.js';
import { parseEventDescription } from '#lib/server/event-description.js';
import { errorKind } from '#lib/spaces/server/xrpc.js';
import {
	eventUri,
	privateEventPath,
	singleEvent,
	type EventAddress,
	type RsvpStatus
} from '../ids';
import { isPictureCid } from '../pictures';
import { holdsGuestGrant } from '../scopes';
import { callerSession, type CallerSession } from './caller';
import {
	flatEvent,
	namePeople,
	ownPrivateSpace,
	PrivateEventRefused,
	putPrivateRsvp,
	readPrivateEventForEdit,
	withoutSelfLoading
} from './events';
import {
	acceptingReplies,
	invitedReply,
	admitGuest,
	InviteHostError,
	isOnGuestList,
	readInvitedEvent,
	readInvitedPicture,
	type HostFailure
} from './invite-host';
import {
	createInvite,
	isInviteId,
	listInvites,
	PENDING_MAX_AGE_SECONDS,
	pendingToken,
	revokeInvites,
	TooManyInviteLinks,
	verifyInvite,
	verifyPendingInvite,
	type InviteLinkInfo,
	type VerifiedInvite
} from './invite-store';
import { invitesDb } from './invites-db';
import { recoverInvite, recoveryStatus, retainNewInvite } from './invite-copies';
import { PENDING_COOKIE, PENDING_COOKIE_FLAGS, RECEIPT_COOKIE } from './pending-cookie';
import {
	externalRsvpOnly,
	guestResponsesAllowed,
	guestResponsesEnabled,
	type GuestAction,
	type GuestOffer
} from '../guest-responses';
import { enabledFor, receiptHash, slot } from './guest-store';
import { verifiedHandle } from './people';

/** What a request brings: its own session, its cookies and where it comes from. */
export interface InviteRequest {
	locals: { session?: App.Locals['session'] };
	cookies: Pick<Cookies, 'get' | 'set' | 'delete'>;
	getClientAddress(): string;
}

// ── For the host ───────────────────────────────────────────────────────────────────────────────

/** An event with no end is taken to last this long, for the estimate below. */
const ASSUMED_LENGTH_MS = 24 * 60 * 60 * 1000;

/** Whether the host's stored grant can be expected to last until `until`. An estimate and no
 *  more: the library knows when the grant was issued, and assumes the limits of the reference
 *  server (a grant ends 2 years after sign-in), which the host's server may not share. It also
 *  assumes the grant keeps being used: unused for the refresh limit (3 months there), it ends
 *  early. Every use of a link and every visit by the host is such a use. And the host can sign
 *  out or revoke access at any time. A link's page says what happened when one of those does.
 *  `sign-in`: a new sign-in would probably last. `too-far`: not even that would. */
export function grantLasts(
	grant: GrantInfo | null,
	until: number,
	now: number
): 'probably' | 'sign-in' | 'too-far' {
	const usable = grant?.estimate.usableUntilIfRefreshed?.getTime();
	if (usable !== undefined && usable > until) return 'probably';
	if (grant?.refreshable && now + grant.assumed.session <= until) return 'too-far';
	return 'sign-in';
}

export type MadeInvite =
	| { state: 'made'; url: string; link: InviteLinkInfo }
	/** The host's sign-in probably ends before the event does. */
	| { state: 'sign-in' | 'too-far' }
	| { state: 'too-many' };

async function hostEvent(caller: CallerSession, rkey: string) {
	// With their own access, so the event is theirs and is there.
	const event = await readPrivateEventForEdit(caller, rkey).catch((e) => {
		if (e instanceof PrivateEventRefused) throw e;
		console.error(`[invites] event unread for a link: ${errorKind(e)}`);
		throw new PrivateEventRefused('unchecked');
	});
	if (!event || event.did !== caller.did || event.rkey !== rkey)
		throw new PrivateEventRefused('no-event');
	// As before any change to its list: a link lets people onto the whole space, so the space must
	// be a single private event's own.
	await ownPrivateSpace(caller, rkey, 'no-event');
	return event;
}

/** An existing link, never a replacement. No restored session, pending proof or client-supplied host. */
export async function copyInviteLink(
	caller: CallerSession,
	{ rkey, id }: { rkey: string; id: string },
	origin: string
): Promise<{ url: string }> {
	await hostEvent(caller, rkey);
	const secret = await invitesDb()
		.then((db) => recoverInvite(db, { hostDid: caller.did, eventKey: rkey, id }))
		.catch(() => null);
	if (!secret) throw new PrivateEventRefused('unchecked');
	return { url: `${origin}/invite/${id}#${secret}` };
}

export async function createInviteLink(
	caller: CallerSession,
	rkey: string,
	origin: string,
	now = Date.now()
): Promise<MadeInvite> {
	const event = await hostEvent(caller, rkey);
	const ends = Date.parse(event.endsAt ?? '');
	const until = Number.isFinite(ends) ? ends : Date.parse(event.startsAt) + ASSUMED_LENGTH_MS;
	const grant = await getAuth()
		.api.getGrantInfo(caller.did as Did)
		.catch((e) => {
			console.error(`[invites] grant unread for a new link: ${errorKind(e)}`);
			throw new PrivateEventRefused('unchecked');
		});
	const lasts = grantLasts(grant, until, now);
	if (lasts !== 'probably') return { state: lasts };

	try {
		const db = await invitesDb();
		const address = { hostDid: caller.did, eventKey: rkey };
		const made = await createInvite(db, address, now);
		const recovery = await retainNewInvite(db, { ...address, id: made.id }, made.secret);
		return {
			state: 'made',
			url: `${origin}/invite/${made.id}#${made.secret}`,
			link: { id: made.id, createdAt: made.createdAt, recovery }
		};
	} catch (e) {
		if (e instanceof TooManyInviteLinks) return { state: 'too-many' };
		console.error(`[invites] link not made: ${errorKind(e)}`);
		throw new PrivateEventRefused('unchecked');
	}
}

/** The caller's own links to one of their events that still work; null when they couldn't be read. */
export async function inviteLinksOf(
	caller: CallerSession,
	rkey: string
): Promise<InviteLinkInfo[] | null> {
	try {
		const db = await invitesDb();
		const links = await listInvites(db, { hostDid: caller.did, eventKey: rkey });
		return await recoveryStatus(db, links);
	} catch (e) {
		console.error(`[invites] links unread: ${errorKind(e)}`);
		return null;
	}
}

/** Stops one of the caller's own links, or with no `id` all of them for the event. People who
 *  already joined through it stay on the list. */
export async function revokeInviteLinks(
	caller: CallerSession,
	input: { rkey: string; id?: string }
): Promise<void> {
	try {
		await revokeInvites(await invitesDb(), {
			hostDid: caller.did,
			eventKey: input.rkey,
			...(input.id === undefined ? {} : { id: input.id })
		});
	} catch (e) {
		console.error(`[invites] link not revoked: ${errorKind(e)}`);
		throw new PrivateEventRefused('unchecked');
	}
}

// ── For someone holding a link ─────────────────────────────────────────────────────────────────

/** Why a link shows no event. `invalid` is one answer for a link that is malformed, unknown,
 *  wrong or revoked. `busy` is a rate limit. The rest are `HostFailure`. */
export type InviteProblem = 'invalid' | 'busy' | HostFailure;

export interface InvitedEvent {
	state: 'event';
	eventData: FlatEventRecord;
	description: RichTextDocument | null;
	actorDid: string;
	rkey: string;
	hostProfile: { did: string; handle?: string; displayName?: string; avatar?: string };
	/** Whether the signed-in person's sign-in covers private events; null when signed out. */
	granted: boolean | null;
	guestOffer?: GuestOffer;
}

export type InviteView =
	| { state: InviteProblem }
	/** The host, or someone on the list already: their own page of the event is the place to be. */
	| { state: 'member'; href: string }
	| InvitedEvent;

export type InviteAnswer =
	| { state: InviteProblem | 'signed-out' | 'no-grant' }
	/** On the list now, but the answer was not saved: the event's own page takes it from here. */
	| { state: 'not-saved'; href: string }
	| { state: 'answered'; href: string };

// Two limits, counted at different moments.
//
// The per-person one (their account, or signed out their address) counts every attempt, before
// anything is looked up: it bounds what an attempt can cost, which without a proven link is one
// read of the links' database.
//
// The per-link one counts only uses of a link that was proven, by its secret or by a pending
// invitation, and counts them before the host's session is touched: it is there to protect that
// session and the host's server. A link's id is not secret (it is in the address's path, so in
// chat previews and browser history), and counting unproven attempts against it would let anyone
// who knows the id alone keep the link answering "too many tries" for the people invited. Guessing
// the secret needs no limit of its own: it has 256 random bits.
//
// Keys are never logged.

type Limited = 'ok' | 'busy' | 'unavailable';

/** Outside development a missing limiter refuses every use, before anything is counted or looked
 *  up, since a link's use reaches for the host's session. */
function limitersBound(): boolean {
	if (dev || (env.INVITE_PERSON_RATE_LIMITER && env.INVITE_LINK_RATE_LIMITER)) return true;
	console.error('[invites] a rate limiter is not bound');
	return false;
}

async function withinLimit(limiter: RateLimit | undefined, key: string): Promise<Limited> {
	// Only in development: `limitersBound` has refused otherwise.
	if (!limiter) return 'ok';
	try {
		return (await limiter.limit({ key })).success ? 'ok' : 'busy';
	} catch (e) {
		console.error(`[invites] rate limit unchecked: ${errorKind(e)}`);
		return 'unavailable';
	}
}

/** Who the per-person limit counts: the account, or signed out the address. */
function personKey(request: InviteRequest, caller: CallerSession | null): string {
	if (caller) return `did:${caller.did}`;
	try {
		return `ip:${request.getClientAddress()}`;
	} catch {
		return 'ip:unknown';
	}
}

/** The link, proven by its secret, or without one by the pending invitation this browser got when
 *  it showed the secret before signing in. Proving a link leaves nothing behind: the pending
 *  invitation is left only by an open that ends in showing the event (`leavePending`). */
async function prove(
	request: InviteRequest,
	id: string,
	secret: string | null
): Promise<VerifiedInvite | null> {
	const db = await invitesDb();
	if (secret !== null) return verifyInvite(db, id, secret);
	const [pendingId, ...token] = (request.cookies.get(PENDING_COOKIE) ?? '').split('.');
	if (pendingId !== id) return null;
	return verifyPendingInvite(db, id, token.join('.'), env.COOKIE_SECRET);
}

/** Leaves the pending invitation with a browser that showed the link's secret and is now shown
 *  the event: what lets it come back from a sign-in, and load the event's pictures, without the
 *  secret. HttpOnly, and never in an address: the fragment does not survive a sign-in. */
async function leavePending(request: InviteRequest, id: string, invite: VerifiedInvite) {
	const token = await pendingToken(invite, env.COOKIE_SECRET);
	request.cookies.set(PENDING_COOKIE, `${id}.${token}`, {
		...PENDING_COOKIE_FLAGS,
		maxAge: PENDING_MAX_AGE_SECONDS
	});
}

/** Ends it: for someone the event's own page is the place for, who needs no invitation. */
function endPending(request: InviteRequest) {
	request.cookies.delete(PENDING_COOKIE, PENDING_COOKIE_FLAGS);
}

type Proof =
	| { invite: VerifiedInvite; caller: CallerSession | null }
	| { state: 'invalid' | 'busy' | 'unavailable' };

async function check(
	request: InviteRequest,
	input: { id: string; secret: string | null }
): Promise<Proof> {
	// Nothing is looked up, counted or restored for what is not a link's id.
	if (!isInviteId(input.id)) return { state: 'invalid' };
	if (!limitersBound()) return { state: 'unavailable' };
	const caller = await callerSession(request.locals.session ?? null);
	const person = await withinLimit(env.INVITE_PERSON_RATE_LIMITER, personKey(request, caller));
	if (person !== 'ok') return { state: person };
	let invite: VerifiedInvite | null;
	try {
		invite = await prove(request, input.id, input.secret);
	} catch (e) {
		console.error(`[invites] link unchecked: ${errorKind(e)}`);
		return { state: 'unavailable' };
	}
	// One answer for every link that is not proven, and none of them counts against any link.
	if (!invite) return { state: 'invalid' };
	// Proven: from here on the host's session may be used, so this use counts against the link.
	const link = await withinLimit(env.INVITE_LINK_RATE_LIMITER, `link:${input.id}`);
	if (link !== 'ok') return { state: link };
	return { invite, caller };
}

async function eventPath(address: EventAddress): Promise<string> {
	return privateEventPath((await verifiedHandle(address.host)) ?? address.host, address.rkey);
}

/** What a link shows: the event, read with the host's session, and never who else is invited or
 *  has answered. Opening a link changes nothing anywhere: only an answer adds someone. And it
 *  never uses the visitor's own session: a read with their access would show the host's server
 *  who they are, when all they did was open a link.
 *
 *  Someone signed in who is on the list already is sent to the event's own page, where their
 *  answer and the guest list are. Whether they are is asked of the host's server as the host, for
 *  the whole list, and looked up here: that server learns nothing about who opened the link, and
 *  sees the same requests from everyone who is not on the list, signed in or not. Their visit to
 *  the event's page then uses their own access, as any guest's visit does.
 *
 *  The pending invitation is left only when the event is shown, and ended for someone sent on to
 *  the event's own page. */
export async function openInvite(
	request: InviteRequest,
	input: { id: string; secret: string | null; presentation?: boolean }
): Promise<InviteView> {
	const proof = await check(request, input);
	if ('state' in proof) return proof;
	const { invite, caller } = proof;
	const address = singleEvent(invite.hostDid, invite.eventKey);
	if (caller?.did === address.host) {
		endPending(request);
		return { state: 'member', href: await eventPath(address) };
	}

	let record;
	try {
		// Read for everyone, signed in or not, so that the host's server sees the same requests
		// from every opener who is not on the list.
		if (await isOnGuestList(invite, caller)) {
			endPending(request);
			return { state: 'member', href: await eventPath(address) };
		}
		record = await readInvitedEvent(invite);
	} catch (e) {
		if (e instanceof InviteHostError) return { state: e.reason };
		throw e;
	}
	const flat = flatEvent(invite.hostDid, record);
	if (!flat) return { state: 'gone' };
	// Whoever opens a link has not chosen to be seen by anyone yet: nothing the host put in the
	// record may make their browser ask another service for something by itself.
	const event = withoutSelfLoading(flat, { streams: true });
	// Its pictures stay, those atmo serves itself: the page loads them from this link's own route
	// (`readInvitePicture`), never from the route for people on the list.

	const host = (await namePeople([invite.hostDid])).get(invite.hostDid);
	const avatar = getProfileBlobUrl(invite.hostDid, host?.value?.avatar);
	// Only now, with the event about to be shown, and only for a secret shown in this request: a
	// pending invitation is not made longer by being used.
	if (input.secret !== null) await leavePending(request, input.id, invite);
	return {
		state: 'event',
		eventData: event,
		description: parseEventDescription(event),
		actorDid: invite.hostDid,
		rkey: invite.eventKey,
		hostProfile: {
			did: invite.hostDid,
			...(host?.handle ? { handle: host.handle } : {}),
			...(host?.value?.displayName ? { displayName: host.value.displayName } : {}),
			...(avatar ? { avatar } : {})
		},
		granted: caller ? holdsGuestGrant(caller.scope) : null,
		// Defer receipt creation and lookup until the native handoff. This hint can
		// only suppress an offer, never authorize one. Keep native fallbacks usable.
		...(guestResponsesAllowed(invite.hostDid) &&
		acceptingReplies(event) &&
		!(input.presentation && privatePresentation(event, invite.hostDid, invite.eventKey))
			? await offerReply(request, invite, record.cid, externalRsvpOnly(event)).catch(() => ({}))
			: {})
	};
}

function receipt(request: InviteRequest) {
	const value = request.cookies.get(RECEIPT_COOKIE);
	return value && /^[a-f0-9-]{72}$/.test(value) ? value : null;
}

// Establish the cookie before any save, not in its possibly lost response. Opening an offer
// never sends the host a browser-specific lookup. Only an explicit action does that.
async function offerReply(
	request: InviteRequest,
	invite: VerifiedInvite,
	cid: string,
	external: boolean
) {
	const db = await invitesDb();
	if (!(await enabledFor(db, invite, cid))) return {};
	const secret = receipt(request);
	const hasReceipt = !!secret && !!(await slot(db, invite, await receiptHash(secret, invite)));
	// Older builds allowed replies on external events. Keep cancellation available.
	if (external && !hasReceipt) return {};
	if (!secret)
		request.cookies.set(RECEIPT_COOKIE, crypto.randomUUID() + crypto.randomUUID(), {
			...PENDING_COOKIE_FLAGS,
			maxAge: 365 * 86400
		});
	return { guestOffer: { cid, hasReceipt } };
}

export async function guestResponse(
	request: InviteRequest,
	input: { id: string; secret: string | null; cid: string; reply: GuestAction }
) {
	if (!guestResponsesEnabled()) return { state: 'invalid' } as const;
	const proof = await check(request, input);
	if ('state' in proof) return proof;
	if (!guestResponsesAllowed(proof.invite.hostDid)) return { state: 'invalid' } as const;
	const secret = receipt(request);
	if (!secret) return { state: 'invalid' } as const;
	try {
		const { invite } = proof;
		const reply = await invitedReply(
			invite,
			await invitesDb(),
			await receiptHash(secret, invite),
			input.cid,
			input.reply,
			async () => {
				const again = await prove(request, input.id, input.secret);
				return again?.hostDid === invite.hostDid && again.eventKey === invite.eventKey;
			}
		);
		if (reply === 'reply-permission') return { state: reply } as const;
		return { state: 'ok', reply } as const;
	} catch (e) {
		return { state: e instanceof InviteHostError ? e.reason : 'unavailable' } as const;
	}
}

/** An answer through a link, in two steps that can each be tried again: the host's session puts
 *  the signed-in person on the event's list, then their own session writes their answer into their
 *  own repo. Any answer, "Not going" too, leaves them on the list. */
export async function answerInvite(
	request: InviteRequest,
	input: { id: string; secret: string | null; status: RsvpStatus; cid: string | null }
): Promise<InviteAnswer> {
	if (!request.locals.session) return { state: 'signed-out' };
	const proof = await check(request, input);
	if ('state' in proof) return proof;
	const { invite, caller } = proof;
	// Their session could not be read just now.
	if (!caller) return { state: 'unavailable' };
	const address = singleEvent(invite.hostDid, invite.eventKey);
	// Without it their server refuses the answer, and they would be on the list for nothing.
	if (caller.did !== address.host && !holdsGuestGrant(caller.scope)) return { state: 'no-grant' };

	try {
		await admitGuest(invite, caller);
	} catch (e) {
		if (e instanceof InviteHostError) return { state: e.reason };
		throw e;
	}

	// On the list from here on, so the event's own page is theirs and the pending invitation is done.
	endPending(request);
	const href = await eventPath(address);
	try {
		await putPrivateRsvp(caller, address, { status: input.status, cid: input.cid });
	} catch (e) {
		if (!(e instanceof PrivateEventRefused)) {
			console.error(`[invites] answer not saved: ${errorKind(e)}`);
		}
		return { state: 'not-saved', href };
	}
	return { state: 'answered', href };
}

/** What a picture request gets. `none` is one answer for a link that is not proven and for a
 *  picture the event does not cite. `unchanged` is for a browser that holds the picture already. */
export type InvitePicture =
	| { state: 'picture'; bytes: Uint8Array<ArrayBuffer>; type: string }
	| { state: 'unchanged' | 'none' | 'busy' | 'unavailable' };

/** One of the event's pictures, for an invite link's page. An image request carries no fragment,
 *  so what proves the link is the pending invitation, the cookie a browser got when it showed the
 *  link's secret: the picture is there for as long as that is (half an hour from opening the
 *  link), and stops with the link. Once someone has answered, the cookie is gone and they are on
 *  the list, where the event's own page serves its pictures with their own access.
 *
 *  Limits, so that a page's pictures cost its link nothing: each request counts against the
 *  person, under a key of its own, apart from opening and answering. A proven request that is
 *  about to use the host's session counts against the link, also under a key of its own. A browser
 *  that has the picture already (`held`) is told so without the host's session, and counts against
 *  no link. */
export async function readInvitePicture(
	request: InviteRequest,
	input: { id: string; cid: string; held: boolean; eventCid?: string; uri?: string }
): Promise<InvitePicture> {
	if (!isInviteId(input.id) || !isPictureCid(input.cid)) return { state: 'none' };
	if (!limitersBound()) return { state: 'unavailable' };
	const caller = await callerSession(request.locals.session ?? null);
	const person = await withinLimit(
		env.INVITE_PERSON_RATE_LIMITER,
		`pictures:${personKey(request, caller)}`
	);
	if (person !== 'ok') return { state: person };
	let invite: VerifiedInvite | null;
	try {
		// Never by a secret: an address must not carry one.
		invite = await prove(request, input.id, null);
	} catch (e) {
		console.error(`[invites] link unchecked for a picture: ${errorKind(e)}`);
		return { state: 'unavailable' };
	}
	if (!invite) return { state: 'none' };
	if (
		input.eventCid !== undefined &&
		input.uri !== eventUri(singleEvent(invite.hostDid, invite.eventKey))
	)
		return { state: 'none' };
	// The link still stands, and a CID names the same bytes for good.
	if (input.held && input.eventCid === undefined) return { state: 'unchanged' };
	const link = await withinLimit(env.INVITE_LINK_RATE_LIMITER, `link-pictures:${input.id}`);
	if (link !== 'ok') return { state: link };
	try {
		const found = await readInvitedPicture(invite, input.cid, input.eventCid);
		return found ? { state: 'picture', ...found } : { state: 'none' };
	} catch (e) {
		// The page says why a link does not work; a picture is just not there for now.
		if (e instanceof InviteHostError)
			return { state: e.reason === 'gone' ? 'none' : 'unavailable' };
		throw e;
	}
}
