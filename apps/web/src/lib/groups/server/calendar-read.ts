// A group's members-only events, read from its calendar space: with a member's own access, which
// the group host gives only to the group's roles, so the host decides who sees them; or as the
// group, through a link that may post them, whose own records they are. The space may be one
// another app made and writes to as well: atmo.garden lets any member post an event there, kept in
// their own repo in the space. So an event is its author's and its key together: the group's own,
// or a member's, read with a member's own access from a repo the space's authority lists as a
// writer, never as the group.
//
// A member reads everyone's events and answers there in one listing at the group's host
// (`listCalendar`), which answers only someone the calendar's policy lets read it. That listing
// is this group host's own method. The Atmosphere Groups spec reads a space from the authority's
// list of writers and then each writer's repo, and that read is kept whole here: it runs when the
// listing is not to be had (`isNoListing`), and never around a refusal.
//
// Only records of the event collection that are valid events are shown. Nothing is kept between
// requests, and the index never learns of one. Each log names an operation, never a person, a
// group or an event.
import * as v from '@atcute/lexicons/validations';
import {
	isCid,
	isGroupsError,
	type GroupAt,
	type HostSpaceRecord,
	parsePublishedPolicy,
	type RefusalReason,
	type SpaceReader,
	type SpaceRecord,
	type SpaceWriter
} from '@atmo-dev/groups';
import {
	isRecordKey,
	parseSpaceRecordUri,
	SPACE_POLICY_COLLECTION,
	spaceRecordUri
} from '@atmo-dev/groups/ids';
import {
	createSpaceRepo,
	DEFAULT_ANSWER_LIMIT_BYTES,
	DEFAULT_TIMEOUT_MS,
	recordCid
} from '@atmo-dev/groups/space';
import type { FlatEventRecord } from '#lib/contrail.js';
import { RSVP_COLLECTION, RSVP_STATUSES, type RsvpStatus } from '#lib/private-events/ids.js';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { mainSchema as eventSchema } from '../../../lexicon-types/types/community/lexicon/calendar/event';
import { calendarSkeyOf, calendarSpaceUri, membersOnlyEventUri } from '../calendar';
import { GROUP_EVENT_COLLECTION, SELF_KEY } from '../ids';
import { CALENDAR_LISTING_NSID, holdsCalendarListing } from '../scopes';
import type { GroupWriter } from './context';
import { groups, hostsWithoutListing } from './groups';
import { isPermissionRefusal } from './person';
import { within } from './limits';
import { errorKind, xrpc, XrpcError, type XrpcHandle } from './xrpc';

/** A refusal by the reader's own server of what their sign-in grants this site, or by the group
 *  host of what a link's approval grants: theirs to allow, never a sign they are not a member.
 *  Thrown, not read as none. */
export const isUngranted = isPermissionRefusal;

/** The host keeps the reader out, the space is not there (which the host answers alike), or the
 *  group is switched off or taken down: no events for this reader, not an outage. */
const KEPT_OUT: RefusalReason[] = [
	'no-permission',
	'space-not-found',
	'space-deleted',
	'deactivated'
];

export function isKeptOut(e: unknown): boolean {
	return (
		isGroupsError(e, 'refused') &&
		e.reason !== undefined &&
		KEPT_OUT.includes(e.reason) &&
		!isUngranted(e)
	);
}

/** Whether the calendar space is still for its members alone, as its authority publishes its
 *  policy in it (the group's `com.atproto.space.policy/self`), read at the time its events are
 *  shown. `public` for a policy that lets anyone read it, or one of a kind this site does not
 *  read, which may; `unknown` when it could not be read. Only `private` is shown as members-only. */
export type CalendarPrivacy = 'private' | 'public' | 'unknown';

function calendarPrivacy(published: Record<string, unknown> | null): CalendarPrivacy {
	if (!published) return 'unknown';
	const policy = parsePublishedPolicy(published);
	return policy && !policy.publicRead ? 'private' : 'public';
}

/** The policy the group publishes in its calendar space (`com.atproto.space.policy/self`), read
 *  with a member's `reader`, or as the group through a link's session; null when there is none.
 *  Throws when it could not be read. */
export async function readPublishedPolicy(
	via: SpaceReader | GroupWriter,
	groupDid: string,
	space: string
): Promise<Record<string, unknown> | null> {
	const found =
		'get' in via
			? await via.get({
					space,
					repo: groupDid,
					collection: SPACE_POLICY_COLLECTION,
					rkey: SELF_KEY
				})
			: await createSpaceRepo(via, { context: 'group-session' }).get(
					space,
					SPACE_POLICY_COLLECTION,
					SELF_KEY
				);
	return found?.value ?? null;
}

/** The calendar space's privacy, read as `readPublishedPolicy` reads it; `unknown`, never a throw,
 *  when it could not be. */
export async function readCalendarPrivacy(
	via: SpaceReader | GroupWriter,
	groupDid: string,
	space: string
): Promise<CalendarPrivacy> {
	try {
		return calendarPrivacy(await readPublishedPolicy(via, groupDid, space));
	} catch (e) {
		console.info(`[groups] a calendar's policy unread: ${errorKind(e)}`);
		return 'unknown';
	}
}

/** A link that would load an outside image by itself, as the kit takes one named so. */
function isEventImage(link: unknown): boolean {
	return (link as { name?: unknown } | null)?.name === 'Event Image';
}

/** The event's address, in `author`'s repo: in the group's calendar space its URI names, which a
 *  read checks; else `self`. */
function eventUri(groupDid: string, author: string, record: SpaceRecord): string {
	const named = parseSpaceRecordUri(record.uri);
	const space =
		named?.repo === author && calendarSkeyOf(named.space, groupDid) !== null
			? named.space
			: undefined;
	return membersOnlyEventUri(groupDid, record.rkey, space, author);
}

/** Whether the record is a valid event with a start, which every page needs. Another app writing
 *  to the same calendar may have written anything. */
function isEvent(value: Record<string, unknown>): boolean {
	return typeof value.startsAt === 'string' && v.safeParse(eventSchema, value).ok;
}

/** As the event components take it: the record, its address beside it, and `did` its author, the
 *  group or a member. No picture of any kind: a page would load it from wherever it points, telling
 *  a third party someone is reading it. Null for what isn't an event, and with no start. */
export function membersOnlyEvent(
	groupDid: string,
	record: SpaceRecord,
	author = groupDid
): FlatEventRecord | null {
	if (record.collection !== GROUP_EVENT_COLLECTION) return null;
	const value = { ...record.value };
	delete value.media;
	delete value.poster;
	if (Array.isArray(value.uris)) value.uris = value.uris.filter((link) => !isEventImage(link));
	if (!isEvent(value)) return null;
	return {
		...(value as unknown as FlatEventRecord),
		cid: record.cid,
		did: author,
		rkey: record.rkey,
		uri: eventUri(groupDid, author, record)
	};
}

/** For the edit page: whole, as stored, since the editor saves what it loads, and a field left out
 *  would go. Null for what isn't an event, as the event's own page has it. */
export function storedMembersOnlyEvent(
	groupDid: string,
	record: SpaceRecord
): FlatEventRecord | null {
	if (!membersOnlyEvent(groupDid, record)) return null;
	return {
		...(record.value as unknown as FlatEventRecord),
		cid: record.cid,
		did: groupDid,
		rkey: record.rkey,
		uri: eventUri(groupDid, groupDid, record)
	};
}

// ---- the calendar in one listing at the group's host ----

/** The person's own server's method for a token a group host takes as theirs. */
const SERVICE_AUTH_NSID = 'com.atproto.server.getServiceAuth';

/** Whether the host's listing is not to be had, so each member's repo is read instead, as the
 *  Atmosphere Groups spec reads a space (the listing is this group host's own shortcut, not the
 *  spec's). Two cases and no other: the person's own server will not vouch for the call, as for
 *  a sign-in granted before the listing was asked for; or the group's host has no such method,
 *  which a group host answers 501 `MethodNotImplemented` and another server may answer 404
 *  (`XRPCNotSupported`). A host that answers the caller may not read has answered, and so has one
 *  that is down: neither is read around. */
export function isNoListing(e: unknown): boolean {
	if (!isGroupsError(e)) return false;
	if (e.source === 'own-server') {
		return e.nsid === SERVICE_AUTH_NSID && e.kind === 'reauthorize' && e.reason === 'no-permission';
	}
	return hostHasNoListing(e);
}

/** The group's host answered that it has no such method. */
function hostHasNoListing(e: unknown): boolean {
	return (
		isGroupsError(e) &&
		e.source === 'host' &&
		e.nsid === CALENDAR_LISTING_NSID &&
		(e.status === 501 ||
			e.status === 404 ||
			e.error === 'MethodNotImplemented' ||
			e.error === 'XRPCNotSupported')
	);
}

/** The host's most for one page of its listing. */
const LISTING_PAGE = 100;

/** How long a list of the calendar's events goes on asking the host for further pages. */
export const LISTING_WAIT_MS = 5000;

export interface CalendarListing {
	/** Newest first, as the host's index saw them, each once. */
	records: HostSpaceRecord[];
	/** It stopped at the most asked for with more to read. */
	cutOff: boolean;
}

/** The records of `collection` in the calendar, every writer's, from the host's own listing of
 *  it, with the person's own sign-in: a page at a time until the host names no further page (no
 *  cursor, a null one, or a page with nothing on it, which follows a last page that was full), or
 *  `max` are read. `each` is handed every record as its page arrives. Only those whose `field`
 *  equals `equals`, when given, as the host compares them: exactly. No further page is asked for
 *  once `until` (ms since the epoch) has passed, or past the pages `max` records take: it is cut
 *  off there.
 *
 *  Null when the listing is not to be had (`isNoListing`): before anything is asked when the
 *  sign-in does not hold it, or when this host said within the last few minutes that it has no
 *  such method. Throws what the host answers otherwise: a refusal for someone the calendar's
 *  policy does not let read it (`isKeptOut`), an outage as one. The package checks each record
 *  against its CID and its space; what the group took down is not listed. */
export async function listCalendar(
	caller: CallerSession,
	group: GroupAt,
	space: string,
	{
		collection,
		max,
		field,
		equals,
		each,
		until = Infinity
	}: {
		collection: string;
		max: number;
		field?: string;
		equals?: string;
		each?: (record: HostSpaceRecord) => void;
		until?: number;
	}
): Promise<CalendarListing | null> {
	if (!holdsCalendarListing(caller.scope) || hostsWithoutListing.get(group.origin)) return null;
	const person = groups().person(caller);
	const page = (limit: number, cursor: string | undefined) =>
		person.listSpaceRecords(group, space, {
			collection,
			limit,
			...(cursor ? { cursor } : {}),
			...(field ? { field, equals } : {})
		});
	const records = new Map<string, HostSpaceRecord>();
	const asked = new Set<string>();
	const listed = (cutOff: boolean): CalendarListing => ({
		records: [...records.values()].slice(0, max),
		cutOff: cutOff || records.size > max
	});
	// A host that names a new page each time, with nothing new on it, is not followed for ever.
	let pagesLeft = Math.ceil(max / LISTING_PAGE) + 2;
	let cursor: string | undefined;
	try {
		for (;;) {
			const next = await page(Math.min(LISTING_PAGE, max - records.size), cursor);
			for (const record of next.records) {
				if (records.has(record.uri)) continue;
				records.set(record.uri, record);
				each?.(record);
			}
			// The end: no further page named, nothing on this one, or a cursor already followed.
			if (!next.cursor || next.records.length === 0 || asked.has(next.cursor)) {
				return listed(false);
			}
			asked.add(next.cursor);
			cursor = next.cursor;
			if (records.size >= max) {
				// A full last page names a further one that is empty: more only if one more is there.
				return listed((await page(1, cursor)).records.length > 0);
			}
			if (--pagesLeft <= 0 || Date.now() >= until) return listed(true);
		}
	} catch (e) {
		if (hostHasNoListing(e)) hostsWithoutListing.set(group.origin, true);
		if (isNoListing(e)) return null;
		throw e;
	}
}

/** A listed record as a read of its writer's repo gives one. */
const listedRecord = ({ uri, cid, collection, rkey, value }: HostSpaceRecord): SpaceRecord => ({
	uri,
	cid,
	collection,
	rkey,
	value
});

/** The valid events among listed records, each by its author: the group's own, or the member
 *  whose repo in the calendar the host read it from. */
export function listedEvents(groupDid: string, records: HostSpaceRecord[]): FlatEventRecord[] {
	return records.flatMap(
		(record) => membersOnlyEvent(groupDid, listedRecord(record), record.repo) ?? []
	);
}

/** How many of the calendar space's records a list reads, at most. */
export const MEMBERS_ONLY_LIST_LIMIT = 500;

export interface MembersOnlyList {
	/** The group's own, and those members wrote there, each by its author (`did`). */
	events: FlatEventRecord[];
	/** It stopped at `MEMBERS_ONLY_LIST_LIMIT` with more to read, in whatever order the host lists
	 *  them, so an upcoming event may be missing: of the calendar's events in the host's listing,
	 *  or of the group's own when each repo is read. */
	cutOff: boolean;
	/** Events members wrote there may be missing: read repo by repo, not every writer's repo was
	 *  (`MemberEvents`), or, through a link, none was. Never from the host's listing, which holds
	 *  every writer's. */
	membersPartial: boolean;
	/** Whether the space is still for members alone, read beside the events. */
	privacy: CalendarPrivacy;
}

/** A member's own events read from their repo in the calendar, at most: one page of the host's
 *  100, so each writer read is one request to their server, and one for where it is. */
export const MEMBER_EVENTS_LIMIT = 99;

/** The most writers' repos a list reads for their own events: each read is about two requests
 *  (their DID document, then one page of records), against the 50 a Worker may make for one page,
 *  which the group page already comes near (planning: about 30 before these). */
export const MEMBER_CALENDARS_LIMIT = 6;

/** Whether `author` is a writer in the calendar, as its authority tracks them, with records there:
 *  a member's event is read only from such a repo. */
export function writesThere(writers: SpaceWriter[], author: string): boolean {
	return writers.some((writer) => writer.did === author && !writer.empty);
}

/** `read` on each of `items`, `atOnce` at a time, none started once `stopped()` says so. */
async function eachAtOnce<T>(
	items: T[],
	atOnce: number,
	stopped: () => boolean,
	read: (item: T) => Promise<void>
): Promise<void> {
	const waiting = [...items];
	const next = async () => {
		for (let item = waiting.shift(); item !== undefined && !stopped(); item = waiting.shift()) {
			await read(item);
		}
	};
	await Promise.all(Array.from({ length: Math.min(atOnce, waiting.length) }, next));
}

export interface MemberEvents {
	events: FlatEventRecord[];
	/** Some may be missing: more writers than `MEMBER_CALENDARS_LIMIT`, a repo with more than
	 *  `MEMBER_EVENTS_LIMIT`, one that could not be read or was not read in time, or the writers
	 *  could not be listed. */
	partial: boolean;
}

/** Without the host's listing: the events members wrote in their own repos in the calendar, with
 *  a member's own access: each writer the authority tracks with records there, the group left out, `first` (the reader, whose
 *  own always show) before the rest, at most `MEMBER_CALENDARS_LIMIT` of them, a few at a time and
 *  for `waitMs` in all. Never throws: what could not be read makes it `partial`. `writers` is the
 *  authority's list when the caller has already asked for it. */
export async function readMemberEvents(
	reader: SpaceReader,
	groupDid: string,
	space: string,
	{
		first = '',
		writers = reader.writers(space),
		waitMs = ANSWERS_WAIT_MS,
		atOnce = ANSWERS_AT_ONCE,
		limit = MEMBER_CALENDARS_LIMIT
	}: {
		first?: string;
		writers?: Promise<SpaceWriter[]>;
		waitMs?: number;
		atOnce?: number;
		limit?: number;
	} = {}
): Promise<MemberEvents> {
	const events: FlatEventRecord[] = [];
	let partial = false;
	let late = false;
	const reading = (async () => {
		let authors: string[];
		try {
			authors = (await writers)
				.filter((writer) => !writer.empty && writer.did !== groupDid)
				.map((writer) => writer.did)
				.sort((a, b) => Number(b === first) - Number(a === first));
		} catch (e) {
			console.info(`[groups] a calendar's writers unread for its events: ${errorKind(e)}`);
			partial = true;
			return;
		}
		if (authors.length > limit) partial = true;
		await eachAtOnce(
			authors.slice(0, limit),
			atOnce,
			() => late,
			async (author) => {
				try {
					const listed = await reader.list({
						space,
						repo: author,
						collection: GROUP_EVENT_COLLECTION,
						max: MEMBER_EVENTS_LIMIT
					});
					if (listed.cutOff) partial = true;
					if (late) return;
					for (const record of listed.records) {
						const event = membersOnlyEvent(groupDid, record, author);
						if (event) events.push(event);
					}
				} catch (e) {
					// Their repo holds nothing there.
					if (isGroupsError(e, 'refused') && e.reason === 'record-not-found') return;
					console.info(`[groups] a member's events unread: ${errorKind(e)}`);
					partial = true;
				}
			}
		);
	})();
	if ((await within(reading, waitMs, () => 'late' as const)) === 'late') {
		late = true;
		partial = true;
		console.info("[groups] a calendar's member events too slow to read them all");
	}
	// A copy: reads still running past the wait change nothing already shown.
	return { events: [...events], partial };
}

/** Repo by repo: the group's records of the event collection in the space, its published policy
 *  there, and the events members wrote there in their own repos. With a member's own access, each
 *  record checked against its CID, at the group's host as already checked; or as the group, its
 *  own records through its session, and no member's, which are read with a member's own access
 *  alone. */
function calendarReads(holder: GroupWriter | CallerSession, group: GroupAt, space: string) {
	if ('scope' in holder) {
		const reader = groups().person(holder).reader(group);
		return {
			list: () =>
				reader.list({
					space,
					repo: group.did,
					collection: GROUP_EVENT_COLLECTION,
					max: MEMBERS_ONLY_LIST_LIMIT
				}),
			// One reader, so every read here shares one credential.
			published: () => readPublishedPolicy(reader, group.did, space),
			members: () => readMemberEvents(reader, group.did, space, { first: holder.did })
		};
	}
	const repo = createSpaceRepo(holder, { context: 'group-session' });
	return {
		list: () => repo.list(space, GROUP_EVENT_COLLECTION, { max: MEMBERS_ONLY_LIST_LIMIT }),
		published: () => readPublishedPolicy(holder, group.did, space),
		members: async (): Promise<MemberEvents> => ({ events: [], partial: true })
	};
}

/** The group's events in its calendar space, up to a limit, and those members wrote there (with a
 *  member's own access only): for a member, all of them from the host's listing, or repo by repo
 *  when that is not to be had. Null when the holder may not read the space, or it is not there:
 *  the host answers both alike. A refusal of what the holder's sign-in grants throws
 *  (`isUngranted`), and so does any other failure of the group's own, so "could not read" never
 *  passes for "none". */
export async function listMembersOnlyEvents(
	holder: GroupWriter | CallerSession,
	group: GroupAt
): Promise<MembersOnlyList | null> {
	const space = calendarSpaceUri(group.did);
	const reads = calendarReads(holder, group, space);
	// The policy, read beside the events. For a member, with a credential for the space, which the
	// host gives by its whole rule for one (their roles, and the apps the space takes), where it
	// answers its listing by their roles alone: a refusal of the credential still keeps them out.
	const policy = reads.published().then(
		(published) => ({ privacy: calendarPrivacy(published) }),
		(refused: unknown) => ({ refused })
	);
	// Never throws: `unknown` when it could not be read.
	const privacy = policy.then((read): CalendarPrivacy => {
		if ('privacy' in read) return read.privacy;
		console.info(`[groups] a calendar's policy unread: ${errorKind(read.refused)}`);
		return 'unknown';
	});
	if ('scope' in holder) {
		let listed: CalendarListing | null;
		try {
			listed = await listCalendar(holder, group, space, {
				collection: GROUP_EVENT_COLLECTION,
				max: MEMBERS_ONLY_LIST_LIMIT,
				until: Date.now() + LISTING_WAIT_MS
			});
		} catch (e) {
			if (isKeptOut(e)) return null;
			throw e;
		}
		if (listed) {
			const read = await policy;
			if ('refused' in read && !isGroupsError(read.refused, 'unavailable')) {
				if (isKeptOut(read.refused)) return null;
				if (isGroupsError(read.refused)) throw read.refused;
			}
			return {
				events: listedEvents(group.did, listed.records),
				cutOff: listed.cutOff,
				membersPartial: false,
				privacy: await privacy
			};
		}
	}
	// Repo by repo: as the group, or a member without the listing. Never throws: `partial` when
	// they could not be read.
	const members = reads.members();
	const withMembers = async (events: FlatEventRecord[], cutOff: boolean) => {
		const theirs = await members;
		return {
			events: [...events, ...theirs.events],
			cutOff,
			membersPartial: theirs.partial,
			privacy: await privacy
		};
	};
	try {
		const { records, cutOff } = await reads.list();
		const events = records.flatMap((record) => membersOnlyEvent(group.did, record) ?? []);
		return await withMembers(events, cutOff);
	} catch (e) {
		// The group has written nothing there yet.
		if (isGroupsError(e, 'refused') && e.reason === 'record-not-found') {
			return withMembers([], false);
		}
		if (isKeptOut(e)) return null;
		throw e;
	}
}

/** The event `rkey` in `author`'s repo in the calendar, the group's own by default. Null for an
 *  event that is not there and for a reader kept out alike, so a page cannot tell one from the
 *  other. Any other failure throws. A member's repo is read only once the caller has checked they
 *  write there (`writesThere`). */
export async function readMembersOnlyEvent(
	reader: SpaceReader,
	groupDid: string,
	rkey: string,
	space: string,
	author = groupDid
): Promise<FlatEventRecord | null> {
	try {
		const found = await reader.get({
			space,
			repo: author,
			collection: GROUP_EVENT_COLLECTION,
			rkey
		});
		return found ? membersOnlyEvent(groupDid, found, author) : null;
	} catch (e) {
		if (isKeptOut(e)) return null;
		throw e;
	}
}

/** The calendar's writers, as its authority tracks them; null when the reader is kept out, as a
 *  page answers an event that is not there. Any other failure throws. */
export async function readWriters(
	reader: SpaceReader,
	space: string
): Promise<SpaceWriter[] | null> {
	try {
		return await reader.writers(space);
	} catch (e) {
		if (isKeptOut(e)) return null;
		throw e;
	}
}

/** The address of the event in `space`, the group's or a member's, that an RSVP's subject names,
 *  by the space record's address (`at:space/…`), as atmo and atmo.garden both write it; null for
 *  anything else. As `membersOnlyEventUri` writes it, so it is the same string as the event's.
 *
 *  The plain `at://group/community.lexicon.calendar.event/<key>` form is not taken: it is the address
 *  of the group's public event under that key, and keys are not kept apart for certain (the pages
 *  choose them), so an answer naming it may be an answer to the public event, never to be read as
 *  one to the members-only event. */
export function answeredEventUri(space: string, subject: unknown): string | null {
	const named = parseSpaceRecordUri((subject as { uri?: unknown } | null | undefined)?.uri);
	if (named?.space !== space || named.collection !== GROUP_EVENT_COLLECTION) return null;
	return spaceRecordUri(space, named.repo, GROUP_EVENT_COLLECTION, named.rkey);
}

/** One of a member's records in the calendar, by its own key and the CID it had when read. */
export interface OwnRecord {
	key: string;
	cid: string;
}

/** One of a member's answers in the calendar, by its own key. */
export interface OwnAnswer extends OwnRecord {
	status: RsvpStatus;
	createdAt: string;
}

/** A valid answer, as the lexicon has one: a status this site knows, a subject that is a strong
 *  ref (a URI and a well-formed CID), and a creation time if any as a string. Another app writing
 *  to the same calendar may have written anything; what is not one is no one's answer. */
function validAnswer(
	value: Record<string, unknown>
): { status: RsvpStatus; createdAt: string } | null {
	const status = RSVP_STATUSES.find((s) => value.status === `${RSVP_COLLECTION}#${s}`);
	if (!status) return null;
	const subject = value.subject as { uri?: unknown; cid?: unknown } | null | undefined;
	if (typeof subject?.uri !== 'string' || !isCid(subject.cid)) return null;
	if (value.createdAt !== undefined && typeof value.createdAt !== 'string') return null;
	return { status, createdAt: value.createdAt ?? '' };
}

/** Their own answers read, at most. Past it the listing is cut off, in whatever order the host
 *  lists them, so the one that counts may be among those left: what reads them says so. */
export const OWN_ANSWERS_LIMIT = 1000;

const newestFirst = (a: OwnAnswer, b: OwnAnswer) =>
	(Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0) ||
	(a.key < b.key ? 1 : a.key > b.key ? -1 : 0);

export interface OwnAnswers {
	/** By the address of the event each names (`answeredEventUri`), newest first. */
	byEventUri: Map<string, OwnAnswer[]>;
	/** Every record of theirs there that names each event, a valid answer or not: what taking
	 *  their answer back removes, so none is left that another app may still show. */
	recordsByEventUri: Map<string, OwnRecord[]>;
	/** How many records of theirs there are there, to any event or none: past `OWN_ANSWERS_LIMIT`
	 *  no listing of them is whole, so a save adds none at it. */
	total: number;
	/** The member had more than `OWN_ANSWERS_LIMIT` there: an answer of theirs may be missing. */
	cutOff: boolean;
}

/** The member's own answers in the calendar, by the address of the event each names, newest
 *  first: by `createdAt`, then by key. Each answer has a key of its own, which need not be the
 *  event's: atmo.garden gives each a new one and takes a person's newest, as this does, so an
 *  answer made there is theirs here too. None when their repo holds nothing there, which a host
 *  may say as "not found"; any other failure throws. */
export function readOwnAnswers(
	reader: SpaceReader,
	memberDid: string,
	space: string
): Promise<OwnAnswers> {
	return ownAnswers(space, () =>
		reader.list({ space, repo: memberDid, collection: RSVP_COLLECTION, max: OWN_ANSWERS_LIMIT })
	);
}

const LIST_RECORDS = 'com.atproto.space.listRecords';
/** Their own records are asked for a page at a time, so many. */
const OWN_PAGE = 100;
/** The most pages a read of their own records takes: as many as `OWN_ANSWERS_LIMIT` fills at the
 *  page size asked and one more to see whether there are more, twice over for a server that sends
 *  shorter pages than asked. A server that needs more is not read as having given them all. */
export const OWN_PAGES_MAX = 2 * (Math.ceil(OWN_ANSWERS_LIMIT / OWN_PAGE) + 1);

/** Their own records were listed, but not so that the listing can be taken as all of them: an
 *  answer with no list of records, a record without its collection, key, CID or value, a value
 *  that is not its CID's, a key listed twice, a cursor that is no string or comes round again, an
 *  empty page that names a further one, a page past the first that says there is nothing there,
 *  or more pages than `OWN_PAGES_MAX`. */
export class OwnRecordsUnclear extends Error {
	constructor(what: string) {
		super(`their own records were not listed whole: ${what}`);
		this.name = 'OwnRecordsUnclear';
	}
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** A repo with nothing in the space yet, as a server may say it: only ever on the first page,
 *  since on a later one it would say that what came before is gone. */
const isNothingThere = (e: unknown) =>
	e instanceof XrpcError &&
	e.status === 400 &&
	(e.error === 'RecordNotFound' || e.error === 'RepoNotFound');

/** The member's own answers in the calendar as `readOwnAnswers` gives them, read from their own
 *  server with their own sign-in: no credential and no host asked, so it reads alike while the
 *  host lets them read the calendar, once it keeps them out, and once the calendar or the group is
 *  gone, as their repo there stays theirs. Only to change or take back their own answers: what
 *  they may see of the calendar is the host's to say.
 *
 *  What is changed or deleted is chosen from this, so it is all of their records there or it
 *  throws: every page is read, each record checked against its CID, and the listing ends only
 *  where the server says it does, with a page that names no further one (the reference PDS names
 *  one after each full page, so the last is an empty one). A refusal, an outage, or anything
 *  `OwnRecordsUnclear` names throws; nothing is read as none but a first page that says so.
 *  `cutOff` past `OWN_ANSWERS_LIMIT`. */
export async function readOwnAnswersAtTheirServer(
	caller: CallerSession,
	space: string
): Promise<OwnAnswers> {
	const timed: XrpcHandle = (pathname, init) =>
		caller.handle(pathname, { ...init, signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) });
	const records: { rkey: string; cid: string; value: Record<string, unknown> }[] = [];
	const keys = new Set<string>();
	const cursors = new Set<string>();
	let cursor: string | undefined;
	for (let page = 0; ; page++) {
		if (page === OWN_PAGES_MAX) throw new OwnRecordsUnclear('too many pages');
		let found: Record<string, unknown>;
		try {
			found = await xrpc(
				timed,
				LIST_RECORDS,
				{
					query: {
						space,
						repo: caller.did,
						collection: RSVP_COLLECTION,
						limit: String(OWN_PAGE),
						...(cursor ? { cursor } : {})
					}
				},
				{ maxBytes: DEFAULT_ANSWER_LIMIT_BYTES }
			);
		} catch (e) {
			if (!isNothingThere(e)) throw e;
			if (page === 0) return answersOf(space, [], false);
			throw new OwnRecordsUnclear('a page past the first that says there is nothing there');
		}
		if (!Array.isArray(found.records)) throw new OwnRecordsUnclear('no records');
		for (const entry of found.records as unknown[]) {
			const { collection, rkey, cid, value } = isObject(entry) ? entry : {};
			if (collection !== RSVP_COLLECTION || !isRecordKey(rkey) || !isCid(cid) || !isObject(value))
				throw new OwnRecordsUnclear('a record without its collection, key, CID or value');
			if (keys.has(rkey)) throw new OwnRecordsUnclear('a key listed twice');
			if ((await recordCid(value).catch(() => null)) !== cid)
				throw new OwnRecordsUnclear("a value that is not its CID's");
			if (records.length === OWN_ANSWERS_LIMIT) return answersOf(space, records, true);
			keys.add(rkey);
			records.push({ rkey, cid, value });
		}
		const next = found.cursor;
		if (next === undefined || next === null || next === '') return answersOf(space, records, false);
		if (typeof next !== 'string') throw new OwnRecordsUnclear('a cursor that is no string');
		if (found.records.length === 0)
			throw new OwnRecordsUnclear('an empty page that names a further one');
		if (cursors.has(next) || next === cursor) throw new OwnRecordsUnclear('a cursor that repeats');
		cursors.add(next);
		cursor = next;
	}
}

/** Their records `list` gives, by the event each names; none when it says there are none there. */
async function ownAnswers(
	space: string,
	list: () => Promise<{ records: SpaceRecord[]; cutOff: boolean }>
): Promise<OwnAnswers> {
	let listed: { records: SpaceRecord[]; cutOff: boolean };
	try {
		listed = await list();
	} catch (e) {
		if (isGroupsError(e, 'refused') && e.reason === 'record-not-found') {
			return answersOf(space, [], false);
		}
		throw e;
	}
	return answersOf(space, listed.records, listed.cutOff);
}

/** Their records, by the event each names. */
function answersOf(
	space: string,
	records: { rkey: string; cid: string; value: Record<string, unknown> }[],
	cutOff: boolean
): OwnAnswers {
	const byEventUri = new Map<string, OwnAnswer[]>();
	const recordsByEventUri = new Map<string, OwnRecord[]>();
	for (const { rkey, cid, value } of records) {
		const event = answeredEventUri(space, value.subject);
		if (!event) continue;
		recordsByEventUri.set(event, [...(recordsByEventUri.get(event) ?? []), { key: rkey, cid }]);
		const valid = validAnswer(value);
		if (valid) {
			byEventUri.set(event, [...(byEventUri.get(event) ?? []), { key: rkey, cid, ...valid }]);
		}
	}
	for (const answers of byEventUri.values()) answers.sort(newestFirst);
	return { byEventUri, recordsByEventUri, total: records.length, cutOff };
}

/** The most members whose answers an event's page reads. */
export const ANSWERING_LIMIT = 100;

export interface EventAnswers {
	/** Each member's newest valid answer to the event. */
	byMember: Map<string, RsvpStatus>;
	/** A member's answers could not be read, the list of who writes there could not, or it stopped
	 *  at the limit: there may be more answers than these. */
	partial: boolean;
}

/** How long an event's page waits on members' answers before it shows those it has. */
export const ANSWERS_WAIT_MS = 3000;

/** Members' answers read at once: each is a request to that member's own server. */
export const ANSWERS_AT_ONCE = 8;

/** Without the host's listing: who answered the event (`event`, its address), for a member
 *  reading its page: each writer in the calendar, as its authority tracks them (`writers`, when the caller has already asked), read
 *  for their own answers there with the reader's own access, as a private event's page reads its
 *  guests'. The group itself writes events, never answers, and `except` (the reader, whose own
 *  answers the page reads anyway) is left to the caller. A few at a time, and only for `waitMs` in
 *  all, so one member's slow server holds no one's page up: what is not read by then is left out.
 *  Never throws: what could not be read makes it `partial`. */
export async function readEventAnswers(
	reader: SpaceReader,
	groupDid: string,
	space: string,
	{
		event,
		writers = reader.writers(space),
		waitMs = ANSWERS_WAIT_MS,
		atOnce = ANSWERS_AT_ONCE,
		except = ''
	}: {
		event: string;
		writers?: Promise<SpaceWriter[]>;
		waitMs?: number;
		atOnce?: number;
		except?: string;
	}
): Promise<EventAnswers> {
	const byMember = new Map<string, RsvpStatus>();
	let partial = false;
	let late = false;
	const reading = (async () => {
		let answering: string[];
		try {
			answering = (await writers)
				.filter((writer) => !writer.empty && writer.did !== groupDid && writer.did !== except)
				.map((writer) => writer.did);
		} catch (e) {
			console.info(`[groups] a calendar's writers unread: ${errorKind(e)}`);
			partial = true;
			return;
		}
		if (answering.length > ANSWERING_LIMIT) partial = true;
		await eachAtOnce(
			answering.slice(0, ANSWERING_LIMIT),
			atOnce,
			() => late,
			async (did) => {
				try {
					const own = await readOwnAnswers(reader, did, space);
					if (own.cutOff) partial = true;
					const status = own.byEventUri.get(event)?.[0]?.status;
					if (status) byMember.set(did, status);
				} catch (e) {
					console.info(`[groups] a member's answers unread: ${errorKind(e)}`);
					partial = true;
				}
			}
		);
	})();
	if ((await within(reading, waitMs, () => 'late' as const)) === 'late') {
		late = true;
		partial = true;
		console.info("[groups] a calendar's answers too slow to read them all");
	}
	// A copy: reads still running past the wait change nothing already shown.
	return { byMember: new Map(byMember), partial };
}

/** The most answers to one event read from the host's listing. */
export const LISTED_ANSWERS_LIMIT = 1000;

/** Who answered the event (`event`, its address), from the host's listing of the calendar: the
 *  answers that name it, every member's in one read, each checked as `readOwnAnswers` checks one,
 *  and each member's newest taken. The group's own repo holds no answers, and `except` (the
 *  reader, whose own the page reads from their own repo) is left to the caller. For `waitMs` in
 *  all: what is not read by then is left out. Null when the listing is not to be had
 *  (`isNoListing`), for `readEventAnswers` to read each member's repo. Never throws: an outage,
 *  a refusal, or more than `LISTED_ANSWERS_LIMIT` makes it `partial`. */
export async function readListedEventAnswers(
	caller: CallerSession,
	group: GroupAt,
	space: string,
	{
		event,
		except = '',
		waitMs = ANSWERS_WAIT_MS
	}: { event: string; except?: string; waitMs?: number }
): Promise<EventAnswers | null> {
	const byRepo = new Map<string, OwnAnswer[]>();
	let partial = false;
	let late = false;
	const reading = (async (): Promise<'listed' | 'no-listing'> => {
		try {
			const listed = await listCalendar(caller, group, space, {
				collection: RSVP_COLLECTION,
				max: LISTED_ANSWERS_LIMIT,
				field: 'subject.uri',
				equals: event,
				// No further page once the page has stopped waiting.
				until: Date.now() + waitMs,
				each: (record) => {
					if (late || record.repo === group.did || record.repo === except) return;
					const valid = validAnswer(record.value);
					if (!valid || answeredEventUri(space, record.value.subject) !== event) return;
					byRepo.set(record.repo, [
						...(byRepo.get(record.repo) ?? []),
						{ key: record.rkey, cid: record.cid, ...valid }
					]);
				}
			});
			if (!listed) return 'no-listing';
			if (listed.cutOff) partial = true;
		} catch (e) {
			console.info(`[groups] a calendar's listed answers unread: ${errorKind(e)}`);
			partial = true;
		}
		return 'listed';
	})();
	const read = await within(reading, waitMs, () => 'late' as const);
	if (read === 'no-listing') return null;
	if (read === 'late') {
		late = true;
		partial = true;
		console.info("[groups] a calendar's listed answers too slow to read them all");
	}
	const byMember = new Map<string, RsvpStatus>();
	for (const [did, answers] of byRepo) {
		const newest = [...answers].sort(newestFirst)[0];
		if (newest) byMember.set(did, newest.status);
	}
	return { byMember, partial };
}

/** Not over yet, soonest first. */
export function upcoming(events: FlatEventRecord[], now = Date.now()): FlatEventRecord[] {
	return events
		.filter((event) => Date.parse(event.endsAt ?? event.startsAt) >= now)
		.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
}
