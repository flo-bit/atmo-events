import { env } from 'cloudflare:workers';
import { dev } from '$app/env';
import { cityScope, type CityScope } from '#lib/cities.js';
import { ensureInit, getServerClient, profilesOf } from '#lib/contrail/index.js';
import { cityQuery, EMPTY_PAGE } from '#lib/contrail/queries.js';
import { NEARBY_RADIUS_KM, readNearbyPage, refreshCitySnapshot } from '#lib/server/cities.js';

// Only the city directory accepts an explicit selection. Home uses the request location.
export async function nearbyEvents(
	request: Request,
	{
		params = new URLSearchParams(),
		indexedOnly = false
	}: { params?: URLSearchParams; indexedOnly?: boolean }
) {
	try {
		if (dev) {
			await ensureInit(env.DB);
			await refreshCitySnapshot(env.DB);
		}
		const cf = (request as Request & { cf?: Parameters<typeof readNearbyPage>[1] }).cf;
		const choosing = params.has('choose');
		const search = (params.get('q') ?? '').slice(0, 256);
		const selected = params.has('city')
			? {
					city: (params.get('city') ?? '').slice(0, 256),
					country: (params.get('country') ?? '').slice(0, 256),
					region: (params.get('region') ?? '').slice(0, 256)
				}
			: undefined;
		const result = await readNearbyPage(env.DB, choosing ? undefined : (selected ?? cf), search, {
			explicit: !choosing && !!selected
		});
		if (choosing || !result.detected)
			return { mode: 'choose' as const, cities: result.cities, search };
		const query = (city: CityScope) =>
			cityQuery(getServerClient(env.DB), cityScope(city)!, null, env.DB, {
				profiles: !indexedOnly
			});
		let shown = result.matched;
		let page = shown ? await query(shown) : EMPTY_PAGE;
		const noLocalEvents = !shown || (!page.events.length && !page.cursor);
		let distanceKm: number | null = null;
		if (noLocalEvents) {
			shown = null;
			// The snapshot may still list expired/deleted/hidden events. Try the
			// bounded nearest candidates, not just the first stale catalog entry.
			for (const candidate of result.nearby) {
				const next = await query(candidate.city);
				if (!next.events.length && !next.cursor) continue;
				shown = candidate.city;
				page = next;
				distanceKm = Math.round(candidate.distanceKm);
				break;
			}
		}
		// Only look up hosts for the final visible page, never skipped candidates.
		if (indexedOnly && page.events.length) {
			const hosts = [...new Set(page.events.map((event) => event.did))];
			const profiles = await profilesOf(env.DB, hosts, { indexedOnly: true }).catch(() => null);
			for (const did of hosts) {
				const handle = profiles?.[did]?.find((profile) => profile.handle)?.handle;
				if (handle) page.handles[did] = handle;
			}
		}
		return {
			mode: 'events' as const,
			detected: result.detected,
			locationSource: selected ? ('selected' as const) : ('ip' as const),
			shown,
			noLocalEvents,
			distanceKm,
			radiusKm: NEARBY_RADIUS_KM,
			...page
		};
	} catch (error) {
		console.warn('[cities] nearby events unavailable:', error);
		return { mode: 'unavailable' as const };
	}
}
