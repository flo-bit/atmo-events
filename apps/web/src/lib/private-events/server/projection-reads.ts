// The rest of a private event's reads from the contrail-spaces projection (./projection.ts): the
// event alone, its pictures, and the caller's own events. Same answers as the live reads in
// ./events.ts, which use these when the projection is on.
import { SpacesRuntimeError } from '@atmo-dev/contrail-spaces/worker';
import type { FlatEventRecord } from '#lib/contrail.js';
import { errorKind } from '#lib/spaces/server/xrpc.js';
import { parseSpaceUri } from '#lib/spaces/uri.js';
import { eventSpace, PRIVATE_CALENDAR_TYPE, singleEvent, type EventAddress } from '../ids';
import { citedPicture, MAX_PICTURE_BYTES } from '../pictures';
import type { CallerSession } from './caller';
import { holdsGuestGrant, holdsHostGrant } from '../scopes';
import { eventRow, refreshIfStale } from './event-page-projection';
import { flatEvent } from './events';
import { inSpace, NotLetIn, projection } from './projection';

/** As a page takes it; null when it isn't there for the caller, or isn't an event. */
export async function eventFromProjection(
	caller: CallerSession,
	address: EventAddress
): Promise<FlatEventRecord | null> {
	try {
		const row = await inSpace(caller, eventSpace(address), (runtime) =>
			eventRow(runtime, caller, address)
		);
		return row ? flatEvent(address.host, row) : null;
	} catch (e) {
		if (e instanceof NotLetIn) return null;
		throw e;
	}
}

/** One picture the event cites, read by the projection from the host's server with the space's
 *  credential and checked against its CID. Null for an event that isn't there for them, a CID it
 *  doesn't cite and a blob that isn't there alike. The type is the record's. */
export async function eventPictureFromProjection(
	caller: CallerSession,
	address: EventAddress,
	cid: string
): Promise<{ bytes: Uint8Array<ArrayBuffer>; type: string } | null> {
	const space = eventSpace(address);
	try {
		return await inSpace(caller, space, async (runtime) => {
			const row = await eventRow(runtime, caller, address);
			const event = row && flatEvent(address.host, row);
			const picture = citedPicture(event?.media, cid);
			if (!row || !picture) return null;
			const found = await runtime
				.getSpaceBlob({
					userDid: caller.did,
					space,
					uri: row.uri,
					cid,
					maxBytes: MAX_PICTURE_BYTES
				})
				.catch((e) => {
					if (e instanceof SpacesRuntimeError && (e.status === 404 || e.status === 413)) {
						return null;
					}
					throw e;
				});
			return found && { bytes: new Uint8Array(found.bytes), type: picture.content.mimeType };
		});
	} catch (e) {
		if (e instanceof NotLetIn) return null;
		throw e;
	}
}

const LIST_LIMIT = 100;
const MAX_PAGES = 10;

/** How many of the list's spaces are read at once. A space whose grant lapsed, or that they were
 *  added to and never opened, is read only after a round of requests to PDSes for access. */
const READS_AT_ONCE = 6;

/** `work` for each item, at most `atOnce` at a time; the results in the items' order. */
async function inTurns<T, R>(
	items: T[],
	atOnce: number,
	work: (item: T) => Promise<R>
): Promise<R[]> {
	const results: R[] = [];
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			results[i] = await work(items[i]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, worker));
	return results;
}

/** The spaces the projection knows this person in: those they read, those whose grant lapsed, and
 *  those a host's guest list names them in though they never opened them here. Candidates only:
 *  each is read through `inSpace`, which asks the space's PDS again when their grant has lapsed. */
async function projectedSpaces(
	caller: CallerSession
): Promise<{ spaces: string[]; cutOff: boolean }> {
	const spaces: string[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < MAX_PAGES; page++) {
		const found = await projection().listSpaces({
			userDid: caller.did,
			spaceType: PRIVATE_CALENDAR_TYPE,
			includeLapsed: true,
			includeInvited: true,
			limit: LIST_LIMIT,
			...(cursor ? { cursor } : {})
		});
		spaces.push(...found.spaces.map((s) => s.uri));
		cursor = found.cursor;
		if (!cursor || found.spaces.length === 0) return { spaces, cutOff: found.truncated };
	}
	return { spaces, cutOff: true };
}

/** Each listed space's event, read as a page would; `unread` counts those that failed. Someone not
 *  let in, a space without an event, and a group's calendar are left out. */
export async function eventsInSpaces(
	caller: CallerSession,
	listed: { spaces: string[]; cutOff: boolean }
): Promise<{ found: { address: EventAddress; event: FlatEventRecord }[]; incomplete: boolean }> {
	const fromProjection = await projectedSpaces(caller);
	const spaces = [...new Set([...listed.spaces, ...fromProjection.spaces])];
	const guest = holdsGuestGrant(caller.scope);
	const host = holdsHostGrant(caller.scope, caller.did);
	// The package queues work beyond the request, so bound the total as well as concurrent reads.
	const refreshBudget = { remaining: READS_AT_ONCE };
	let unread = 0;
	const found = await inTurns(spaces, READS_AT_ONCE, async (uri) => {
		// Not a private calendar's address: skip it.
		const parsed = parseSpaceUri(uri);
		if (parsed?.type !== PRIVATE_CALENDAR_TYPE) return null;
		// A group's calendar has the same type: `inSpace` refuses it by its published policy before
		// letting anyone in, so it is left out as one they may not read. If that policy can't be read,
		// nothing is read and the space counts as unread. Its members-only events are read live, by the
		// groups code.
		if (parsed.authority === caller.did ? !host : !guest) return null;
		const address = singleEvent(parsed.authority, parsed.key);
		const event = await eventFromProjection(caller, address).catch((e) => {
			console.info(`[private-events] a space unread for the list: ${errorKind(e)}`);
			unread++;
			return null;
		});
		if (!event) return null;
		// Keep state reads and refresh requests within the list's concurrency limit.
		try {
			const runtime = projection();
			const state = await runtime.getSpaceState({ userDid: caller.did, space: uri });
			await refreshIfStale(runtime, caller.did, uri, state.lastSyncedAt, refreshBudget);
		} catch (e) {
			console.info(`[private-events] freshness unavailable: ${errorKind(e)}`);
		}
		return { address, event };
	});
	return {
		found: found.filter((f) => f !== null),
		incomplete: listed.cutOff || fromProjection.cutOff || unread > 0
	};
}
