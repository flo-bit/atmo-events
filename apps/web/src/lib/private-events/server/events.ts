// A person's private event: written to a space on their own PDS, and read directly from the PDS
// with each person's own access, so the PDS alone decides who sees it. It never reaches the index
// or a public URL. A single event has a space of its own, under the event's key, so each one has
// its own guest list.
import * as v from '@atcute/lexicons/validations';
import {
	buildAttendee,
	getProfileBlobUrl,
	type AttendeeInfo,
	type FlatEventRecord
} from '#lib/contrail.js';
import { privateCreatorAllowed } from '#lib/event-pages/creators.js';
import { privatePresentation } from '#lib/event-pages/private.js';
import { eventPage, pinned, type PageRef } from '#lib/event-pages/page.js';
import { authorizePage, type Change } from '#lib/event-pages/answer.server.js';
import { actorToDid } from '#lib/actor.js';
import { listedCalendarKind } from '#lib/groups/server/listed-calendar.js';
import { myGroupEvents } from '#lib/groups/server/your-group-events.js';
import { timeLimitedNetwork } from '#lib/spaces/server/other-servers.js';
import { isGroupsError } from '@atmo-dev/groups';
import {
	credentialSpaceReader,
	isSpaceAccessDenied,
	type SpaceReader,
	type SpaceRecord
} from '#lib/spaces/server/space-read.js';
import { errorKind, isRecordNotFound, xrpc, XrpcError } from '#lib/spaces/server/xrpc.js';
import { parseSpaceUri } from '#lib/spaces/uri.js';
import { parseStreamplaceLink } from '@atmo-dev/kit/streamplace-data';
import { mainSchema as eventSchema } from '../../../lexicon-types/types/community/lexicon/calendar/event';
import {
	EVENT_COLLECTION,
	eventSpace,
	eventUri,
	PRIVATE_CALENDAR_TYPE,
	privateEventPath,
	privateEventSpace,
	RSVP_COLLECTION,
	RSVP_STATUSES,
	singleEvent,
	type EventAddress,
	type RsvpStatus
} from '../ids';
import { citedPicture, currentCover, isPicture, MAX_PICTURE_BYTES } from '../pictures';
import { holdsGuestGrant, holdsHostGrant } from '../scopes';
import type { CallerSession } from './caller';
import { guestResponsesAllowed, privateInvitationHost } from '../guest-responses';
import { forgetReplies, prepareReplyEdit } from './guest-store';
import { invitesDb } from './invites-db';
import { publicProfiles, verifiedHandle } from './people';
import { readPrivateEventPageFromProjection } from './event-page-projection';
import { isEventImage, MAX_MEDIA, shownPicture } from './projection-record';
import {
	eventFromProjection,
	eventPictureFromProjection,
	eventsInSpaces
} from './projection-reads';
import {
	forgetSpace,
	projectionOn,
	refreshMembers,
	revokeGuest,
	syncInBackground,
	syncOwnWrite
} from './projection';

/** After a write that went through, brings the projection up to date, when it is on. A failure here
 *  is not the write's: the next page view catches up. */
async function afterWrite(what: string, work: () => Promise<void>): Promise<void> {
	if (!projectionOn()) return;
	await work().catch((e) => {
		console.info(`[private-events] projection not updated after ${what}: ${errorKind(e)}`);
	});
}

const REFUSALS = {
	'no-grant': "atmo doesn't have your permission for this yet, so nothing changed.",
	'not-an-event': 'That is not a valid event, so nothing was saved.',
	'not-private': 'That space can be read by more than its guests, so nothing was saved.',
	'not-single': "That space isn't a single event's own, so nothing changed.",
	'no-event': "This event isn't there for you anymore, so nothing was saved.",
	changed: 'This event changed since you opened it. Reload to see the latest, then answer again.',
	unchecked: "That couldn't be saved just now. Try again shortly.",
	refused: "Your server didn't take the change, so nothing changed.",
	'no-such-person': "No one with that handle was found, so they weren't added.",
	'own-event': "You're the host, so you're already on your own event."
} as const;

/** In words a page can show; a PDS's own message is never kept. */
export class PrivateEventRefused extends Error {
	constructor(readonly reason: Refusal) {
		super(REFUSALS[reason]);
		this.name = 'PrivateEventRefused';
	}
}

function requireHost(caller: CallerSession): void {
	if (!holdsHostGrant(caller.scope, caller.did)) throw new PrivateEventRefused('no-grant');
}

/** Writes to the person's own PDS. If that fails, the page is told in our words, and the log gets
 *  only `failed` and the failure's kind. Every log here names an operation and never a person, a
 *  space or an event, so none can tell who is invited to what. */
async function write(
	caller: CallerSession,
	nsid: string,
	body: Record<string, unknown>,
	failed: string
) {
	try {
		return await xrpc(caller.handle, nsid, { body });
	} catch (e) {
		console.error(`[private-events] ${failed}: ${errorKind(e)}`);
		throw new PrivateEventRefused('refused');
	}
}

function isAlreadyThere(e: unknown): boolean {
	return e instanceof XrpcError && e.error === 'SpaceAlreadyExists';
}

function isGone(e: unknown): boolean {
	return e instanceof XrpcError && (e.error === 'SpaceNotFound' || e.error === 'SpaceDeleted');
}

export type Refusal = keyof typeof REFUSALS;

/** Checks a space of the caller's own: a write into a space that was never made succeeds anyway,
 *  and one that lets everyone read would publish what is written there. atmo never has a server
 *  show a space's people to everyone on it, so a space that does was made by something else under
 *  the same type, and is not a single event's. */
async function checkPrivateSpace(
	caller: CallerSession,
	spaceKey: string,
	whenGone: Refusal
): Promise<string> {
	const space = privateEventSpace(caller.did, spaceKey);
	const found = await xrpc(caller.handle, 'com.atproto.space.getSpace', {
		query: { space }
	}).catch((e) => {
		if (isGone(e)) throw new PrivateEventRefused(whenGone);
		throw e;
	});
	const refused = policyRefusal(found.policy);
	if (refused) throw new PrivateEventRefused(refused);
	return space;
}

/** Why a space's policy, as `getSpace` gives it, is not a single private event's; null when it is.
 *  One that anyone can read would publish what is written there. atmo never has a server show a
 *  space's people to everyone on it, so one that does was made by something else under the same
 *  type, and is not a single event's. */
export function policyRefusal(value: unknown): 'not-private' | 'not-single' | null {
	const policy = value as
		{ $type?: unknown; publicRead?: unknown; publishMembers?: unknown } | null | undefined;
	if (policy?.$type !== 'com.atproto.memberspace.policy' || policy.publicRead === true) {
		return 'not-private';
	}
	return policy.publishMembers === true ? 'not-single' : null;
}

/** Makes a space of the caller's own if need be, then checks it. */
async function ensurePrivateSpace(caller: CallerSession, spaceKey: string): Promise<string> {
	try {
		await xrpc(caller.handle, 'com.atproto.space.createSpace', {
			body: {
				spaceType: PRIVATE_CALENDAR_TYPE,
				skey: spaceKey,
				policy: { $type: 'com.atproto.memberspace.policy', publishPolicy: true }
			}
		});
	} catch (e) {
		if (!isAlreadyThere(e)) throw e;
	}
	return checkPrivateSpace(caller, spaceKey, 'refused');
}

/** What `flatEvent` leaves out of every page's copy, put back from the stored record, so an edit
 *  made from that copy keeps it. Not `media`: the edit page shows the pictures, so what it sends is
 *  what the host left there, and a picture they removed stays removed. */
function keepUnshown(record: Record<string, unknown>, stored: Record<string, unknown> | undefined) {
	if (!stored) return;
	if (stored.poster !== undefined) record.poster = stored.poster;
	const images = Array.isArray(stored.uris) ? stored.uris.filter(isEventImage) : [];
	if (images.length > 0) {
		record.uris = [...(Array.isArray(record.uris) ? record.uris : []), ...images];
	}
}

/** Each item an image blob atmo would serve, as the editor sends one it uploaded. */
function arePictures(media: unknown): boolean {
	return media === undefined || (Array.isArray(media) && media.every(isPicture));
}

// A successful write may already be committed even if the PDS omitted its CID.
// Return no usable version rather than coercing it or adopting a later reader's edit.
function savedEventCid(saved: Record<string, unknown>, address: EventAddress) {
	if (saved.uri !== undefined && saved.uri !== eventUri(address)) return '';
	return typeof saved.cid === 'string' ? saved.cid : '';
}

function settingNotUpdated() {
	console.info('[private-events] guest setting unavailable');
}

/** Only an authenticated edit of a live host record establishes continuity. */
async function prepareReplySetting(host: string, key: string, stored: SpaceRecord | null) {
	if (!privateInvitationHost(host)) return;
	if (!stored) {
		// Do not reuse an address until even an identical recreation is safe.
		const cleanup = invitesDb().then((db) => forgetReplies(db, host, key));
		await (guestResponsesAllowed(host) ? cleanup : cleanup.catch(settingNotUpdated));
		return;
	}
	if (!guestResponsesAllowed(host)) return;
	if (!stored.cid || stored.uri !== eventUri(singleEvent(host, key)) || !flatEvent(host, stored))
		throw new PrivateEventRefused('unchecked');
	// An unavailable optional database must not prevent editing an existing event.
	return invitesDb()
		.then((db) => prepareReplyEdit(db, host, key, stored.cid))
		.catch(settingNotUpdated);
}

/** The event, with the pictures the page sends; an edit keeps the outside image stored. It gets a
 *  space of its own. */
export async function savePrivateEvent(
	caller: CallerSession,
	input: {
		rkey: string;
		record: Record<string, unknown>;
	}
): Promise<{ uri: string; cid: string }> {
	requireHost(caller);
	const record: Record<string, unknown> = { ...input.record, $type: EVENT_COLLECTION };
	// Ordinary event edits cannot change the invitation.
	if (record.atmoLinkPreview !== undefined) throw new PrivateEventRefused('not-an-event');
	const echoed = record.atmoPage !== undefined;
	delete record.atmoPage;
	// A PDS doesn't validate a space record at all.
	if (!v.safeParse(eventSchema, record).ok || !arePictures(record.media)) {
		throw new PrivateEventRefused('not-an-event');
	}
	const address = singleEvent(caller.did, input.rkey);
	const reader = credentialSpaceReader(caller);
	try {
		// Kit carries extension fields through edits. An echo can only refer to an
		// existing event: never create a new Space for a proposed page.
		const space = echoed
			? await checkPrivateSpace(caller, address.spaceKey, 'not-an-event')
			: await ensurePrivateSpace(caller, address.spaceKey);
		// From the PDS even with the projection on: its copy can be behind, and what an edit keeps
		// must be what is stored now.
		const stored = await reader.get({
			space,
			repo: caller.did,
			collection: EVENT_COLLECTION,
			rkey: address.rkey
		});
		if (echoed) {
			const previous = eventPage(stored?.value, caller.did);
			const submitted = eventPage(input.record, caller.did);
			if (!previous || previous.uri !== submitted?.uri || previous.cid !== submitted.cid)
				throw new PrivateEventRefused('not-an-event');
		}
		keepUnshown(record, stored?.value);
		if (stored?.value.atmoPage !== undefined) record.atmoPage = stored.value.atmoPage;
		const advance = await prepareReplySetting(caller.did, address.rkey, stored);
		const saved = await xrpc(caller.handle, 'com.atproto.space.putRecord', {
			body: {
				space,
				repo: caller.did,
				collection: EVENT_COLLECTION,
				rkey: address.rkey,
				record
			}
		});
		const cid = savedEventCid(saved, address);
		await advance?.(cid).catch(settingNotUpdated);
		await afterWrite('an event save', () => syncOwnWrite(caller, space));
		return { uri: eventUri(address), cid };
	} catch (e) {
		if (e instanceof PrivateEventRefused) throw e;
		console.error(`[private-events] event not saved: ${errorKind(e)}`);
		throw new PrivateEventRefused('refused');
	}
}

/** Spaces have no swapRecord. Check the version immediately before writing the original
 * record, not the editor's filtered copy. Never create a Space for a design change. */
export async function savePrivateDesign(
	caller: CallerSession,
	rkey: string,
	cid: string,
	pin: PageRef | null
) {
	requireHost(caller);
	if (!privateCreatorAllowed(caller.did) || (pin && !pinned(pin, caller.did)))
		throw new PrivateEventRefused('not-an-event');
	const address = singleEvent(caller.did, rkey);
	const space = await ownPrivateSpace(caller, address.spaceKey, 'no-event');
	const key = { space, repo: caller.did, collection: EVENT_COLLECTION, rkey: address.rkey };
	const stored = await credentialSpaceReader(caller)
		.get(key)
		.catch(() => {
			throw new PrivateEventRefused('unchecked');
		});
	if (
		!stored ||
		stored.uri !== eventUri(address) ||
		!cid ||
		stored.cid !== cid ||
		!flatEvent(caller.did, stored)
	)
		throw new PrivateEventRefused('changed');
	const record = { ...stored.value };
	if (pin) record.atmoPage = { uri: pin.uri, cid: pin.cid };
	else delete record.atmoPage;
	const advance = await prepareReplySetting(caller.did, rkey, stored);
	const saved = await write(
		caller,
		'com.atproto.space.putRecord',
		{ ...key, record },
		'design not saved'
	);
	const version = savedEventCid(saved, address);
	await advance?.(version).catch(settingNotUpdated);
	await afterWrite('a design save', () => syncOwnWrite(caller, space));
	return version;
}

/** Deleting its space ends every guest's access. Their answers stay in their own repos, unreadable.
 *  The space is checked first, as before any change, so only a single event's own is deleted. */
export async function cancelPrivateEvent(caller: CallerSession, rkey: string): Promise<void> {
	requireHost(caller);
	const space = await ownPrivateSpace(caller, rkey, 'no-event');
	await write(caller, 'com.atproto.space.deleteSpace', { space }, 'event not cancelled');
	if (privateInvitationHost(caller.did))
		await invitesDb()
			.then((db) => forgetReplies(db, caller.did, rkey))
			.catch(settingNotUpdated);
	await afterWrite('a cancel', () => forgetSpace(space));
}

/** As the event components take it: the record whole, its address beside it, and only the pictures
 *  atmo serves itself, which every page loads through its own route. No other image, since a page
 *  would load a poster or an "Event Image" link from wherever it points without a click. Null for
 *  what isn't an event, since a PDS doesn't validate a space record and any host could write one
 *  that breaks their guests' pages, and with no start, which every page needs. */
export function flatEvent(
	host: string,
	record: Omit<SpaceRecord, 'collection'>
): FlatEventRecord | null {
	const value = { ...record.value };
	// A picture the lexicon refuses, or one too many, is left out rather than the event.
	const pictures = (Array.isArray(value.media) ? value.media.filter(isPicture) : [])
		.map((picture) => shownPicture(picture))
		.filter((picture) => picture !== null)
		.slice(0, MAX_MEDIA);
	delete value.media;
	if (pictures.length > 0) value.media = pictures;
	delete value.poster;
	if (Array.isArray(value.uris)) {
		value.uris = value.uris.filter((link) => !isEventImage(link));
	}
	if (typeof value.startsAt !== 'string' || !v.safeParse(eventSchema, value).ok) return null;
	return {
		...(value as unknown as FlatEventRecord),
		cid: record.cid,
		did: host,
		rkey: record.rkey,
		uri: record.uri
	};
}

/** Takes out of a page's copy what would make the kit's event view ask another service for
 *  something as soon as the page opens, which tells that service someone is reading this event,
 *  and when. A private event's page loads nothing from elsewhere without a click (./embeds.ts).
 *  Never for the copy an edit starts from: what is taken out here would be lost on saving.
 *
 *  `bskyPostRef` opens the Bluesky comments of a post, by themselves when the event has no
 *  description. atmo never sets it on a private event, which has no public post, so only a record
 *  written by something else has one.
 *
 *  With `streams`, also every link to a stream.place stream: while the event is on, the view plays
 *  the first one by itself. The link goes with it, since the view takes both from the same list. */
export function withoutSelfLoading(
	event: FlatEventRecord,
	{ streams = false }: { streams?: boolean } = {}
): FlatEventRecord {
	const kept = { ...event };
	delete kept.bskyPostRef;
	if (streams && Array.isArray(kept.uris)) {
		// As the view recognises one: a web address at stream.place naming an account.
		kept.uris = kept.uris.filter(
			(link) =>
				!(
					typeof link?.uri === 'string' &&
					/^https?:\/\//i.test(link.uri) &&
					parseStreamplaceLink(link.uri)
				)
		);
	}
	return kept;
}

/** Null for an event that isn't there and for a caller kept out alike, so a page can't tell one
 *  from the other. Any other failure throws, so "could not read" never passes for "none". Only the
 *  host's own record is the event. */
async function readEvent(
	reader: SpaceReader,
	address: EventAddress
): Promise<FlatEventRecord | null> {
	try {
		const found = await reader.get({
			space: eventSpace(address),
			repo: address.host,
			collection: EVENT_COLLECTION,
			rkey: address.rkey
		});
		return found ? flatEvent(address.host, found) : null;
	} catch (e) {
		if (isSpaceAccessDenied(e)) return null;
		throw e;
	}
}

/** What an answer's record says, when it answers this event; null otherwise. */
export function rsvpStatus(
	address: EventAddress,
	value: Record<string, unknown>
): RsvpStatus | null {
	const subject = value.subject as { uri?: unknown } | undefined;
	if (subject?.uri !== eventUri(address)) return null;
	return RSVP_STATUSES.find((s) => value.status === `${RSVP_COLLECTION}#${s}`) ?? null;
}

export interface Guest {
	did: string;
	handle: string | null;
	/** Their public name, else their handle, as an attendee is named. */
	name: string;
	avatar?: string;
	/** What they answered, so a record of theirs is in the space; null until they do. */
	answer: RsvpStatus | null;
	/** An answer may be there that could not be read, so null above says nothing about them. */
	answerUnread: boolean;
}

export interface PrivateEventPage {
	event: FlatEventRecord;
	host: Person;
	attendees: {
		going: AttendeeInfo[];
		interested: AttendeeInfo[];
		goingCount: number;
		interestedCount: number;
	};
	viewerStatus: RsvpStatus | null;
	/** A server didn't answer, so the answers above may not be all of them. */
	answersUnread: boolean;
	/** Who was added, for the host alone; null for anyone else. */
	guests: Guest[] | null;
	/** The host's list stopped at the page limit, so there may be more guests than these. */
	guestsCapped: boolean;
}

/** Someone the page shows: the handle only once it points back at them, and their public name and
 *  avatar. A viewer's browser loads the avatar from the image service any public page uses. */
export interface Person {
	did: string;
	handle?: string;
	value?: { displayName?: string; avatar?: unknown };
}

/** Everyone a page shows, from one lookup of public profiles for all of them. `indexedOnly`: from
 *  what atmo's index already holds, which learns nothing of who was asked about. */
export async function namePeople(
	dids: string[],
	options: { indexedOnly?: boolean } = {}
): Promise<Map<string, Person>> {
	const unique = [...new Set(dids)];
	const [profiles, handles] = await Promise.all([
		publicProfiles(unique, options),
		Promise.all(unique.map((did) => verifiedHandle(did)))
	]);
	return new Map(
		unique.map((did, i): [string, Person] => {
			const handle = handles[i];
			const profile = profiles.get(did);
			return [
				did,
				{
					did,
					...(handle ? { handle } : {}),
					...(profile
						? { value: { displayName: profile.displayName, avatar: profile.avatar } }
						: {})
				}
			];
		})
	);
}

const LIST_LIMIT = 100;
const MAX_PAGES = 10;

/** The people on a space of the caller's own, up to a limit of pages; `capped` when it stopped there. */
async function memberPages(
	caller: CallerSession,
	space: string
): Promise<{ dids: string[]; capped: boolean }> {
	const dids: string[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < MAX_PAGES; page++) {
		const found = await xrpc(caller.handle, 'com.atproto.memberspace.listMembers', {
			query: { space, limit: String(LIST_LIMIT), ...(cursor ? { cursor } : {}) }
		});
		const members = Array.isArray(found.members) ? found.members : [];
		for (const member of members) {
			const did = (member as { did?: unknown } | null)?.did;
			if (typeof did === 'string') dids.push(did);
		}
		cursor = typeof found.cursor === 'string' ? found.cursor : undefined;
		if (!cursor || members.length === 0) return { dids, capped: false };
	}
	return { dids, capped: true };
}

/** Null when the caller may not see it. From the projection when it is on, else live. */
export async function readPrivateEventPage(
	caller: CallerSession,
	address: EventAddress,
	includeGuests = true
): Promise<PrivateEventPage | null> {
	return projectionOn()
		? readPrivateEventPageFromProjection(caller, address, includeGuests)
		: readLivePage(caller, address, includeGuests);
}

/** Live from each PDS. An answer counts only from someone the PDS tracks as a writer: a person
 *  taken off the list is no longer tracked, and someone let back in isn't until they answer again,
 *  so they see no answer of theirs until they do. */
async function readLivePage(
	caller: CallerSession,
	address: EventAddress,
	includeGuests: boolean
): Promise<PrivateEventPage | null> {
	const { host, rkey } = address;
	const reader = credentialSpaceReader(caller);
	const event = await readEvent(reader, address);
	if (!event) return null;

	const space = eventSpace(address);
	const writers = await reader.writers(space).then(
		(listed) => [...new Set(listed.map(({ did }) => did))],
		(e) => {
			console.error(`[private-events] writers unread: ${errorKind(e)}`);
			return null;
		}
	);
	const unread = new Set<string>();
	const answers = new Map<string, RsvpStatus>();
	const shown: { did: string; status: 'going' | 'interested' }[] = [];
	let viewerStatus: RsvpStatus | null = null;
	await Promise.all(
		(writers ?? []).map(async (did) => {
			const found = await reader
				.get({ space, repo: did, collection: RSVP_COLLECTION, rkey })
				.catch((e) => {
					console.info(`[private-events] an answer unread: ${errorKind(e)}`);
					unread.add(did);
					return null;
				});
			const status = found ? rsvpStatus(address, found.value) : null;
			if (!status) return;
			answers.set(did, status);
			if (did === caller.did) viewerStatus = status;
			if (status !== 'notgoing') shown.push({ did, status });
		})
	);
	// The host's guests are named in the same lookup, including those who haven't answered.
	const members = includeGuests && caller.did === host ? await memberPages(caller, space) : null;
	const people = await namePeople([host, ...shown.map(({ did }) => did), ...(members?.dids ?? [])]);
	const going: AttendeeInfo[] = [];
	const interested: AttendeeInfo[] = [];
	for (const { did, status } of shown) {
		const attendee = buildAttendee(did, status, [people.get(did) ?? { did }]);
		(status === 'going' ? going : interested).push(attendee);
	}

	let guests: Guest[] | null = null;
	let guestsCapped = false;
	if (members) {
		guestsCapped = members.capped;
		guests = [...new Set(members.dids)].map((did) => {
			const person = people.get(did) ?? { did };
			const avatar = getProfileBlobUrl(did, person.value?.avatar);
			return {
				did,
				handle: person.handle ?? null,
				name: person.value?.displayName || person.handle || did,
				...(avatar ? { avatar } : {}),
				answer: answers.get(did) ?? null,
				answerUnread: writers === null || unread.has(did)
			};
		});
	}

	return {
		// Its stream links stay: a host puts one there for the guests, and taking the player out
		// would take the link with it.
		event: withoutSelfLoading(event),
		host: people.get(host) ?? { did: host },
		attendees: {
			going,
			interested,
			goingCount: going.length,
			interestedCount: interested.length
		},
		viewerStatus,
		answersUnread: writers === null || unread.size > 0,
		guests,
		guestsCapped
	};
}

/** The event alone, read with the caller's own access, from the projection when it is on, else
 *  live; null when it isn't there for them. */
export async function readPrivateEvent(
	caller: CallerSession,
	address: EventAddress
): Promise<FlatEventRecord | null> {
	return projectionOn()
		? eventFromProjection(caller, address)
		: readEvent(credentialSpaceReader(caller), address);
}

/** The caller's own event as stored, for its edit page; null when absent. From the PDS even with
 *  the projection on: an edit saves what the page was filled with, so a copy that is behind would
 *  put back what was changed since. */
export async function readPrivateEventForEdit(
	caller: CallerSession,
	rkey: string
): Promise<FlatEventRecord | null> {
	requireHost(caller);
	const event = await readEvent(credentialSpaceReader(caller), singleEvent(caller.did, rkey));
	// Opaque or disabled pins stay out of the editor. Save restores them from the Space.
	if (event && (!privateCreatorAllowed(caller.did) || !eventPage(event, caller.did)))
		Reflect.deleteProperty(event, 'atmoPage');
	return event;
}

function requireAccess(caller: CallerSession, host: string): void {
	const held =
		caller.did === host ? holdsHostGrant(caller.scope, caller.did) : holdsGuestGrant(caller.scope);
	if (!held) throw new PrivateEventRefused('no-grant');
}

/** One of the event's pictures, read with the caller's own access, so only someone who can see the
 *  event gets it, and only a picture the event cites in a way atmo serves. Null for an event that
 *  isn't there for them, a CID it doesn't cite and a blob that isn't there alike. `type` is the
 *  record's, from the allowed image types, never what the host's server sends. */
export async function readPrivateEventPicture(
	caller: CallerSession,
	address: EventAddress,
	cid: string,
	eventCid?: string
): Promise<{ bytes: Uint8Array<ArrayBuffer>; type: string } | null> {
	requireAccess(caller, address.host);
	// Never authorize a tile from a potentially stale projection.
	if (eventCid === undefined && projectionOn())
		return eventPictureFromProjection(caller, address, cid);
	const reader = credentialSpaceReader(caller);
	const event = await readEvent(reader, address);
	const picture =
		eventCid === undefined
			? citedPicture(event?.media, cid)
			: currentCover(event?.media, cid, event?.cid, eventCid);
	if (!picture) return null;
	const query = { space: eventSpace(address), repo: address.host, cid };
	// One past the limit is not served, as one that is not there.
	const bytes = await reader.blob(query, MAX_PICTURE_BYTES).catch((e) => {
		if (isGroupsError(e, 'too-large')) return null;
		throw e;
	});
	return bytes && { bytes, type: picture.content.mimeType };
}

function ownRsvp(caller: CallerSession, address: EventAddress) {
	return {
		space: eventSpace(address),
		repo: caller.did,
		collection: RSVP_COLLECTION,
		rkey: address.rkey
	};
}

/** Written with a put, into the person's own repo in the space, never their public repo. The server
 *  picks the space, the key (the event's) and the subject (read with their own access, which also
 *  proves they are let in). `cid` is the event's as the page showed it, so no one answers a version
 *  they never saw. The event is read from the PDS even with the projection on, whose copy can be
 *  behind it. */
export async function putPrivateRsvp(
	caller: CallerSession,
	address: EventAddress,
	input: { status: RsvpStatus; cid: string | null }
): Promise<void> {
	requireAccess(caller, address.host);
	const event = await readEvent(credentialSpaceReader(caller), address).catch((e) => {
		console.error(`[private-events] event unread for an answer: ${errorKind(e)}`);
		throw new PrivateEventRefused('unchecked');
	});
	if (!event?.cid) throw new PrivateEventRefused('no-event');
	if (input.cid !== event.cid) {
		// The page showed the projection's copy, which is behind: so that a reload shows this version.
		if (projectionOn()) syncInBackground(caller, eventSpace(address), address.host);
		throw new PrivateEventRefused('changed');
	}
	await saveAnswer(caller, address, input.status, event.cid);
}

async function saveAnswer(
	caller: CallerSession,
	address: EventAddress,
	status: RsvpStatus,
	cid: string
) {
	const record = {
		$type: RSVP_COLLECTION,
		status: `${RSVP_COLLECTION}#${status}`,
		subject: { uri: eventUri(address), cid },
		createdAt: new Date().toISOString()
	};
	const body = { ...ownRsvp(caller, address), record };
	const saved = await write(caller, 'com.atproto.space.putRecord', body, 'answer not saved');
	await afterWrite('an answer', () => syncOwnWrite(caller, eventSpace(address)));
	return saved;
}

/** Custom playback bypasses cached projections. Read only the live event and the caller's slot. */
export async function readMemberPresentation(caller: CallerSession, address: EventAddress) {
	requireAccess(caller, address.host);
	if (!privateCreatorAllowed(address.host)) return null;
	const reader = credentialSpaceReader(caller);
	const event = await readEvent(reader, address);
	const presentation = event && privatePresentation(event, address.host, address.rkey);
	if (!presentation) return null;
	const answer = await reader.get(ownRsvp(caller, address));
	const status = answer?.value.$type === RSVP_COLLECTION ? rsvpStatus(address, answer.value) : null;
	if (answer && (!status || status === 'notgoing')) return null;
	return {
		presentation,
		member: {
			account: caller.did,
			initial: status && status !== 'notgoing' ? { status, rkey: address.rkey } : null
		}
	};
}

/** Check membership live, even for cancellation. Space writes have no swapRecord option. */
export async function answerPrivatePage(caller: CallerSession, host: string, change: Change) {
	const address = singleEvent(host, change.rkey);
	requireAccess(caller, host);
	if (
		!privateCreatorAllowed(host) ||
		change.account !== caller.did ||
		change.uri !== eventUri(address) ||
		change.space !== eventSpace(address)
	) {
		throw new PrivateEventRefused('refused');
	}
	const reader = credentialSpaceReader(caller);
	const event = await readEvent(reader, address);
	if (!event || !privatePresentation(event, host, change.rkey))
		throw new PrivateEventRefused('refused');
	authorizePage(change, host, { uri: event.uri, cid: event.cid, value: event });
	const slot = ownRsvp(caller, address);
	const current = await reader.get(slot);
	if (
		!!current !== change.existing ||
		(current && (current.value.$type !== RSVP_COLLECTION || !rsvpStatus(address, current.value)))
	) {
		throw new PrivateEventRefused('changed');
	}
	if (change.status === null) {
		if (!current) throw new PrivateEventRefused('changed');
		return deletePrivateRsvp(caller, address);
	}
	const saved = await saveAnswer(caller, address, change.status, change.cid);
	if (typeof saved.cid !== 'string') throw new PrivateEventRefused('unchecked');
	return { uri: `${slot.space}/${caller.did}/${RSVP_COLLECTION}/${slot.rkey}`, cid: saved.cid };
}

export async function deletePrivateRsvp(
	caller: CallerSession,
	address: EventAddress
): Promise<void> {
	requireAccess(caller, address.host);
	try {
		await xrpc(caller.handle, 'com.atproto.space.deleteRecord', {
			body: ownRsvp(caller, address)
		});
	} catch (e) {
		if (!isRecordNotFound(e)) {
			console.error(`[private-events] answer not deleted: ${errorKind(e)}`);
			throw new PrivateEventRefused('refused');
		}
	}
	await afterWrite('an answer deleted', () => syncOwnWrite(caller, eventSpace(address)));
}

/** A private space of the caller's own, checked before anything is written to it: one that was never
 *  made (`whenGone`), that anyone can read, or that isn't a single event's, is refused. */
export async function ownPrivateSpace(
	caller: CallerSession,
	spaceKey: string,
	whenGone: Refusal
): Promise<string> {
	return checkPrivateSpace(caller, spaceKey, whenGone).catch((e) => {
		if (e instanceof PrivateEventRefused) throw e;
		console.error(`[private-events] space unchecked before a change: ${errorKind(e)}`);
		throw new PrivateEventRefused('unchecked');
	});
}

/** Puts them on the event's list, which is all it takes to let them read. A PDS answers the same
 *  for someone whose own server has no spaces, who can never get in, and only their own sign-in
 *  can show that, so the host's page says who has answered. */
export async function addGuest(
	caller: CallerSession,
	input: { rkey: string; handleOrDid: string }
): Promise<Guest> {
	requireHost(caller);
	const actor = input.handleOrDid.trim().replace(/^@/, '');
	const did = await actorToDid(actor, timeLimitedNetwork()).catch(() => null);
	if (!did) throw new PrivateEventRefused('no-such-person');
	if (did === caller.did) throw new PrivateEventRefused('own-event');
	const space = await ownPrivateSpace(caller, input.rkey, 'no-event');
	const body = { space, members: [{ did, read: true, write: true }] };
	await write(caller, 'com.atproto.memberspace.putMembers', body, 'guest not added');
	await afterWrite('a guest added', () => refreshMembers(caller, space));
	// The page is read again after this, which names them; the handle stands in until then.
	const handle = await verifiedHandle(did);
	return { did, handle, name: handle ?? did, answer: null, answerUnread: false };
}

export async function removeGuest(
	caller: CallerSession,
	input: { rkey: string; did: string }
): Promise<void> {
	requireHost(caller);
	const space = await ownPrivateSpace(caller, input.rkey, 'no-event');
	const body = { space, dids: [input.did] };
	await write(caller, 'com.atproto.memberspace.removeMembers', body, 'guest not removed');
	// Their grant on the projection ends now, and their answer leaves it at the next sync.
	await afterWrite('a guest removed', async () => {
		await revokeGuest(space, input.did);
		await refreshMembers(caller, space);
	});
}

/** The spaces the caller's own PDS lists for them: all they own or have written in, or with `own`,
 *  only those they own. Up to a limit of pages; `cutOff` when it stopped there. */
async function listedSpaces(
	caller: CallerSession,
	own: boolean
): Promise<{ spaces: string[]; cutOff: boolean }> {
	const spaces: string[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < MAX_PAGES; page++) {
		const found = await xrpc(caller.handle, 'com.atproto.space.listSpaces', {
			query: {
				spaceType: PRIVATE_CALENDAR_TYPE,
				limit: String(LIST_LIMIT),
				...(own ? { spaceDid: caller.did } : {}),
				...(cursor ? { cursor } : {})
			}
		});
		const listed = Array.isArray(found.spaces) ? found.spaces : [];
		for (const entry of listed) {
			const space = (entry as { space?: unknown } | null)?.space;
			if (typeof space === 'string') spaces.push(space);
		}
		cursor = typeof found.cursor === 'string' ? found.cursor : undefined;
		if (!cursor || listed.length === 0) return { spaces, cutOff: false };
	}
	return { spaces, cutOff: true };
}

function byStart(events: MyPrivateEvent[]): MyPrivateEvent[] {
	return events.sort((a, b) => Date.parse(a.event.startsAt) - Date.parse(b.event.startsAt));
}

export interface MyPrivateEvent {
	event: FlatEventRecord;
	href: string;
	/** For a group's members-only event: the group, by its public name, else its handle,
	 *  else its DID. */
	group?: { name: string };
}

interface MyPrivateEvents {
	events: MyPrivateEvent[];
	/** A server didn't answer, or there were too many to list, so there may be more than these. */
	incomplete: boolean;
}

/** As `MyPrivateEvents`, with whether a group's calendar could not be read, so that some of the
 *  members-only events they are going to may be missing. */
interface MyEvents extends MyPrivateEvents {
	groupsUnread: boolean;
}

/** What to read beside their private events: the members-only events of their groups. A group not
 *  read by `groupsBy` is left out; `keepGoing` gets its read. */
export interface Wanted {
	groups: boolean;
	groupsBy?: number;
	keepGoing?: (reading: Promise<unknown>) => void;
}

/** Events they host or have answered, by their own PDS, and with the projection on, also those it
 *  knows them in. The PDS keeps spaces they were taken off or never let into, and misses ones they
 *  haven't written in, so each is read before it is listed. With `groups`, also the members-only
 *  events they are going to or interested in, from the calendar spaces of groups it lists;
 *  `incomplete` says nothing of a group that could not be read, which is left out alone and said
 *  by `groupsUnread`, only of one that held more of their answers than are read. */
export async function myPrivateEvents(
	caller: CallerSession,
	wanted: Wanted = { groups: false }
): Promise<MyEvents> {
	// Without a guest's grant, the PDS answers only for their own spaces.
	const listed = await listedSpaces(caller, !holdsGuestGrant(caller.scope));
	const privateRead = projectionOn()
		? projectedPrivateEvents(caller, listed)
		: livePrivateEvents(caller, listed);
	const [own, inGroups] = await Promise.all([
		privateRead,
		wanted.groups && holdsGuestGrant(caller.scope)
			? myGroupEvents(
					caller,
					listed.spaces,
					wanted.groupsBy ?? Infinity,
					wanted.keepGoing,
					privateRead
				)
			: { events: [], cutOff: false, unread: false }
	]);
	return {
		events: byStart([...own.events, ...inGroups.events]),
		incomplete: own.incomplete || inGroups.cutOff,
		groupsUnread: inGroups.unread
	};
}

/** The PDS's list and the projection's together: the projection also knows the events someone was
 *  added to and hasn't answered, which their own PDS can't list. */
async function projectedPrivateEvents(
	caller: CallerSession,
	listed: { spaces: string[]; cutOff: boolean }
): Promise<MyPrivateEvents> {
	const { found, incomplete } = await eventsInSpaces(caller, listed);
	const events = await Promise.all(
		found.map(async ({ address, event }) => {
			const hostHandle = await verifiedHandle(address.host);
			return { event, href: privateEventPath(hostHandle ?? address.host, address.rkey) };
		})
	);
	return { events, incomplete };
}

/** Each listed space read live from its PDS. */
async function livePrivateEvents(
	caller: CallerSession,
	{ spaces, cutOff }: { spaces: string[]; cutOff: boolean }
): Promise<MyPrivateEvents> {
	const reader = credentialSpaceReader(caller);
	let unread = 0;
	const events = await Promise.all(
		spaces.map(async (uri): Promise<MyPrivateEvent | null> => {
			// Not a private calendar's address: skip it.
			const parsed = parseSpaceUri(uri);
			if (parsed?.type !== PRIVATE_CALENDAR_TYPE) return null;
			const address = singleEvent(parsed.authority, parsed.key);
			const event = await readEvent(reader, address).catch(async (e) => {
				console.info(`[private-events] a space unread for the list: ${errorKind(e)}`);
				// A space shown to be a group's calendar holds no private event: nothing is missed.
				if ((await listedCalendarKind(caller, parsed)) !== 'group') unread++;
				return null;
			});
			if (!event) return null;
			const hostHandle = await verifiedHandle(parsed.authority);
			return { event, href: privateEventPath(hostHandle ?? parsed.authority, parsed.key) };
		})
	);
	return {
		events: events.filter((event): event is MyPrivateEvent => event !== null),
		incomplete: cutOff || unread > 0
	};
}
