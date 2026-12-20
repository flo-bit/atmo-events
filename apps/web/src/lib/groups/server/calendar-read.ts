// A group's members-only events, read from its calendar space: with a member's own access, which
// the group host gives only to the group's roles, so the host decides who sees them; or as the
// group, through a link that may post them, whose own records they are. The space may be one
// another app made and writes to as well: atmo.garden lets any member post an event there, kept in
// their own repo in the space. So an event is its author's and its key together: the group's own,
// or a member's, read with a member's own access from a repo the space's authority lists as a
// writer, never as the group.
//
// Only records of the event collection that are valid events are shown. The Groups database
// holds private records separately from the public index. Each log names an operation, never a person, a
// group or an event.
import type { SpaceReader, SpaceWriter } from '#lib/spaces/server/space-read.js';
import type { GroupRecord } from '@atmo-dev/contrail-groups';
import { groupIndex, readIndexedCalendar, unchangedSince } from './projection';
import * as v from '@atcute/lexicons/validations';
import {
	isCid,
	type GroupAt,
	parsePublishedPolicy,
	type RefusalReason,
	DEFAULT_ANSWER_LIMIT_BYTES,
	DEFAULT_TIMEOUT_MS
} from '@atmo-dev/groups';
import {
	isRecordKey,
	parseSpaceRecordUri,
	SPACE_POLICY_COLLECTION,
	spaceRecordUri
} from '@atmo-dev/groups/ids';
import { type SpaceRecord, createSpaceRepo, recordCid } from '@atmo-dev/groups/space';
import type { FlatEventRecord } from '#lib/contrail.js';
import { RSVP_COLLECTION, RSVP_STATUSES, type RsvpStatus } from '#lib/private-events/ids.js';
import { isPicture } from '#lib/private-events/pictures.js';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { mainSchema as eventSchema } from '../../../lexicon-types/types/community/lexicon/calendar/event';
import { calendarSkeyOf, calendarSpaceUri, membersOnlyEventUri } from '../calendar';
import { GROUP_EVENT_COLLECTION, SELF_KEY } from '../ids';
import type { GroupWriter } from './context';
import { isPermissionRefusal } from './person';
import { errorKind, isGroupsError, xrpc, XrpcError, type XrpcHandle } from './xrpc';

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

export function calendarPrivacy(published: unknown): CalendarPrivacy {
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
 *  group or a member. The pictures it cites are kept only when `pictures` says the page will load
 *  them from atmo's own picture route (`../pictures.ts`), which serves them to members only; any
 *  other picture, and any link to an outside one, is left out, since a page would load it from
 *  wherever it points, telling a third party someone is reading it. Null for what isn't an event,
 *  and with no start. */
export function membersOnlyEvent(
	groupDid: string,
	record: SpaceRecord,
	author = groupDid,
	pictures = false
): FlatEventRecord | null {
	if (record.collection !== GROUP_EVENT_COLLECTION) return null;
	const value = { ...record.value };
	const shown = pictures && Array.isArray(value.media) ? value.media.filter(isPicture) : [];
	delete value.media;
	if (shown.length > 0) value.media = shown;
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
	record: SpaceRecord,
	author = groupDid
): FlatEventRecord | null {
	if (!membersOnlyEvent(groupDid, record, author)) return null;
	return {
		...(record.value as unknown as FlatEventRecord),
		cid: record.cid,
		did: author,
		rkey: record.rkey,
		uri: eventUri(groupDid, author, record)
	};
}

/** How many of the calendar space's records a list reads, at most. */
export const MEMBERS_ONLY_LIST_LIMIT = 500;

export interface MembersOnlyList {
	/** The group's own, and those members wrote there, each by its author (`did`). */
	events: FlatEventRecord[];
	/** The result reached its record limit with more events available. */
	cutOff: boolean;
	/** A linked group account can only read the group's own records. */
	membersPartial: boolean;
	/** Whether the space is still for members alone, read beside the events. */
	privacy: CalendarPrivacy;
	/** For a member's own read: whether they may still read the calendar, on the evidence the list
	 *  was read on. Ask after anything awaited since, and show nothing of the list on a no. */
	still?: () => Promise<boolean>;
}

/** Whether `author` is a writer in the calendar, as its authority tracks them, with records there:
 *  a member's event is read only from such a repo. */
export function writesThere(writers: SpaceWriter[], author: string): boolean {
	return writers.some((writer) => writer.did === author && !writer.empty);
}

/** Members read the indexed calendar. A linked group account reads its own repo. */
export async function listMembersOnlyEvents(
	holder: GroupWriter | CallerSession,
	group: GroupAt
): Promise<MembersOnlyList | null> {
	const space = calendarSpaceUri(group.did);
	if ('scope' in holder) {
		const index = groupIndex(group.origin);

		const snapshot = await readIndexedCalendar(index, holder, group.did, space, [
			{ collection: GROUP_EVENT_COLLECTION, limit: 100, pages: MEMBERS_ONLY_LIST_LIMIT / 100 }
		]);
		if (!snapshot) return null;
		const [list] = snapshot.lists;
		return {
			events: list.records.flatMap((row) => indexedEvent(group.did, row, true) ?? []),
			cutOff: !!list.after,
			membersPartial: false,
			privacy: calendarPrivacy(snapshot.view.target.published),
			still: () => unchangedSince(index, snapshot)
		};
	}

	const repo = createSpaceRepo(holder, { context: 'group-session' });
	const privacy = readCalendarPrivacy(holder, group.did, space);
	const linked = async (events: FlatEventRecord[], cutOff: boolean) => ({
		events,
		cutOff,
		membersPartial: true,
		privacy: await privacy
	});
	try {
		const { records, cutOff } = await repo.list(space, GROUP_EVENT_COLLECTION, {
			max: MEMBERS_ONLY_LIST_LIMIT
		});
		const events = records.flatMap((record) => membersOnlyEvent(group.did, record) ?? []);
		return linked(events, cutOff);
	} catch (e) {
		if (isGroupsError(e, 'refused') && e.reason === 'record-not-found') return linked([], false);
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
	/** Every record naming each event, valid answer or not, as another app may count it. */
	recordsByEventUri: Map<string, OwnRecord[]>;
	/** Their RSVP records read in the calendar, to any event: all of them unless `cutOff`. */
	total: number;
	/** The member had more than `OWN_ANSWERS_LIMIT` there: an answer of theirs may be missing. */
	cutOff: boolean;
}

const LIST_RECORDS = 'com.atproto.space.listRecords';
const OWN_PAGE = 100;
/** Room for `OWN_ANSWERS_LIMIT` and one more page, doubled for a server that sends short pages. */
export const OWN_PAGES_MAX = 2 * (Math.ceil(OWN_ANSWERS_LIMIT / OWN_PAGE) + 1);

/** A listing of their own records that cannot be taken as complete. */
export class OwnRecordsUnclear extends Error {
	constructor(what: string) {
		super(`their own records were not listed whole: ${what}`);
		this.name = 'OwnRecordsUnclear';
	}
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** A repo with nothing in the space yet: believed only on the first page. */
const isNothingThere = (e: unknown) =>
	e instanceof XrpcError &&
	e.status === 400 &&
	(e.error === 'RecordNotFound' || e.error === 'RepoNotFound');

/** Their own answers, read from their own server with their own session, which works after the
 *  host keeps them out. Only for choosing what to change or delete, so it is complete, cut off
 *  past `OWN_ANSWERS_LIMIT` (`cutOff`), or it throws. */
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
/** Not over yet, soonest first. */
export function upcoming(events: FlatEventRecord[], now = Date.now()): FlatEventRecord[] {
	return events
		.filter((event) => Date.parse(event.endsAt ?? event.startsAt) >= now)
		.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
}

/** `pictures`: as `membersOnlyEvent` takes it. */
export function indexedEvent(group: string, row: GroupRecord, pictures = false) {
	// Never rebase a mismatched indexed record onto the group's default calendar.
	if (
		row.uri !== spaceRecordUri(calendarSpaceUri(group), row.did, GROUP_EVENT_COLLECTION, row.rkey)
	)
		return null;
	if (!row.cid || !row.value || typeof row.value !== 'object') return null;
	return membersOnlyEvent(
		group,
		{
			uri: row.uri,
			rkey: row.rkey,
			cid: row.cid,
			collection: GROUP_EVENT_COLLECTION,
			value: row.value as Record<string, unknown>
		},
		row.did,
		pictures
	);
}

/** Pick the same answer as the live reader when several apps wrote one. */
export function indexedAnswers(space: string, records: GroupRecord[], group: string) {
	const latest = new Map<string, Map<string, OwnAnswer>>();
	for (const row of records) {
		if (row.uri !== spaceRecordUri(space, row.did, RSVP_COLLECTION, row.rkey)) continue;
		if (row.did === group || !row.cid || !row.value || typeof row.value !== 'object') continue;
		const value = row.value as Record<string, unknown>;
		const uri = answeredEventUri(space, value.subject);
		const parsed = validAnswer(value);
		if (!parsed || !uri) continue;
		const byWriter = latest.get(uri) ?? new Map<string, OwnAnswer>();
		const next = { ...parsed, key: row.rkey, cid: row.cid };
		const prior = byWriter.get(row.did);
		if (!prior || newestFirst(next, prior) < 0) byWriter.set(row.did, next);
		latest.set(uri, byWriter);
	}
	return latest;
}
