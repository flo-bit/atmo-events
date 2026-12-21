import { visibleRecordSql, type Database } from '@atmo-dev/contrail';
import { cellToLatLng, getResolution, isValidCell } from 'h3-js';
import { normalizeCityField, type City, type CityScope } from '#lib/cities.js';
import { discoverableSql } from '#lib/contrail/discoverability.js';
import {
	cityNameKey,
	citySearchNames,
	countryCode,
	normalizeCityAddress
} from './city-normalization';
import { SnapshotReads } from './snapshot-reads';
import { cachedRead } from './edge-cache';
import {
	ensureEventDedupSchema,
	eventDuplicatesCaughtUp,
	notDuplicateSql
} from './event-duplicates';

export const CITY_SNAPSHOT_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const CITY_SNAPSHOT_RETENTION_MS = 24 * 60 * 60 * 1000;
export const NEARBY_RADIUS_KM = 200;
export const NEARBY_CANDIDATE_LIMIT = 5;
const LEASE_MS = 5 * 60 * 1000;
const CHUNK_CHARACTERS = 64 * 1024; // At most 256 KB UTF-8, below D1's 2 MB value limit.
const DEFINITION = 'cities:v4';
// A snapshot built once the copy filter had caught up with the index (event-duplicates.ts).
// It is a definition of its own so that the first tick after catching up rebuilds at once:
// a snapshot from before still lists every copy, and its pages come back short until the
// next rebuild six hours later. Readers take either.
const DEFINITION_COLLAPSED = `${DEFINITION}+copies`;
const VERSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOCATIONS = `json_each(CASE WHEN json_type(r.record, '$.locations') = 'array'
	THEN json_extract(r.record, '$.locations') ELSE '[]' END) l`;
const ADDRESS = `CASE WHEN l.type = 'object' THEN l.value ELSE '{}' END`;
const field = (name: string) => `json_extract(${ADDRESS}, '$.${name}')`;
const text = (name: string) => `CASE WHEN json_type(${ADDRESS}, '$.${name}') = 'text'
	THEN ${field(name)} ELSE '' END`;
const ADDRESS_CONDITION = `(${field('$type')} = 'community.lexicon.location.address'
	OR ${field('$type')} IS NULL OR ${field('$type')} = '')
	AND ${text('locality')} != ''
	AND length(${text('locality')}) <= 256
	AND length(${text('country')}) <= 256 AND length(${text('region')}) <= 256`;
// A city's venue points farther apart than this are not reliable evidence of
// one location (e.g. conflicting publisher data or homonymous localities).
const MAX_CITY_POINT_SPREAD_KM = 100;
const PHYSICAL = `COALESCE(json_extract(r.record, '$.mode'), '')
	NOT IN ('community.lexicon.calendar.event#virtual', 'virtual')`;
const ACTIVE = `COALESCE(json_extract(r.record, '$.status'), '')
	NOT IN ('community.lexicon.calendar.event#cancelled', 'cancelled', 'canceled')`;
const UPCOMING = `julianday(json_extract(r.record, '$.startsAt')) >= julianday(?)`;
const scopeKey = (scope: CityScope) => JSON.stringify([scope.city, scope.country, scope.region]);
type Variant = [city: string, country: string, region: string];
type Point = { latitude: number; longitude: number };
type CatalogCity = City & { scope: CityScope; variants: Variant[]; point?: Point };
/** Ordering/membership only. Event bodies and RSVP/profile data are never cached. */
export type CityMember = [uri: string, startsAt: string];
type BuiltCity = CatalogCity & { events: CityMember[] };
type Head = { version: string; updated_at: number };

function validPoint(value: unknown): Point | undefined {
	if (!value || typeof value !== 'object') return undefined;
	const { latitude, longitude } = value as Record<string, unknown>;
	const coordinate = (v: unknown) =>
		typeof v === 'number' || (typeof v === 'string' && v.trim()) ? Number(v) : NaN;
	const lat = coordinate(latitude);
	const lon = coordinate(longitude);
	return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
		? { latitude: lat, longitude: lon }
		: undefined;
}

// H3 cells coarser than resolution 4 cover too large an area for a useful
// nearby-city estimate. Use the center; this is not an exact venue.
function eventPoint(value: unknown): Point | undefined {
	if (!value || typeof value !== 'object') return undefined;
	const location = value as Record<string, unknown>;
	if (location.type === 'community.lexicon.location.geo') return validPoint(location);
	if (
		location.type === 'community.lexicon.location.hthree' &&
		typeof location.value === 'string' &&
		isValidCell(location.value) &&
		getResolution(location.value) >= 4
	) {
		const [latitude, longitude] = cellToLatLng(location.value);
		return validPoint({ latitude, longitude });
	}
	return undefined;
}

function distanceKm(a: Point, b: Point): number {
	const rad = Math.PI / 180;
	const dLat = (b.latitude - a.latitude) * rad;
	const dLon = (b.longitude - a.longitude) * rad;
	const h =
		Math.sin(dLat / 2) ** 2 +
		Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLon / 2) ** 2;
	return 12742 * Math.asin(Math.sqrt(Math.min(1, h)));
}

const ADDRESS_TYPE = 'community.lexicon.location.address';
const POINT_TYPES = ['community.lexicon.location.geo', 'community.lexicon.location.hthree'];
/** Events one statement of the catalog build reads. */
const CATALOG_PAGE = 2000;

/** One spelling of a city as publishers wrote it, with the events at it and their points. */
type RawCity = CityScope & { events: Map<string, string>; points: unknown[] };

/** An event's addresses and its point, read as cityConditions reads them in SQL: `locality`,
 * `country` and `region` count only as JSON strings, and an address is a location of the
 * address type, or of no type with a locality. */
function eventAddresses(locations: unknown): { addresses: CityScope[]; point: unknown } {
	const objects = (Array.isArray(locations) ? locations : []).filter(
		(location): location is Record<string, unknown> =>
			!!location && typeof location === 'object' && !Array.isArray(location)
	);
	const text = (value: unknown) => (typeof value === 'string' ? value : '');
	const untyped = (type: unknown) => type === undefined || type === null || type === '';
	// As SQLite's length(): characters, not UTF-16 units.
	const short = (value: string) => value.length <= 256 || [...value].length <= 256;
	const addressed = objects.filter(
		(l) => l.$type === ADDRESS_TYPE || (untyped(l.$type) && text(l.locality) !== '')
	);
	const points = objects.filter((l) => POINT_TYPES.includes(l.$type as string));
	// A point stands for the event's city only when the event has one address and one point.
	const point =
		addressed.length === 1 && points.length === 1
			? {
					type: points[0].$type,
					latitude: points[0].latitude,
					longitude: points[0].longitude,
					value: points[0].value
				}
			: null;
	const addresses = objects
		.filter((l) => l.$type === ADDRESS_TYPE || untyped(l.$type))
		.map((l) => ({ city: text(l.locality), country: text(l.country), region: text(l.region) }))
		.filter((a) => a.city !== '' && short(a.city) && short(a.country) && short(a.region));
	return { addresses, point };
}

/**
 * Every upcoming, listed, physical event's locations, grouped by city as written. The only
 * events-wide city read; cron runs it once per global refresh interval.
 *
 * Read a page of events at a time, in start order from the index, and grouped here rather than
 * in SQL. As one statement (`json_each` over every event's locations, grouped, with a subquery
 * per event for its point) this read 810,000 rows and took five to six seconds in D1 at 47,000
 * upcoming events, during which D1 served nothing else and after which it refused queries for
 * some seconds ("D1 DB is overloaded"), the one publishing the snapshot among them.
 */
async function rawCities(
	db: Database,
	asOf: string,
	pageSize: number,
	reads: SnapshotReads
): Promise<RawCity[]> {
	await ensureEventDedupSchema(db);
	const cities = new Map<string, RawCity>();
	// `startsAt` may carry an offset, so UPCOMING compares instants, which no index answers.
	// An instant from now on is written as a local time less than a day earlier at any offset,
	// so this bound on the text leaves the index a superset to walk: two days back, for margin.
	let after = new Date(Date.parse(asOf) - 2 * 86_400_000).toISOString().slice(0, 10);
	let afterUri = '';
	for (;;) {
		const page = await reads.read(() =>
			db
				.prepare(
					`SELECT r.uri, json_extract(r.record, '$.startsAt') AS startsAt,
					json_extract(r.record, '$.locations') AS locations
				FROM records_event r
				WHERE json_extract(r.record, '$.startsAt') >= ?
					AND (json_extract(r.record, '$.startsAt') > ? OR r.uri > ?)
					AND json_type(r.record, '$.locations') = 'array'
					AND ${discoverableSql('r.record')} AND ${visibleRecordSql('r')} AND ${PHYSICAL}
					AND ${ACTIVE} AND ${UPCOMING} AND ${notDuplicateSql('r')}
				ORDER BY json_extract(r.record, '$.startsAt'), r.uri LIMIT ?`
				)
				.bind(after, after, afterUri, asOf, pageSize)
				.all<{ uri: string; startsAt: string; locations: string }>()
		);
		for (const { uri, startsAt, locations } of page.results) {
			const { addresses, point } = eventAddresses(JSON.parse(locations));
			for (const address of addresses) {
				const key = scopeKey(address);
				let city = cities.get(key);
				if (!city) cities.set(key, (city = { ...address, events: new Map(), points: [] }));
				city.events.set(uri, startsAt);
				if (point) city.points.push(point);
			}
		}
		const last = page.results.at(-1);
		if (!last || page.results.length < pageSize) break;
		after = last.startsAt;
		afterUri = last.uri;
	}
	const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
	return [...cities.values()].sort(
		(a, b) => order(a.city, b.city) || order(a.country, b.country) || order(a.region, b.region)
	);
}

export async function buildCatalog(
	db: Database,
	asOf: string,
	pageSize = CATALOG_PAGE,
	reads = new SnapshotReads()
): Promise<BuiltCity[]> {
	const rows = (await rawCities(db, asOf, pageSize, reads)).flatMap((raw) => {
		const normalized = normalizeCityAddress(raw);
		return normalized ? [{ raw, ...normalized }] : [];
	});

	// Missing regions join only an unambiguous supplied city/country/region.
	const knownRegions = new Map<string, Map<string, string>>();
	for (const { scope, label } of rows) {
		if (!scope.country || !scope.region) continue;
		const key = JSON.stringify([scope.city, scope.country]);
		const regions = knownRegions.get(key) ?? new Map<string, string>();
		regions.set(scope.region, label.region);
		knownRegions.set(key, regions);
	}
	const groups = new Map<
		string,
		{ entry: CatalogCity; events: Map<string, string>; pointConflict: boolean }
	>();
	for (const { raw, scope, label } of rows) {
		const regions = knownRegions.get(JSON.stringify([scope.city, scope.country]));
		if (!scope.region && regions?.size === 1) {
			const [region, name] = [...regions][0];
			scope.region = region;
			label.region = name;
		}
		const key = scopeKey(scope);
		let group = groups.get(key);
		if (!group) {
			group = {
				entry: { ...label, count: 0, scope, variants: [] },
				events: new Map(),
				pointConflict: false
			};
			groups.set(key, group);
		}
		const readable = (name: string) => name !== name.toUpperCase() && name !== name.toLowerCase();
		if (!readable(group.entry.city) && readable(label.city)) group.entry.city = label.city;
		group.entry.variants.push([raw.city, raw.country, raw.region]);
		for (const value of raw.points) {
			if (group.pointConflict) break;
			try {
				const point = eventPoint(value);
				if (!point) continue;
				if (group.entry.point && distanceKm(group.entry.point, point) > MAX_CITY_POINT_SPREAD_KM) {
					delete group.entry.point;
					group.pointConflict = true;
				} else {
					group.entry.point ??= point;
				}
			} catch {
				// Ignore malformed publisher-supplied coordinates.
			}
		}
		for (const [uri, startsAt] of raw.events) {
			// ATProto datetimes may carry an offset. Only this derived index is
			// normalized; the author's record is never modified.
			const instant = Date.parse(startsAt);
			if (Number.isFinite(instant)) group.events.set(uri, new Date(instant).toISOString());
		}
	}
	return [...groups.values()]
		.map(({ entry, events }) => ({
			...entry,
			count: events.size,
			events: [...events].sort(([a, at], [b, bt]) =>
				at < bt ? -1 : at > bt ? 1 : a < b ? -1 : a > b ? 1 : 0
			)
		}))
		.filter((city) => city.count > 0)
		.sort((a, b) => b.count - a.count || scopeKey(a.scope).localeCompare(scopeKey(b.scope), 'en'));
}

/** Only cron (and explicit local-dev bootstrapping) creates or refreshes snapshots.
 * A persisted lease prevents duplicate builders across workers/locations. Data
 * is immutable and written in bounded batches; publishing the head is atomic.
 * A failed/interrupted build never replaces the last successfully published one. */
export async function refreshCitySnapshot(db: D1Database, now = Date.now()): Promise<void> {
	await db.batch([
		db.prepare(`CREATE TABLE IF NOT EXISTS city_snapshot_state (
			id INTEGER PRIMARY KEY CHECK (id = 1), version TEXT, updated_at INTEGER,
			definition TEXT, lease_token TEXT, lease_until INTEGER NOT NULL DEFAULT 0
		)`),
		db.prepare(`CREATE TABLE IF NOT EXISTS city_snapshot_data (
			version TEXT NOT NULL, city_key TEXT NOT NULL, part INTEGER NOT NULL,
			created_at INTEGER NOT NULL, data TEXT NOT NULL,
			PRIMARY KEY (version, city_key, part)
		)`),
		db.prepare('INSERT OR IGNORE INTO city_snapshot_state (id) VALUES (1)')
	]);
	// Catching up rebuilds at once; falling behind does not: a snapshot that already leaves
	// copies out stays right, so a lagging copy filter waits for the ordinary interval.
	const caughtUp = await eventDuplicatesCaughtUp(db, now);
	const definition = caughtUp ? DEFINITION_COLLAPSED : DEFINITION;
	const version = crypto.randomUUID();
	const claim = await db
		.prepare(
			`UPDATE city_snapshot_state SET lease_token = ?, lease_until = ?
		WHERE id = 1 AND lease_until <= ?
		AND (updated_at IS NULL OR updated_at <= ? OR definition IS NULL OR definition NOT IN (?, ?))`
		)
		.bind(
			version,
			now + LEASE_MS,
			now,
			now - CITY_SNAPSHOT_INTERVAL_MS,
			definition,
			DEFINITION_COLLAPSED
		)
		.run();
	if (!(claim.meta.changes > 0)) return;
	const reads = new SnapshotReads();
	try {
		const cities = await buildCatalog(db, new Date(now).toISOString(), CATALOG_PAGE, reads);
		const catalog = cities.map(({ city, country, region, count, scope, variants, point }) => ({
			city,
			country,
			region,
			count,
			scope,
			variants,
			point
		}));
		const statements: D1PreparedStatement[] = [];
		const append = (key: string, value: unknown) => {
			const json = JSON.stringify(value);
			let part = 0;
			for (let offset = 0; offset < json.length;) {
				let end = Math.min(offset + CHUNK_CHARACTERS, json.length);
				// Do not split a UTF-16 surrogate pair across stored text chunks.
				const last = json.charCodeAt(end - 1);
				if (last >= 0xd800 && last <= 0xdbff) end--;
				statements.push(
					db
						.prepare(
							'INSERT INTO city_snapshot_data (version, city_key, part, created_at, data) VALUES (?, ?, ?, ?, ?)'
						)
						.bind(version, key, part++, now, json.slice(offset, end))
				);
				offset = end;
			}
		};
		append('', catalog);
		for (const city of cities) append(scopeKey(city.scope), city.events);
		for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
		const publication = await db
			.prepare(
				`UPDATE city_snapshot_state
			SET version = ?, updated_at = ?, definition = ?, lease_token = NULL, lease_until = 0
			WHERE id = 1 AND lease_token = ?`
			)
			.bind(version, now, definition, version)
			.run();
		reads.published(publication.meta.changes);
		await db
			.prepare('DELETE FROM city_snapshot_data WHERE created_at < ?')
			.bind(now - CITY_SNAPSHOT_RETENTION_MS)
			.run();
	} finally {
		reads.report('cities');
		await db
			.prepare(
				'UPDATE city_snapshot_state SET lease_token = NULL, lease_until = 0 WHERE id = 1 AND lease_token = ?'
			)
			.bind(version)
			.run();
	}
}

async function currentVersion(db: Database): Promise<string | null> {
	const head = await cachedRead('cities:head:v4', 60, async () => {
		try {
			return await db
				.prepare(
					'SELECT version, updated_at FROM city_snapshot_state WHERE id = 1 AND definition IN (?, ?)'
				)
				.bind(DEFINITION, DEFINITION_COLLAPSED)
				.first<Head>();
		} catch (error) {
			// First deployment before cron bootstraps storage: never scan events.
			if (String(error).includes('no such table')) return null;
			throw error;
		}
	});
	return head?.version ?? null;
}

async function readParts<T>(db: Database, version: string, key: string): Promise<T[] | null> {
	if (!VERSION.test(version)) return null;
	return cachedRead(`cities:data:v4/${version}/${encodeURIComponent(key)}`, 86400, async () => {
		const result = await db
			.prepare(
				'SELECT data FROM city_snapshot_data WHERE version = ? AND city_key = ? ORDER BY part'
			)
			.bind(version, key)
			.all<{ data: string }>();
		return result.results.length
			? (JSON.parse(result.results.map(({ data }) => data).join('')) as T[])
			: null;
	});
}

/** The published global catalog, or null before the first cron rebuild. */
export async function readCityCatalog(
	db: Database,
	version?: string
): Promise<CatalogCity[] | null> {
	const id = version ?? (await currentVersion(db));
	return id ? readParts<CatalogCity>(db, id, '') : null;
}

function resolveCity(cities: CatalogCity[], input: CityScope): CatalogCity | null {
	const normalized = normalizeCityAddress(input);
	if (!normalized) return null;
	let matches = cities.filter((city) => scopeKey(city.scope) === scopeKey(normalized.scope));
	if (!matches.length)
		matches = cities.filter((city) =>
			city.variants.some(([name, country, region]) => {
				const address = normalizeCityAddress({ city: name, country, region });
				return address && scopeKey(address.scope) === scopeKey(normalized.scope);
			})
		);
	return matches.length === 1 ? matches[0] : null;
}

export async function readCitySnapshot(
	db: Database,
	input: CityScope,
	version?: string
): Promise<{
	version: string;
	events: CityMember[];
} | null> {
	const id = version ?? (await currentVersion(db));
	if (!id) return null;
	const cities = await readCityCatalog(db, id);
	const city = cities && resolveCity(cities, input);
	if (!city) return null;
	const events = await readParts<CityMember>(db, id, scopeKey(city.scope));
	return events ? { version: id, events } : null;
}

/** Live location/visibility check over ONLY the page's primary-key-selected
 * records. Also retained for compatibility with the original public pipeline. */
export async function cityConditions(
	db: Database,
	input: CityScope,
	version?: string
): Promise<{ conditions: string[]; params: string[] }> {
	const empty = { conditions: ['0 = 1'], params: [] };
	if (!normalizeCityAddress(input)) return empty;
	const cities = await readCityCatalog(db, version);
	const city = cities && resolveCity(cities, input);
	if (!city) return empty;
	return {
		conditions: [
			discoverableSql('r.record'),
			PHYSICAL,
			ACTIVE,
			UPCOMING,
			`EXISTS (SELECT 1 FROM ${LOCATIONS}, json_each(?) v
				WHERE ${ADDRESS_CONDITION}
				AND ${text('locality')} = json_extract(v.value, '$[0]')
				AND ${text('country')} = json_extract(v.value, '$[1]')
				AND ${text('region')} = json_extract(v.value, '$[2]'))`
		],
		params: [new Date().toISOString(), JSON.stringify(city.variants)]
	};
}

export type NearbyCity = { city: City; distanceKm: number };

/** Resolve a location conservatively; return a bounded list for live fallback
 * checks. No external geocoder or request-time scan of event records. */
export async function readNearbyPage(
	db: Database,
	location?: {
		city?: unknown;
		country?: unknown;
		region?: unknown;
		regionCode?: unknown;
		latitude?: unknown;
		longitude?: unknown;
	},
	search = '',
	options: { explicit?: boolean } = {}
): Promise<{
	detected: CityScope | null;
	matched: City | null;
	nearby: NearbyCity[];
	cities: CityScope[];
}> {
	const entries = await readCityCatalog(db);
	if (!entries) throw new Error('City snapshot is not available yet');
	const { cityPoint, searchCityGazetteer } = await import('./city-gazetteer');
	const display = ({ city, country, region, count }: CatalogCity): City => ({
		city,
		country,
		region,
		count
	});
	const query = normalizeCityField(search.slice(0, 256));
	const eventCities = entries
		.filter(
			(entry) =>
				!query || citySearchNames(entry.city, entry.country).some((name) => name.includes(query))
		)
		.sort(
			(a, b) =>
				Number(b.scope.city === cityNameKey(query, b.country)) -
				Number(a.scope.city === cityNameKey(query, a.country))
		)
		.slice(0, 30)
		.map(display);
	const cities: CityScope[] = [];
	const seen = new Set<string>();
	for (const city of [...eventCities, ...(query ? searchCityGazetteer(query) : [])]) {
		const normalized = normalizeCityAddress(city);
		if (!normalized) continue;
		const id = scopeKey(normalized.scope);
		if (seen.has(id)) continue;
		seen.add(id);
		cities.push(city);
		if (cities.length === 30) break;
	}
	const detected = normalizeCityAddress({
		city: typeof location?.city === 'string' ? location.city : '',
		country: typeof location?.country === 'string' ? location.country : '',
		region:
			typeof location?.region === 'string' && location.region.trim()
				? location.region
				: typeof location?.regionCode === 'string'
					? location.regionCode
					: ''
	});
	if (
		!detected ||
		(!countryCode(detected.label.country) &&
			!(options.explicit && resolveCity(entries, detected.label)))
	)
		return { detected: null, matched: null, nearby: [], cities };
	const candidates = entries.filter(
		(entry) =>
			entry.scope.city === detected.scope.city && entry.scope.country === detected.scope.country
	);
	const exact = candidates.filter((entry) => entry.scope.region === detected.scope.region);
	// A regionless Springfield is not an identified place just because it is
	// the only Springfield with events. Explicit catalog selections may still
	// browse its published address, but do not manufacture coordinates for it.
	const unambiguous = cityPoint({ ...detected.label, region: '' });
	let matched: CatalogCity | null =
		exact.length === 1 && (options.explicit || detected.scope.region || unambiguous)
			? exact[0]
			: null;
	if (!matched && candidates.length === 1) {
		const candidate = candidates[0];
		if (
			(!candidate.scope.region || !detected.scope.region) &&
			unambiguous &&
			cityPoint(candidate) &&
			cityPoint(detected.label)
		)
			matched = candidate;
	}
	const visitor = validPoint(location) ?? cityPoint(detected.label);
	const nearby: NearbyCity[] = [];
	if (visitor) {
		for (const entry of entries) {
			if (entry === matched) continue;
			// Prefer a resolved city's center over untrusted publisher coordinates.
			const point = cityPoint(entry) ?? entry.point;
			if (!point) continue;
			const km = distanceKm(visitor, point);
			if (km <= NEARBY_RADIUS_KM) nearby.push({ city: display(entry), distanceKm: km });
		}
	}
	nearby.sort(
		(a, b) => a.distanceKm - b.distanceKm || scopeKey(a.city).localeCompare(scopeKey(b.city), 'en')
	);
	return {
		detected: detected.label,
		matched: matched ? display(matched) : null,
		nearby: nearby.slice(0, NEARBY_CANDIDATE_LIMIT),
		cities
	};
}
