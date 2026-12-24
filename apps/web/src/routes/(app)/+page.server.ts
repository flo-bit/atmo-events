import { env, waitUntil } from 'cloudflare:workers';
import {
	flattenEventRecord,
	flattenEventRecords,
	listDiscoverableEventsFromContrail,
	listEventRecordsFromContrail,
	withD1Retry
} from '#lib/contrail.js';
import { getServerClient } from '#lib/contrail/index.js';
import { POPULAR_FILTER } from '#lib/contrail/discoverability.js';
import { cachedRead } from '#lib/server/edge-cache.js';
import { dedupeByUri } from '#lib/dedupe-by-uri.js';
import { groupNames } from '#lib/groups/server/event-groups.js';
import { groupsEnabled } from '#lib/groups/server/enabled.js';
import { holdsGuestGrant, holdsHostGrant } from '#lib/private-events/scopes.js';
import { callerSession, type CallerSession } from '#lib/private-events/server/caller.js';
import { myPrivateEvents, type MyPrivateEvent } from '#lib/private-events/server/events.js';
import { errorKind } from '#lib/spaces/server/xrpc.js';
import type { PageServerLoad } from './$types';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
/** TTL for the global (non-personalized) home-page surface. It's identical for
 *  every visitor, so we serve it from the colo edge cache and only hit D1 on a
 *  miss. Short enough that new events/RSVPs surface within ~a minute. */
const GLOBAL_CACHE_TTL_S = 60;
/** How long Your events waits on the person's own server for their private events before it shows
 *  their public ones alone. */
const PRIVATE_EVENTS_WAIT_MS = 4000;

/** How long before that wait ends a group still being read is left out, so the rest are shown. */
const GROUP_EVENTS_MARGIN_MS = 500;

/** Their own private events, hosted or answered, for Your events. With groups on and a grant to act
 *  for them in groups, also the members-only events of their groups they are going to or interested
 *  in. `incomplete` when some private ones may be missing: a read failed or ran out of time, or there
 *  were more than were listed; `groupsUnread` when a group's calendar could not be read, so some of
 *  its members-only events may be missing. Never rejects, and settles within the wait, since the
 *  page streams it. */
async function ownPrivateEvents(
	caller: CallerSession
): Promise<{ events: MyPrivateEvent[]; incomplete: boolean; groupsUnread: boolean }> {
	const deadline = Date.now() + PRIVATE_EVENTS_WAIT_MS - GROUP_EVENTS_MARGIN_MS;
	// Kept going past the wait: a Worker cuts off what a response leaves running, which could leave
	// their session's lock held and stall their next request.
	const reading = myPrivateEvents(caller, {
		groups: groupsEnabled() && holdsGuestGrant(caller.scope),
		groupsBy: deadline,
		keepGoing: (group) => waitUntil(group.catch(() => {}))
	});
	waitUntil(reading.catch(() => {}));
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<'late'>((resolve) => {
		timer = setTimeout(() => resolve('late'), PRIVATE_EVENTS_WAIT_MS);
	});
	try {
		const found = await Promise.race([reading, late]);
		if (found !== 'late') {
			return {
				events: found.events,
				incomplete: found.incomplete,
				groupsUnread: found.groupsUnread
			};
		}
		return { events: [], incomplete: true, groupsUnread: false };
	} catch (e) {
		console.error(`[private-events] private events unread for the home page: ${errorKind(e)}`);
		return { events: [], incomplete: true, groupsUnread: false };
	} finally {
		clearTimeout(timer);
	}
}

/** Their session, when it holds a grant to read private events; null otherwise. Read from the
 *  session alone, so someone without a grant costs this page nothing. */
async function privateEventsReader(locals: App.Locals): Promise<CallerSession | null> {
	if (!locals.did) return null;
	const caller = await callerSession(locals.session ?? null);
	if (!caller) return null;
	return holdsGuestGrant(caller.scope) || holdsHostGrant(caller.scope, caller.did) ? caller : null;
}

export const load: PageServerLoad = async ({ locals, setHeaders }) => {
	const publicClient = getServerClient(env.DB);
	const nowIso = new Date().toISOString();

	const myEventsPromise = (async () => {
		if (!locals.did) return { upcoming: [], past: [] };
		const did = locals.did;

		const cutoff = new Date(Date.now() - SEVEN_DAYS_MS);
		const cutoffIso = cutoff.toISOString();

		const [rsvpResponse, hostingResponse] = await withD1Retry(() =>
			Promise.all([
				publicClient.get('rsvp.atmo.rsvp.listRecords', {
					params: { actor: did, hydrateEvent: true, limit: 100 }
				}),
				listEventRecordsFromContrail(publicClient, {
					actor: did,
					startsAtMin: cutoffIso,
					sort: 'startsAt',
					order: 'asc',
					limit: 100
				})
			])
		);

		const rsvpEvents = (rsvpResponse.ok ? (rsvpResponse.data.records ?? []) : [])
			.filter((r) => {
				const status = r.value?.status;
				return status?.endsWith('#going') || status?.endsWith('#interested');
			})
			.flatMap((r) => {
				if (!r.event) return [];
				const flat = flattenEventRecord(r.event);
				return flat ? [flat] : [];
			})
			.filter((e) => new Date(e.endsAt || e.startsAt) >= cutoff);

		const hostingEvents = hostingResponse ? flattenEventRecords(hostingResponse.records) : [];

		const all = dedupeByUri([...rsvpEvents, ...hostingEvents]);

		const nowMs = Date.now();
		const upcoming = all
			.filter((e) => new Date(e.endsAt || e.startsAt).getTime() >= nowMs)
			.sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime());
		const past = all
			.filter((e) => new Date(e.endsAt || e.startsAt).getTime() < nowMs)
			.sort((a, b) => new Date(b.startsAt).getTime() - new Date(a.startsAt).getTime());

		return { upcoming, past };
	})();

	// Global discovery list — same for every visitor, so cache it at the edge.
	// The key is static (no per-request `nowIso`), so a hit just means the
	// `startsAtMin` filter is up to one TTL stale — harmless for "upcoming".
	const globalPromise = cachedRead(
		`home:discoverable:going-records-${POPULAR_FILTER.rsvpsGoingCountMin}`,
		GLOBAL_CACHE_TTL_S,
		() =>
			withD1Retry(() =>
				listDiscoverableEventsFromContrail(publicClient, {
					startsAtMin: nowIso,
					...POPULAR_FILTER,
					sort: 'startsAt',
					order: 'asc',
					limit: 20
				})
			)
	);

	const [myEvents, response, reader] = await Promise.all([
		myEventsPromise,
		globalPromise,
		privateEventsReader(locals)
	]);
	// Their private events, and their groups' members-only ones, are read from their own server and
	// their groups' hosts, which can be slow, so they are streamed in after the page has drawn. A
	// signed-in person's page is theirs alone, so it is kept nowhere.
	const privateEvents = reader ? ownPrivateEvents(reader) : null;
	if (locals.did) setHeaders({ 'cache-control': 'private, no-store' });

	// The groups that wrote the events listed, by name. Not kept with the shared list, which is the
	// same for everyone: the directory is read for this request.
	const groups = await groupNames([
		...(response?.records ?? []),
		...myEvents.upcoming,
		...myEvents.past
	]);

	if (!response) {
		return {
			events: [],
			groups,
			handles: {} as Record<string, string>,
			myUpcoming: myEvents.upcoming,
			myPast: myEvents.past,
			privateEvents
		};
	}

	const handles: Record<string, string> = {};
	for (const p of response.profiles ?? []) {
		if (p.handle) handles[p.did] = p.handle;
	}

	return {
		events: flattenEventRecords(response.records),
		groups,
		handles,
		myUpcoming: myEvents.upcoming,
		myPast: myEvents.past,
		privateEvents
	};
};
