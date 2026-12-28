// The paginated list queries — ONE definition per list, called by BOTH the
// route's page-1 `load()` and the load-more resumer.
//
// Page 1 and load-more are separate server entry points by necessity: an SSR
// `load()` that has `url`/`params`, and a remote command that has only an opaque
// cursor. A keyset cursor is specific to the query that produced it, so page 2
// is adjacent to page 1 only while every filter, sort, bound and limit agrees.
// One definition called from both entry points makes that agreement structural,
// rather than a property two call sites have to keep in step.
//
// Each query owns its filter values, any post-filter, and the envelope that
// continues it. Args arrive already validated — the trust boundary is
// `decodeCursor` for load-more and route `params` for page 1 — so a query
// receives values, never client input. See docs/development.md → "Load-more pagination".

import type { Client } from '@atcute/client';
import type { Database } from '@atmo-dev/contrail';
import { readCitySnapshot } from '#lib/server/cities.js';
import type { ActorIdentifier } from '@atcute/lexicons';
import {
	flattenEventRecords,
	listAuthoredEventsFromContrail,
	listCityEventsFromContrail,
	listDiscoverableEventsFromContrail
} from '#lib/contrail.js';
import { orQueryFromSlug } from '#lib/topics.js';
import { cityScope, type CityScope } from '#lib/cities.js';
import { hasEnded } from '#lib/past-events.js';
import { nextCursor, type CursorArgs, type CursorQuery } from './cursor';
import { literalSearch } from './search';
import { POPULAR_FILTER } from './discoverability';
import { weekendBounds } from './weekend';
import { cachedRead } from '#lib/server/edge-cache.js';

export const PAGE_SIZE = 20;
/** Most candidates one city hydration reads; the pipeline in contrail.config.ts takes no more. */
const CITY_HYDRATION_MAX = 60;

/**
 * One page of events plus the token that continues it. Page 1 and load-more
 * return the SAME shape — routes spread it and add their own page data.
 */
export type EventsPage = {
	events: ReturnType<typeof flattenEventRecords>;
	handles: Record<string, string>;
	cursor: string | null;
};

export const EMPTY_PAGE: EventsPage = { events: [], handles: {}, cursor: null };

function now(): string {
	return new Date().toISOString();
}

/**
 * Shape a contrail list response into a page, minting the next-page envelope for
 * the SAME query name + scope args, so a continuation can only resume this query.
 */
function toPage(
	q: CursorQuery,
	args: CursorArgs | undefined,
	response: Awaited<ReturnType<typeof listDiscoverableEventsFromContrail>>
): EventsPage {
	if (!response) return EMPTY_PAGE;
	const handles: Record<string, string> = {};
	for (const p of response.profiles ?? []) {
		if (p.handle) handles[p.did] = p.handle;
	}
	return {
		events: flattenEventRecords(response.records ?? []),
		handles,
		cursor: nextCursor(q, response.cursor ?? null, args)
	};
}

export async function weekendQuery(
	client: Client,
	weekend: string | undefined,
	cursor?: string
): Promise<EventsPage> {
	const bounds = weekendBounds(weekend);
	if (!bounds) return EMPTY_PAGE;
	const read = () =>
		listDiscoverableEventsFromContrail(client, {
			...bounds,
			profiles: false,
			sort: 'startsAt',
			order: 'asc',
			limit: PAGE_SIZE,
			cursor
		});
	// Share only the first public page, never a user-supplied keyset.
	const response = cursor ? await read() : await cachedRead(`home:weekend:${weekend}`, 60, read);
	return toPage('weekend', { weekend }, response);
}

/** The home discovery feed: upcoming, discoverable, soonest first. */
export async function eventsQuery(
	client: Client,
	args: { popular: boolean },
	cursor: string | null | undefined
): Promise<EventsPage> {
	const response = await listDiscoverableEventsFromContrail(client, {
		startsAtMin: now(),
		profiles: true,
		sort: 'startsAt',
		order: 'asc',
		limit: PAGE_SIZE,
		...(args.popular ? POPULAR_FILTER : {}),
		cursor: cursor ?? undefined
	});
	return toPage('events', { popular: args.popular }, response);
}

/**
 * Everything under way right now, soonest-ending first — the complete list that
 * every capped "happening now" block on the site points at.
 *
 * The blocks are previews: one card per host, so a host running several shows one
 * and counts the rest. That is a reasonable way to spend a shared list, but it is
 * only honest if the events it holds back are reachable, so this page carries no
 * per-host cap and pages to the end like any other list.
 *
 * `#lib/contrail/ongoing.ts` runs the same two bounds WITHOUT a cursor, because a
 * preview merged into another list must not touch that list's keyset. Here the
 * band IS the list, so it takes the ordinary keyset and belongs in this file with
 * the rest of them.
 *
 * One wrinkle worth naming: `now` moves between pages. Both bounds shift with it,
 * and forward paging is safe for the one that matters — events drop out of
 * `endsAtMin` at the FRONT of an endsAt-asc sort, which the cursor has already
 * passed. The other direction is a genuine gap: an event that starts mid-walk and
 * ends soon sorts before the cursor and will be missed until the reader reloads.
 * A live list cannot be a consistent snapshot and be live.
 */
export async function happeningNowQuery(
	client: Client,
	cursor: string | null | undefined,
	// SCOPE, so that a "see all" offered beside a scoped band leads to the same set
	// it counted. A topic band saying "See all 2" must not land on a global list of
	// 21: the number would describe one set and the page another.
	//
	// `slug` is re-derived to a search SERVER-side (as topicQuery does) and is
	// public-safe, so it rides in the cursor envelope. `search` is free text and
	// deliberately does NOT — same rule the search route follows, which is why a
	// term-scoped list refuses to resume an inbound ?cursor= on page 1.
	args?: { slug?: string; search?: string }
): Promise<EventsPage> {
	const asOf = now();
	const search = args?.slug ? orQueryFromSlug(args.slug) : literalSearch(args?.search ?? '');
	if (args?.slug && !search) return EMPTY_PAGE;
	const response = await listDiscoverableEventsFromContrail(client, {
		...(search ? { search } : {}),
		startsAtMax: asOf,
		endsAtMin: asOf,
		profiles: true,
		sort: 'endsAt',
		// Explicit: a range field defaults to `desc` in contrail's router, which
		// would lead with whatever runs longest instead of what ends soonest.
		order: 'asc',
		limit: PAGE_SIZE,
		cursor: cursor ?? undefined
	});
	return toPage('happening-now', args?.slug ? { slug: args.slug } : undefined, response);
}

/** A profile's upcoming events: authored by this actor, soonest first. */
export async function hostingQuery(
	client: Client,
	args: { actor: ActorIdentifier },
	cursor: string | null | undefined
): Promise<EventsPage> {
	const response = await listAuthoredEventsFromContrail(client, {
		actor: args.actor,
		startsAtMin: now(),
		sort: 'startsAt',
		order: 'asc',
		profiles: true,
		limit: PAGE_SIZE,
		cursor: cursor ?? undefined
	});
	return toPage('hosting', { actor: args.actor }, response);
}

/**
 * A profile's past events: authored by this actor, most recent first.
 *
 * The D1 bound is `startsAtMax`, which still admits an event that began earlier
 * and is STILL RUNNING, so the result is narrowed to events that have actually
 * ended. The narrowing lives in the query, so every page inherits it.
 *
 * It runs AFTER pagination: the cursor reflects the unfiltered keyset position,
 * which is what keeps page 2 adjacent to page 1. A page can therefore come back
 * short — or empty while more pages remain — so a caller must keep its "load
 * more" affordance alive for as long as there is a cursor, not for as long as
 * the page has events.
 */
export async function pastEventsQuery(
	client: Client,
	args: { actor: ActorIdentifier },
	cursor: string | null | undefined
): Promise<EventsPage> {
	const asOf = now();
	const response = await listAuthoredEventsFromContrail(client, {
		actor: args.actor,
		startsAtMax: asOf,
		sort: 'startsAt',
		order: 'desc',
		profiles: true,
		limit: PAGE_SIZE,
		cursor: cursor ?? undefined
	});
	const page = toPage('past-events', { actor: args.actor }, response);
	return { ...page, events: page.events.filter((e) => hasEnded(e, asOf)) };
}

/**
 * A topic list: upcoming discoverable events matching ANY of the topic's
 * hashtag terms. The search string is derived from the slug SERVER-side, so a
 * caller can never supply the query text. An unknown slug yields an empty page.
 */
export async function topicQuery(
	client: Client,
	args: { slug: string },
	cursor: string | null | undefined
): Promise<EventsPage> {
	const search = orQueryFromSlug(args.slug);
	if (!search) return EMPTY_PAGE;
	const response = await listDiscoverableEventsFromContrail(client, {
		search,
		startsAtMin: now(),
		sort: 'startsAt',
		order: 'asc',
		profiles: true,
		limit: PAGE_SIZE,
		cursor: cursor ?? undefined
	});
	return toPage('topic', { slug: args.slug }, response);
}

/** Periodically refreshed ordered membership, live cards. Snapshot ID + offset are deliberately
 * distinct from Contrail keysets: a refresh must never shift an in-flight walk.
 * Old/malformed/expired cursors end cleanly, never restart on a different set. */
export async function cityQuery(
	client: Client,
	args: CityScope,
	cursor: string | null | undefined,
	db: Database,
	{ profiles = true }: { profiles?: boolean } = {}
): Promise<EventsPage> {
	const scope = cityScope(args);
	if (!scope) return EMPTY_PAGE;
	let version: string | undefined;
	let offset = 0;
	if (cursor) {
		const match = /^city-snapshot:([0-9a-f-]{36}):(0|[1-9][0-9]{0,8})$/.exec(cursor);
		if (!match) return EMPTY_PAGE;
		version = match[1];
		offset = Number(match[2]);
	}
	const snapshot = await readCitySnapshot(db, scope, version);
	if (!snapshot || offset > snapshot.events.length) return EMPTY_PAGE;
	const events: EventsPage['events'] = [];
	const handles: Record<string, string> = {};
	// Refill holes: records deleted, hidden or moved since the snapshot, and copies of an event
	// that another record has been listed for since. The first read asks for exactly a page;
	// a read after a hole asks for three times what is missing, since where there is one hole
	// there are usually more (a mirror's whole batch). Work stays bounded, at 140 candidates a
	// request, so a short or empty page can still come back with a continuation.
	for (let attempt = 0; attempt < 3 && events.length < PAGE_SIZE; attempt++) {
		const missing = PAGE_SIZE - events.length;
		const want = attempt === 0 ? missing : Math.min(CITY_HYDRATION_MAX, missing * 3);
		// Do not prefilter by the OLD start time: an author may have
		// rescheduled it. The pipeline checks the current timestamp in SQL.
		const uris = snapshot.events.slice(offset, offset + want).map(([uri]) => uri);
		if (!uris.length) break;
		const response = await listCityEventsFromContrail(client, {
			...scope,
			uris,
			snapshot: snapshot.version,
			profiles,
			limit: uris.length
		});
		// Never advance past a failed hydration: let the client retry its cursor.
		if (!response) throw new Error('City event hydration failed');
		const records = new Map(
			flattenEventRecords(response.records ?? []).map((event) => [event.uri, event])
		);
		// Stop at the candidate that fills the page: the ones after it belong to the next.
		for (const uri of uris) {
			offset++;
			const event = records.get(uri);
			if (!event) continue;
			events.push(event);
			if (events.length === PAGE_SIZE) break;
		}
		for (const profile of response.profiles ?? [])
			if (profile.handle) handles[profile.did] = profile.handle;
	}
	return {
		events,
		handles,
		cursor: nextCursor(
			'city',
			offset < snapshot.events.length ? `city-snapshot:${snapshot.version}:${offset}` : null,
			scope
		)
	};
}

/** Upcoming full-text search through Contrail. An empty term matches nothing. */
export async function searchD1Query(
	client: Client,
	args: { term: string },
	cursor: string | null | undefined
): Promise<EventsPage> {
	const term = args.term.trim();
	if (!term) return EMPTY_PAGE;
	// Empty for a term that narrows nothing ("event"): every upcoming event is its result.
	const search = literalSearch(term);
	const response = await listDiscoverableEventsFromContrail(client, {
		...(search ? { search } : {}),
		startsAtMin: now(),
		sort: 'startsAt',
		order: 'desc',
		profiles: true,
		limit: PAGE_SIZE,
		cursor: cursor ?? undefined
	});
	return toPage('search-d1', undefined, response);
}
