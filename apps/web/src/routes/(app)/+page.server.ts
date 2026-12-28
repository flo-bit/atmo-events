import { env } from 'cloudflare:workers';
import { fromDate, startOfWeek, toCalendarDate } from '@internationalized/date';
import {
	flattenEventRecords,
	getProfileBlobUrl,
	listDiscoverableEventsFromContrail,
	withD1Retry
} from '#lib/contrail.js';
import { getServerClient, profilesOf } from '#lib/contrail/index.js';
import { weekendQuery } from '#lib/contrail/queries.js';
import { localWeekend } from '#lib/contrail/weekend.js';
import { POPULAR_FILTER } from '#lib/contrail/discoverability.js';
import { cachedRead } from '#lib/server/edge-cache.js';
import { nearbyEvents } from '#lib/server/nearby-events.js';
import { readCityCatalog } from '#lib/server/cities.js';
import { readTopicCounts } from '#lib/server/topic-counts.js';
import { yourEvents } from '#lib/server/your-events.js';
import type { PageServerLoad } from './$types';

// A request zone is only a hint. Recheck against the device after hydration;
// only the public weekend bounds go into the response and shared cache key.
function requestWeekend(request: Request, now: Date) {
	const zone = (request as Request & { cf?: { timezone?: string } })?.cf?.timezone;
	if (zone) {
		try {
			const day = toCalendarDate(fromDate(now, zone));
			const saturday = startOfWeek(day, 'en-US', 'mon').add({ days: 5 });
			return `${+saturday.toDate(zone)}:${+saturday.add({ days: 2 }).toDate(zone)}`;
		} catch {
			// An unsupported zone must not block discovery.
		}
	}
	return localWeekend(now);
}

// Read only the published snapshots. Cold installs still have the directory links.
async function directories() {
	// Keep independent hits when the other snapshot is unavailable. cachedRead
	// skips null results, so transient failures are retried on the next visit.
	const [cities, topicCounts] = await Promise.all([
		cachedRead(
			'home:cities',
			900,
			async () =>
				(await readCityCatalog(env.DB))
					?.sort((a, b) => b.count - a.count)
					.slice(0, 12)
					.map(({ city, country, region }) => ({ city, country, region })) ?? null
		).catch(() => null),
		cachedRead(
			'home:topics',
			900,
			async () => (await readTopicCounts(env.DB))?.counts ?? null
		).catch(() => null)
	]);
	return { cities: cities ?? [], topicCounts };
}

export const load: PageServerLoad = async ({ locals, request, setHeaders }) => {
	// Signed-in responses already get this header from yourEvents. Even the
	// directory fallback must not be reused for a request from another city.
	if (!locals.did) setHeaders({ 'cache-control': 'private, no-store' });
	const client = getServerClient(env.DB);
	const now = new Date();
	const discover = (
		key: string,
		filters: Parameters<typeof listDiscoverableEventsFromContrail>[1]
	) =>
		cachedRead(`home:rows:${key}`, 60, async () => {
			const response = await withD1Retry(() =>
				listDiscoverableEventsFromContrail(client, {
					startsAtMin: now.toISOString(),
					sort: 'startsAt',
					order: 'asc',
					limit: 20,
					profiles: false,
					...filters
				})
			);
			if (!response) return null;
			const events = flattenEventRecords(response.records);
			const handles: Record<string, string> = {};
			const avatars: Record<string, string[]> = {};
			// The normal profile expansion can fetch from remote servers on a miss.
			// Instead, on Popular only, read up to 20 hosts and 60 Going guests locally.
			if (filters.hydrateRsvps && events.length) {
				const people = new Set(events.map((e) => e.did));
				for (const event of events)
					if (event.rsvpExpected !== false)
						for (const guest of event.rsvps?.going ?? []) people.add(guest.did);
				const profiles = await profilesOf(env.DB, [...people], { indexedOnly: true }).catch(
					() => null
				);
				for (const event of events) {
					const handle = profiles?.[event.did]?.find((p) => p.handle)?.handle;
					if (handle) handles[event.did] = handle;
					const going = new Set(event.rsvps?.going?.map((r) => r.did));
					if (going.size && event.rsvpExpected !== false)
						avatars[event.uri] = [...going]
							.flatMap((did) => {
								const value = profiles?.[did]?.find((p) => p.value)?.value as
									{ avatar?: unknown } | undefined;
								return value?.avatar ? (getProfileBlobUrl(did, value.avatar, 'avatar') ?? []) : [];
							})
							.slice(0, 3);
					delete event.rsvps;
				}
			}
			return { events, handles, avatars };
		});
	// Only sample attendees for the popular row. No per-event lookups or hydration
	// on the general list, and no private data in the shared reads.
	const weekend = requestWeekend(request, now);
	const [popular, all, places, mine, local, weekendPage] = await Promise.all([
		discover(`popular-${POPULAR_FILTER.rsvpsGoingCountMin}`, {
			...POPULAR_FILTER,
			hydrateRsvps: 3
		}),
		discover('all', {}),
		directories(),
		yourEvents(locals, setHeaders, true),
		request && 'cf' in request ? nearbyEvents(request, { indexedOnly: true }) : null,
		weekendQuery(client, weekend).catch(() => null)
	]);
	return {
		weekend: weekendPage ? weekend : null,
		weekendEvents: weekendPage?.events ?? [],
		nearby:
			local?.mode === 'events' && local.shown && local.events.length
				? { city: local.shown.city, events: local.events, handles: local.handles }
				: null,
		events: popular?.events ?? [],
		handles: popular?.handles ?? {},
		avatars: popular?.avatars ?? {},
		upcoming: all?.events ?? [],
		...places,
		...mine
	};
};
