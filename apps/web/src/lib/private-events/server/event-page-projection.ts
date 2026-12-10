// A private event's page, read from the contrail-spaces projection (./projection.ts) rather than
// live from each writer's PDS. Same shape and same rules as the live read in ./events.ts.
import type { SpacePerson } from '@atmo-dev/contrail-spaces';
import { SpacesRuntimeError, type IntegratedSpacesRuntime } from '@atmo-dev/contrail-spaces/worker';
import { buildAttendee, getProfileBlobUrl, type AttendeeInfo } from '#lib/contrail.js';
import { errorKind } from '#lib/spaces/server/xrpc.js';
import {
	EVENT_COLLECTION,
	eventSpace,
	eventUri,
	RSVP_COLLECTION,
	RSVP_STATUSES,
	type EventAddress,
	type RsvpStatus
} from '../ids';
import type { CallerSession } from './caller';
import {
	flatEvent,
	withoutSelfLoading,
	type Guest,
	type Person,
	type PrivateEventPage
} from './events';
import { inSpace, NotLetIn, projection } from './projection';

/** A row as the projection gives one back: contrail's record row, with its value parsed. */
export interface Row {
	uri: string;
	did: string;
	rkey: string;
	cid: string;
	value: Record<string, unknown>;
}

/** Older than this, a page view asks for a sync in the background. With no webhooks and no cron,
 *  this is what brings in an answer written by another app, or by someone on another server who
 *  answered without atmo. atmo's own writes are synced as they are made. */
export const STALE_MS = 60_000;

/** The most a page reads at once (the package's own limit), and how many such pages: past that,
 *  the page says some answers may be missing. */
const RSVP_PAGE = 200;
const MAX_RSVP_PAGES = 10;

function rsvpStatus(address: EventAddress, value: Record<string, unknown>): RsvpStatus | null {
	const subject = value.subject as { uri?: unknown } | undefined;
	if (subject?.uri !== eventUri(address)) return null;
	return RSVP_STATUSES.find((s) => value.status === `${RSVP_COLLECTION}#${s}`) ?? null;
}

function asPerson(did: string, known: SpacePerson | undefined): Person {
	const avatar = known?.avatar
		? { $type: 'blob', ref: { $link: known.avatar.cid }, mimeType: known.avatar.mimeType }
		: undefined;
	return {
		did,
		...(known?.handle ? { handle: known.handle } : {}),
		...(known?.displayName || avatar ? { value: { displayName: known?.displayName, avatar } } : {})
	};
}

/** The event's record, or null when the projection hasn't got it. */
export async function eventRow(
	runtime: IntegratedSpacesRuntime,
	caller: CallerSession,
	address: EventAddress
): Promise<Row | null> {
	try {
		const { record } = await runtime.getSpaceRecord<Row>({
			userDid: caller.did,
			space: eventSpace(address),
			collection: EVENT_COLLECTION,
			uri: eventUri(address)
		});
		// Only the host's own record is the event.
		return record.did === address.host ? record : null;
	} catch (e) {
		if (e instanceof SpacesRuntimeError && e.code === 'RecordNotFound') return null;
		throw e;
	}
}

/** Every answer in the space, page by page; `more` when it stopped before the end. */
async function rsvpRows(
	runtime: IntegratedSpacesRuntime,
	caller: CallerSession,
	space: string
): Promise<{ rows: Row[]; more: boolean }> {
	const rows: Row[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < MAX_RSVP_PAGES; page++) {
		const found = await runtime.listSpaceRecords<Row>({
			userDid: caller.did,
			space,
			collection: RSVP_COLLECTION,
			limit: RSVP_PAGE,
			...(cursor ? { cursor } : {})
		});
		rows.push(...found.records);
		cursor = found.cursor;
		if (!cursor || found.records.length === 0) return { rows, more: false };
	}
	return { rows, more: true };
}

/** Null when the caller may not see it, and when it isn't there, alike. An answer counts only from
 *  someone the projection still holds: a person taken off the list leaves it at the next sync. */
export async function readPrivateEventPageFromProjection(
	caller: CallerSession,
	address: EventAddress
): Promise<PrivateEventPage | null> {
	const { host } = address;
	const space = eventSpace(address);
	let read;
	try {
		read = await inSpace(caller, space, async (runtime) => {
			const event = await eventRow(runtime, caller, address);
			if (!event) return null;
			const [rsvps, state] = await Promise.all([
				rsvpRows(runtime, caller, space),
				runtime.getSpaceState({ userDid: caller.did, space })
			]);
			return { event, ...rsvps, state };
		});
	} catch (e) {
		if (e instanceof NotLetIn) return null;
		throw e;
	}
	if (!read) return null;
	const event = flatEvent(host, read.event);
	if (!event) return null;

	const runtime = projection();
	const synced = read.state.lastSyncedAt ? Date.parse(read.state.lastSyncedAt) : 0;
	if (Date.now() - synced > STALE_MS) {
		// Not awaited: this page shows the copy as it is, the next one the newer.
		runtime.syncSpace({ userDid: caller.did, space }).catch((e) => {
			console.info(`[private-events] background sync not started: ${errorKind(e)}`);
		});
	}

	const answers = new Map<string, RsvpStatus>();
	const shown: { did: string; status: 'going' | 'interested' }[] = [];
	let viewerStatus: RsvpStatus | null = null;
	for (const row of read.rows) {
		// One answer per guest: the record under the event's own key, in their own repo.
		if (row.rkey !== address.rkey) continue;
		const status = rsvpStatus(address, row.value);
		if (!status) continue;
		answers.set(row.did, status);
		if (row.did === caller.did) viewerStatus = status;
		if (status !== 'notgoing') shown.push({ did: row.did, status });
	}

	// The host's guests, including those who haven't answered: the member list, read with the host's
	// own session and kept beside the projection for a minute.
	const members =
		caller.did === host ? await runtime.listSpaceMembers({ session: caller, space }) : null;
	const memberDids = members?.members.map((m) => m.did) ?? [];
	const named = await runtime.namePeople([
		...new Set([host, ...shown.map(({ did }) => did), ...memberDids])
	]);
	const people = new Map(Object.entries(named).map(([did, p]) => [did, asPerson(did, p)]));

	const going: AttendeeInfo[] = [];
	const interested: AttendeeInfo[] = [];
	for (const { did, status } of shown) {
		const attendee = buildAttendee(did, status, [people.get(did) ?? { did }]);
		(status === 'going' ? going : interested).push(attendee);
	}
	const failed = new Set(read.state.failedWriters);
	const guests: Guest[] | null = members
		? memberDids.map((did) => {
				const person = people.get(did) ?? { did };
				const avatar = getProfileBlobUrl(did, person.value?.avatar);
				return {
					did,
					handle: person.handle ?? null,
					name: person.value?.displayName || person.handle || did,
					...(avatar ? { avatar } : {}),
					answer: answers.get(did) ?? null,
					answerUnread: failed.has(did) || read.more
				};
			})
		: null;

	return {
		// Its stream links stay, as on the live page.
		event: withoutSelfLoading(event),
		host: people.get(host) ?? { did: host },
		attendees: {
			going,
			interested,
			goingCount: going.length,
			interestedCount: interested.length
		},
		viewerStatus,
		answersUnread: failed.size > 0 || read.more,
		guests,
		guestsCapped: members?.capped ?? false
	};
}
