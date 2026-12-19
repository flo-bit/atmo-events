// One event is often published by several accounts: mirrors of the same source, a venue and a
// listings site, federated calendars bridged one by one. Discovery lists show one copy of each.
//
// The index keeps every record; event pages and profile pages show them all. This module only
// decides which copies the shared lists leave out, in a table of its own (`event_dedup`) that the
// list queries join. It is filled from contrail's `record_versions`, a few rows a cron tick, so a
// copy is collapsed within a minute or two of being indexed.
//
// Two records are the same event when they have the same name and the same start instant (so
// differing time offsets don't matter) AND share a link, a venue or a spot on the map. A name and
// a time alone are never enough: "Open Mic" starts at 19:00 in many places.

import { visibleRecordSql, type Database } from '@atmo-dev/contrail';
import { discoverableSql } from '#lib/contrail/discoverability.js';

const EVENT = 'community.lexicon.calendar.event';
const RSVP = 'community.lexicon.calendar.rsvp';

/** Two points this close are the same venue. Geocoders disagree by tens of metres. */
const SAME_PLACE_METERS = 250;
/** Rows are kept this long after an event ended; nothing lists it after that. */
const KEEP_ENDED_MS = 24 * 60 * 60 * 1000;
/** A row commits up to about a minute after its `indexed_at` was stamped (a drain stamps records
 * as they arrive and commits them at its end), so the feed is always re-read from this far back.
 * Re-read rows that changed nothing cost two point reads and no write. */
const OVERLAP_US = 90 * 1_000_000;
/** More copies than this under one name and instant is not something to collapse automatically. */
const MAX_BUCKET = 200;
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const LEASE_MS = 2 * 60 * 1000;

// ---------------------------------------------------------------------------------------------
// Matching: pure, and tested on its own.
// ---------------------------------------------------------------------------------------------

/** What is compared between two records with the same name and start. Short keys: one of these
 * is stored for every listed event. */
export type Features = {
	/** Links: the event's own URIs and where it was imported from. */
	u: string[];
	/** Points, as [latitude, longitude]. */
	g: [number, number][];
	/** Venue names, each with its locality. */
	v: string[];
	/** Street addresses, each with its locality. */
	s: string[];
	/** Localities. */
	l: string[];
	/** Has an end. */
	e: 0 | 1;
	/** How complete the record is. */
	c: number;
	/** Start written in UTC. The lists compare start times as text, so a time written with
	 * another offset is sorted and cut off by its local clock, hours from where it belongs. */
	z: 0 | 1;
};

/** The fields of a record that matching reads, as SQL hands them over. */
export type EventFields = {
	name: unknown;
	startsAt: unknown;
	endsAt: unknown;
	status: unknown;
	showInDiscovery: unknown;
	isChild: unknown;
	/** JSON text of `locations`. */
	locations: unknown;
	/** JSON text of `uris`. */
	uris: unknown;
	sourceUrls: unknown[];
	descriptionLength: unknown;
	mediaCount: unknown;
};

export type DedupEntry = { bucket: string; ends: number; features: Features };

/** Letters and digits only, lower case, accents folded: "Café  — Müller!" is "cafe muller". */
export function textKey(value: unknown): string {
	if (typeof value !== 'string') return '';
	return value
		.normalize('NFKD')
		.replace(/\p{M}+/gu, '')
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, ' ')
		.trim()
		.slice(0, 200);
}

/** A link as a comparable string: no scheme, `www.`, fragment, tracking parameters or trailing
 * slash. Only web links to a page of their own: an `at://` URI names one account's own record,
 * and a site's front page or a picture is shared by many events. */
export function linkKey(value: unknown): string {
	if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return '';
	try {
		const url = new URL(value);
		for (const name of [...url.searchParams.keys()]) {
			if (/^(utm_|fbclid$|gclid$|mc_|ref$)/i.test(name)) url.searchParams.delete(name);
		}
		const query = url.searchParams.toString();
		const path = url.pathname.replace(/\/+$/, '');
		if (!path && !query) return '';
		if (/\.(?:avif|gif|jpe?g|png|svg|webp|mp4|pdf)$/i.test(path)) return '';
		return `${url.hostname.toLowerCase().replace(/^www\./, '')}${path}${query ? `?${query}` : ''}`;
	} catch {
		return '';
	}
}

function parseArray(value: unknown): unknown[] {
	if (Array.isArray(value)) return value;
	if (typeof value !== 'string' || !value) return [];
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

function coordinate(value: unknown): number {
	return typeof value === 'number' || (typeof value === 'string' && value.trim())
		? Number(value)
		: NaN;
}

const unique = <T>(values: T[]) => [...new Set(values)];

/**
 * The row to keep for an event, or null when it takes no part: unnamed, undated, a talk of a
 * conference, unlisted by its author, long over, or with nothing to recognise a copy by.
 */
export function dedupEntry(fields: EventFields, now: number): DedupEntry | null {
	const name = textKey(fields.name);
	const start = typeof fields.startsAt === 'string' ? Date.parse(fields.startsAt) : NaN;
	if (!name || !Number.isFinite(start)) return null;
	if (fields.isChild) return null;
	if (fields.showInDiscovery === 0 || fields.showInDiscovery === false) return null;
	const end = typeof fields.endsAt === 'string' ? Date.parse(fields.endsAt) : NaN;
	const ends = Number.isFinite(end) && end > start ? end : start;
	if (ends < now - KEEP_ENDED_MS) return null;

	const g: [number, number][] = [];
	const v: string[] = [];
	const s: string[] = [];
	const l: string[] = [];
	let hasAddress = false;
	for (const raw of parseArray(fields.locations)) {
		if (!raw || typeof raw !== 'object') continue;
		const location = raw as Record<string, unknown>;
		const lat = coordinate(location.latitude);
		const lon = coordinate(location.longitude);
		if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180)
			g.push([Math.round(lat * 1e5) / 1e5, Math.round(lon * 1e5) / 1e5]);
		const locality = textKey(location.locality);
		if (locality) {
			l.push(locality);
			hasAddress = true;
		}
		// A venue or a street names a place only together with its town: every town has a
		// "Public Library" and a "Main Street 1".
		const venue = textKey(location.name);
		if (venue && locality && venue !== locality) v.push(`${venue}|${locality}`);
		const street = textKey(location.street);
		if (street && locality) s.push(`${street}|${locality}`);
	}
	const links = [
		...parseArray(fields.uris).map((entry) =>
			entry && typeof entry === 'object' ? (entry as Record<string, unknown>).uri : undefined
		),
		...fields.sourceUrls
	];
	const u = unique(links.map(linkKey).filter(Boolean)).slice(0, 12);
	if (!u.length && !g.length && !v.length && !s.length) return null;

	const description = Number(fields.descriptionLength) || 0;
	const cancelled =
		typeof fields.status === 'string' && /#?cancell?ed$/.test(fields.status) ? '|x' : '';
	return {
		// A cancelled copy and a scheduled one say different things: never collapse them.
		bucket: `${name}|${Math.round(start / 1000)}${cancelled}`,
		ends,
		features: {
			u,
			g: g.slice(0, 4),
			v: unique(v).slice(0, 4),
			s: unique(s).slice(0, 4),
			l: unique(l).slice(0, 4),
			e: ends > start ? 1 : 0,
			c:
				Math.min(20, Math.ceil(description / 100)) +
				(Number(fields.mediaCount) > 0 ? 10 : 0) +
				(hasAddress ? 5 : 0) +
				(g.length ? 5 : 0) +
				(ends > start ? 3 : 0) +
				Math.min(3, u.length),
			z: /(?:z|[+-]00:?00)$/i.test(fields.startsAt as string) ? 1 : 0
		}
	};
}

function metersApart(a: [number, number], b: [number, number]): number {
	const rad = Math.PI / 180;
	const dLat = (b[0] - a[0]) * rad;
	const dLon = (b[1] - a[1]) * rad;
	const h =
		Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLon / 2) ** 2;
	return 12_742_000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

const shares = (a: string[], b: string[]) => a.some((value) => b.includes(value));

/** Points farther apart than this are different places, whatever else two records share. */
const OTHER_PLACE_METERS = 2000;

/**
 * Whether two records of one bucket (same name, same start) are the same event: they share a
 * spot on the map, a venue, a street address or a link. Two records that place themselves in
 * different towns, or kilometres apart, are never the same, even with a link in common: a tour
 * page and a chain's ticket page are shared by every stop.
 */
export function sameEvent(a: Features, b: Features): boolean {
	if (a.g.length && b.g.length) {
		const nearest = Math.min(...a.g.flatMap((p) => b.g.map((q) => metersApart(p, q))));
		if (nearest <= SAME_PLACE_METERS) return true;
		if (nearest > OTHER_PLACE_METERS) return false;
	}
	if (a.l.length && b.l.length && !shares(a.l, b.l)) return false;
	return shares(a.v, b.v) || shares(a.s, b.s) || shares(a.u, b.u);
}

export type Member = {
	uri: string;
	features: Features;
	/** When it ends, or starts if it has no end: epoch milliseconds. */
	ends: number;
	rsvps: number;
	timeUs: number;
};

/** A copy may end this much later than the one listed for it and still count as covered. */
const END_SLACK_MS = 6 * 60 * 60 * 1000;

/**
 * Whether listing `kept` alone keeps the event where `other` would have put it: on its city's
 * list (which needs the locality) and under "Happening now" (which needs an end, and one as
 * late). A copy that is not covered stays listed next to the kept one: two cards are better than
 * an event missing from its city.
 */
export function covers(kept: Member, other: Member): boolean {
	const a = kept.features;
	const b = other.features;
	return (
		(!b.l.length || shares(a.l, b.l)) &&
		(!b.g.length || a.g.length > 0 || a.l.length > 0) &&
		(!b.e || !!a.e) &&
		other.ends <= kept.ends + END_SLACK_MS
	);
}

/** Most RSVPs first, then the most complete record, then one written in UTC, then the oldest;
 * the URI settles the rest, so the same members always give the same answer. */
function byPreference(a: Member, b: Member): number {
	return (
		b.rsvps - a.rsvps ||
		b.features.c - a.features.c ||
		b.features.z - a.features.z ||
		a.timeUs - b.timeUs ||
		(a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0)
	);
}

/**
 * For the members of one bucket: which copy each is listed as. Null means it is listed itself.
 * Members are grouped into events (being the same event carries over: A like B and B like C make
 * one event), and each event keeps its preferred copy plus any copy that one does not cover.
 */
export function assignCanonical(members: Member[]): Map<string, string | null> {
	const result = new Map<string, string | null>(members.map(({ uri }) => [uri, null]));
	if (members.length < 2 || members.length > MAX_BUCKET) return result;
	const group = members.map((_, index) => index);
	const find = (index: number): number => {
		while (group[index] !== index) index = group[index] = group[group[index]];
		return index;
	};
	for (let i = 0; i < members.length; i++)
		for (let j = i + 1; j < members.length; j++)
			if (find(i) !== find(j) && sameEvent(members[i].features, members[j].features))
				group[find(j)] = find(i);
	const events = new Map<number, Member[]>();
	members.forEach((member, index) => {
		const root = find(index);
		events.set(root, [...(events.get(root) ?? []), member]);
	});
	for (const copies of events.values()) {
		const ordered = copies.sort(byPreference);
		// Lists compare start times as text, so a copy with an offset is sorted by its local
		// clock. A copy in UTC with as many RSVPs goes first when it can stand in for the most
		// complete one; one that cannot (no place, no end) would only add a second card.
		const [first] = ordered;
		if (!first.features.z) {
			const utc = ordered.find(
				(other) => other.features.z && other.rsvps === first.rsvps && covers(other, first)
			);
			if (utc) {
				ordered.splice(ordered.indexOf(utc), 1);
				ordered.unshift(utc);
			}
		}
		const kept: Member[] = [];
		for (const member of ordered) {
			const cover = kept.find((other) => covers(other, member));
			if (cover) result.set(member.uri, cover.uri);
			else kept.push(member);
		}
	}
	return result;
}

// ---------------------------------------------------------------------------------------------
// Storage.
// ---------------------------------------------------------------------------------------------

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS event_dedup (
		uri TEXT PRIMARY KEY,
		bucket TEXT NOT NULL,
		ends INTEGER NOT NULL,
		features TEXT NOT NULL,
		canonical TEXT
	)`,
	'CREATE INDEX IF NOT EXISTS idx_event_dedup_bucket ON event_dedup(bucket)',
	`CREATE TABLE IF NOT EXISTS event_dedup_state (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		changes_at INTEGER NOT NULL DEFAULT 0,
		changes_uri TEXT NOT NULL DEFAULT '',
		pruned_at INTEGER NOT NULL DEFAULT 0,
		lease_token TEXT,
		lease_until INTEGER NOT NULL DEFAULT 0
	)`,
	'INSERT OR IGNORE INTO event_dedup_state (id) VALUES (1)'
];
const ready = new WeakMap<object, Promise<void>>();

/** The list queries name `event_dedup`, so it has to exist wherever they run: a fresh local
 * database, a new production generation before its first cron tick, a test. Once per database
 * object, so a warm Worker pays nothing. */
export function ensureEventDedupSchema(db: Database): Promise<void> {
	let done = ready.get(db);
	if (!done) {
		done = db
			.batch(SCHEMA.map((sql) => db.prepare(sql)))
			.then(() => {})
			.catch((error) => {
				ready.delete(db);
				throw error;
			});
		ready.set(db, done);
	}
	return done;
}

/**
 * SQL: the record under `alias` is not listed as another copy. Checked against the kept copy as
 * it is NOW: once that one is deleted, unlisted or hidden by a moderator, its copies are listed
 * again at once, without waiting for the next tick. Build per request: the visibility predicate
 * carries the current time.
 */
export function notDuplicateSql(alias = 'r'): string {
	return `NOT EXISTS (SELECT 1 FROM event_dedup dd
		JOIN records_event dc ON dc.uri = dd.canonical
		WHERE dd.uri = ${alias}.uri
		AND ${discoverableSql('dc.record')} AND ${visibleRecordSql('dc')})`;
}

type FieldRow = {
	uri: string;
	rsvps: number;
	timeUs: number;
	name: unknown;
	startsAt: unknown;
	endsAt: unknown;
	status: unknown;
	showInDiscovery: unknown;
	parent: unknown;
	legacyTalk: unknown;
	locations: unknown;
	uris: unknown;
	externalSource: unknown;
	sourceUrl: unknown;
	ticketUrl: unknown;
	descriptionLength: unknown;
	mediaCount: unknown;
};
type StoredRow = { uri: string; bucket: string; ends: number; features: string };
type VersionRow = { uri: string; collection: string; indexed_at: number };

const FIELDS = `SELECT r.uri, r.count_rsvp AS rsvps, r.time_us AS timeUs,
	json_extract(r.record, '$.name') AS name,
	json_extract(r.record, '$.startsAt') AS startsAt,
	json_extract(r.record, '$.endsAt') AS endsAt,
	json_extract(r.record, '$.status') AS status,
	json_extract(r.record, '$.preferences.showInDiscovery') AS showInDiscovery,
	json_extract(r.record, '$.additionalData.parentEvent.uri') AS parent,
	json_extract(r.record, '$.additionalData.isAtmosphereconf') AS legacyTalk,
	CASE WHEN json_type(r.record, '$.locations') = 'array'
		THEN json_extract(r.record, '$.locations') END AS locations,
	CASE WHEN json_type(r.record, '$.uris') = 'array'
		THEN json_extract(r.record, '$.uris') END AS uris,
	json_extract(r.record, '$.additionalData.externalSource.url') AS externalSource,
	json_extract(r.record, '$.sourceUrl') AS sourceUrl,
	json_extract(r.record, '$.ticketUrl') AS ticketUrl,
	length(json_extract(r.record, '$.description')) AS descriptionLength,
	CASE WHEN json_type(r.record, '$.media') = 'array'
		THEN json_array_length(r.record, '$.media') ELSE 0 END AS mediaCount
	FROM records_event r WHERE r.uri IN (SELECT value FROM json_each(?))`;

function entryOf(row: FieldRow, now: number): DedupEntry | null {
	return dedupEntry(
		{
			name: row.name,
			startsAt: row.startsAt,
			endsAt: row.endsAt,
			status: row.status,
			showInDiscovery: row.showInDiscovery,
			isChild: row.parent != null || row.legacyTalk === 1 || row.legacyTalk === true,
			locations: row.locations,
			uris: row.uris,
			sourceUrls: [row.externalSource, row.sourceUrl, row.ticketUrl],
			descriptionLength: row.descriptionLength,
			mediaCount: row.mediaCount
		},
		now
	);
}

function chunks<T>(values: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size));
	return out;
}

type Change = { uri: string; previous?: string; next: (Member & { bucket: string }) | null };
const WRITE_GROUP = 100;

function touchedBuckets(changes: Change[]) {
	const buckets = new Set<string>();
	for (const { previous, next } of changes) {
		if (previous) buckets.add(previous);
		if (next) buckets.add(next.bucket);
	}
	return [...buckets];
}

// Check inside the same transaction, not in a separate read before it. A builder may resume
// after a successor has already claimed and released the lease.
const HOLDS_LEASE = 'EXISTS (SELECT 1 FROM event_dedup_state WHERE id = 1 AND lease_token IS ?)';

/** Decide against the proposed membership before writing anything. A move, its old bucket's
 * replacement and its new bucket's winner must commit together: after a crash the change feed
 * can replay the URI, but cannot tell us which bucket it used to belong to. */
async function publishBuckets(
	db: Database,
	buckets: string[],
	changes: Change[],
	token: string | null,
	oversized: ReadonlySet<string>
): Promise<number> {
	const rows = await db
		.prepare(
			`SELECT d.uri, d.bucket, d.ends, d.features, d.canonical, r.count_rsvp AS rsvps,
				r.time_us AS timeUs, r.uri IS NULL AS gone
			FROM event_dedup d LEFT JOIN records_event r ON r.uri = d.uri
			WHERE d.bucket IN (SELECT value FROM json_each(?))`
		)
		.bind(JSON.stringify(buckets))
		.all<StoredRow & { canonical: string | null; rsvps: number; timeUs: number; gone: number }>();
	const replacing = new Set(changes.map(({ uri }) => uri));
	const listed = new Map<string, string | null>();
	const byBucket = new Map<string, Member[]>();
	function add(bucket: string, member: Member) {
		let members = byBucket.get(bucket);
		if (!members) byBucket.set(bucket, (members = []));
		members.push(member);
	}
	const writes: ReturnType<Database['prepare']>[] = [];
	const removed: string[] = [];
	for (const row of rows.results) {
		listed.set(row.uri, row.canonical);
		if (replacing.has(row.uri)) continue;
		if (row.gone) {
			// A recreation can supersede this delete. A departing member may have been the
			// only bridge to the winner, so invalidate absent losers throughout the changed
			// bucket, not just direct dependents. Oversized buckets have no losers.
			if (changes.length && row.canonical) removed.push(row.uri);
			continue;
		}
		add(row.bucket, {
			uri: row.uri,
			features: JSON.parse(row.features) as Features,
			ends: Number(row.ends),
			rsvps: Number(row.rsvps ?? 0),
			timeUs: Number(row.timeUs ?? 0)
		});
	}
	for (const { next } of changes) if (next) add(next.bucket, next);
	const decisions = new Map<string, string | null>();
	for (const [bucket, members] of byBucket) {
		if (oversized.has(bucket)) {
			for (const member of members) decisions.set(member.uri, null);
		} else {
			for (const [uri, canonical] of assignCanonical(members)) decisions.set(uri, canonical);
		}
	}
	let relisted = 0;
	// Keep each winner swap atomic, even for recounts: a deleted RSVP can replace the
	// triggering version before a retry and leave two copies pointing at one another.
	type Update = [string, string | null];
	const groups: Update[][] = [];
	let pending: Update[] = [];
	let updateCount = 0;
	for (const members of byBucket.values()) {
		const updates: Update[] = [];
		for (const { uri } of members) {
			const canonical = decisions.get(uri) ?? null;
			if ((listed.get(uri) ?? null) === canonical) continue;
			relisted++;
			if (!replacing.has(uri)) updates.push([uri, canonical]);
		}
		if (pending.length && pending.length + updates.length > WRITE_GROUP) {
			groups.push(pending);
			pending = [];
		}
		pending.push(...updates);
		updateCount += updates.length;
	}
	if (pending.length) groups.push(pending);
	// Count rows, not statements. Split independent edits before committing, recomputing the
	// second half against the first if they share a bucket. Never tear one move in two.
	if (
		changes.length + removed.length + updateCount > WRITE_GROUP &&
		changes.length > 1 &&
		buckets.length > 1
	) {
		let total = 0;
		for (const half of chunks(changes, Math.ceil(changes.length / 2))) {
			total += await publishBuckets(db, touchedBuckets(half), half, token, oversized);
		}
		return total;
	}
	for (const { uri, next } of changes) {
		if (!next) {
			removed.push(uri);
			continue;
		}
		writes.push(
			db
				.prepare(
					`INSERT INTO event_dedup (uri, bucket, ends, features, canonical)
					SELECT ?, ?, ?, ?, ? WHERE ${HOLDS_LEASE}
					ON CONFLICT(uri) DO UPDATE SET bucket = excluded.bucket, ends = excluded.ends,
						features = excluded.features, canonical = excluded.canonical`
				)
				.bind(
					uri,
					next.bucket,
					next.ends,
					JSON.stringify(next.features),
					decisions.get(uri) ?? null,
					token
				)
		);
	}
	// One move may change many neighbours. Keep the statements small and keyed by URI.
	for (const chunk of chunks(removed, WRITE_GROUP)) {
		writes.push(
			db
				.prepare(
					`DELETE FROM event_dedup WHERE uri IN (SELECT value FROM json_each(?)) AND ${HOLDS_LEASE}`
				)
				.bind(JSON.stringify(chunk), token)
		);
	}
	for (const group of groups) {
		const statements = chunks(group, WRITE_GROUP).map((chunk) =>
			db
				.prepare(
					`UPDATE event_dedup SET canonical = json_extract(j.value, '$[1]')
				FROM json_each(?) j WHERE event_dedup.uri = json_extract(j.value, '$[0]') AND ${HOLDS_LEASE}`
				)
				.bind(JSON.stringify(chunk), token)
		);
		if (!changes.length) await db.batch(statements);
		else writes.push(...statements);
	}
	if (writes.length) await db.batch(writes);
	return relisted;
}

/**
 * Bring the table in line with the index for these events, then decide again which copy is
 * listed in every bucket that could have changed. `recount` names events whose RSVPs changed:
 * their fields are as they were, but the preferred copy may not be.
 * Safe to repeat: the same input gives the same rows.
 */
export async function reconcileEvents(
	db: Database,
	events: string[],
	recount: string[] = [],
	now = Date.now(),
	token: string | null = null
): Promise<{ changed: number; relisted: number }> {
	await ensureEventDedupSchema(db);
	if (!events.length && !recount.length) return { changed: 0, relisted: 0 };
	const changes: Change[] = [];

	for (const chunk of chunks(unique(events), 500)) {
		const list = JSON.stringify(chunk);
		const [fields, stored] = await Promise.all([
			db.prepare(FIELDS).bind(list).all<FieldRow>(),
			db
				.prepare(
					`SELECT uri, bucket, ends, features FROM event_dedup
					WHERE uri IN (SELECT value FROM json_each(?))`
				)
				.bind(list)
				.all<StoredRow>()
		]);
		const current = new Map(fields.results.map((row) => [row.uri, row]));
		const before = new Map(stored.results.map((row) => [row.uri, row]));
		for (const uri of chunk) {
			const row = current.get(uri);
			const entry = row ? entryOf(row, now) : null;
			const old = before.get(uri);
			const features = entry ? JSON.stringify(entry.features) : '';
			if (!entry && !old) continue;
			if (
				entry &&
				old &&
				old.bucket === entry.bucket &&
				old.features === features &&
				Number(old.ends) === entry.ends
			)
				continue;
			changes.push({
				uri,
				previous: old?.bucket,
				next:
					entry && row
						? { ...entry, uri, rsvps: Number(row.rsvps ?? 0), timeUs: Number(row.timeUs ?? 0) }
						: null
			});
		}
	}
	let relisted = 0;
	const refreshed = new Set<string>();
	// Keep copies together where possible, rather than writing one provisional winner per author.
	const key = (change: Change) => change.next?.bucket ?? change.previous ?? '';
	changes.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
	// A first fill can span several transactions. If the incoming members alone exceed
	// the cutoff, don't collapse the first groups just to undo it in the last one.
	const incoming = new Map<string, number>();
	const oversized = new Set<string>();
	for (const { next } of changes) {
		if (!next) continue;
		const count = (incoming.get(next.bucket) ?? 0) + 1;
		incoming.set(next.bucket, count);
		if (count > MAX_BUCKET) oversized.add(next.bucket);
	}
	for (const group of chunks(changes, WRITE_GROUP)) {
		const buckets = touchedBuckets(group);
		relisted += await publishBuckets(db, buckets, group, token, oversized);
		for (const bucket of buckets) refreshed.add(bucket);
	}
	const buckets = new Set<string>();
	for (const chunk of chunks(unique(recount), 500)) {
		const stored = await db
			.prepare(
				`SELECT DISTINCT bucket FROM event_dedup
				WHERE uri IN (SELECT value FROM json_each(?))`
			)
			.bind(JSON.stringify(chunk))
			.all<{ bucket: string }>();
		for (const { bucket } of stored.results) if (!refreshed.has(bucket)) buckets.add(bucket);
	}
	for (const chunk of chunks([...buckets], 200))
		relisted += await publishBuckets(db, chunk, [], token, oversized);
	return { changed: changes.length, relisted };
}

type Position = { at: number; uri: string };
const after = (a: Position, b: Position) => a.at > b.at || (a.at === b.at && a.uri > b.uri);

/**
 * One step along contrail's `record_versions`: the records written after `from`, from any source
 * (Jetstream, backfill, a write on this site), oldest first, `limit` at most per kind of write.
 * Returns where it stopped when more is waiting, null when it reached the end.
 */
async function step(
	db: Database,
	now: number,
	limit: number,
	from: Position,
	token: string
): Promise<Position | null> {
	// (operation, indexed_at) is the one index contrail keeps on write time, so each kind of
	// write is a range of it.
	const kinds = await Promise.all(
		(['create', 'update', 'delete'] as const).map((operation) =>
			db
				.prepare(
					`SELECT uri, collection, indexed_at FROM record_versions
					WHERE operation = ? AND indexed_at >= ? AND (indexed_at > ? OR uri > ?)
					AND collection IN (?, ?)
					ORDER BY indexed_at, uri LIMIT ?`
				)
				.bind(operation, from.at, from.at, from.uri, EVENT, RSVP, limit)
				.all<VersionRow>()
				.then(({ results }) => ({ operation, results }))
		)
	);
	// A kind cut off by the limit has more rows after its last one, so nothing later than that
	// may be taken from the other kinds either: the position is a single point in time.
	let end: Position | null = null;
	for (const { results } of kinds) {
		if (results.length < limit) continue;
		const last = results[results.length - 1];
		const position = { at: Number(last.indexed_at), uri: last.uri };
		if (!end || after(end, position)) end = position;
	}
	const events = new Set<string>();
	const rsvps: string[] = [];
	for (const { operation, results } of kinds) {
		for (const row of results) {
			if (end && after({ at: Number(row.indexed_at), uri: row.uri }, end)) break;
			if (row.collection === EVENT) events.add(row.uri);
			// A deleted RSVP no longer says which event it was for. Losing RSVPs never
			// changes which copy is listed anyway: the choice only moves towards them.
			else if (operation !== 'delete') rsvps.push(row.uri);
		}
	}
	const recount = new Set<string>();
	for (const chunk of chunks(rsvps, 500)) {
		const subjects = await db
			.prepare(
				`SELECT DISTINCT json_extract(record, '$.subject.uri') AS uri FROM records_rsvp
				WHERE uri IN (SELECT value FROM json_each(?))`
			)
			.bind(JSON.stringify(chunk))
			.all<{ uri: string | null }>();
		for (const { uri } of subjects.results) if (uri) recount.add(uri);
	}
	await reconcileEvents(db, [...events], [...recount], now, token);
	return end;
}

/**
 * Follow the index from the saved position for as long as there is a backlog and time. On a new
 * database the position is the beginning, so the first runs walk the whole index and no separate
 * first fill is needed.
 *
 * The saved position never passes `now - OVERLAP_US`: rows can still commit behind it up to
 * there, so that stretch is read again by the next run.
 */
async function follow(
	db: Database,
	now: number,
	limit: number,
	deadline: number,
	token: string
): Promise<Position | undefined> {
	const state = await db
		.prepare('SELECT changes_at, changes_uri FROM event_dedup_state WHERE id = 1')
		.first<{ changes_at: number; changes_uri: string }>();
	let saved: Position = { at: Number(state?.changes_at ?? 0), uri: state?.changes_uri ?? '' };
	const horizon: Position = { at: now * 1000 - OVERLAP_US, uri: '' };
	// Save each intermediate step, so a failure costs that step and not the run before it.
	const save = async (next: Position) => {
		if (!after(next, saved)) return;
		await db
			.prepare(
				'UPDATE event_dedup_state SET changes_at = ?, changes_uri = ? WHERE id = 1 AND lease_token = ?'
			)
			.bind(next.at, next.uri, token)
			.run();
		saved = next;
	};
	let position = saved;
	while (Date.now() < deadline) {
		const end = await step(db, now, limit, position, token);
		// On a caught-up tick, save the final position in the lease release itself.
		if (!end) return after(horizon, saved) ? horizon : undefined;
		position = end;
		await save(after(horizon, position) ? position : horizon);
	}
}

/** How far behind the index the table may be and still count as caught up. */
const CAUGHT_UP_MS = 10 * 60 * 1000;

/**
 * Whether the table reflects the index as of a few minutes ago. It does not while a new
 * database is first walked, or while the cron's part keeps failing. What is built from the
 * lists (the city snapshot) uses this to know a build from before would still hold copies.
 */
export async function eventDuplicatesCaughtUp(db: Database, now = Date.now()): Promise<boolean> {
	await ensureEventDedupSchema(db);
	const state = await db
		.prepare('SELECT changes_at FROM event_dedup_state WHERE id = 1')
		.first<{ changes_at: number }>();
	return Number(state?.changes_at ?? 0) >= (now - CAUGHT_UP_MS) * 1000;
}

/**
 * The cron's part: follow the index, and once a day drop the rows of events that are over. A lease keeps overlapping ticks from deciding one
 * bucket twice at once; a crashed run frees it by expiry.
 */
export async function refreshEventDuplicates(
	db: Database,
	options: { now?: number; limit?: number; budgetMs?: number } = {}
): Promise<void> {
	const now = options.now ?? Date.now();
	const limit = options.limit ?? 1000;
	const deadline = Date.now() + (options.budgetMs ?? 8000);
	await ensureEventDedupSchema(db);
	const token = crypto.randomUUID();
	const claim = await db
		.prepare(
			`UPDATE event_dedup_state SET lease_token = ?, lease_until = ?
			WHERE id = 1 AND lease_until <= ? RETURNING pruned_at`
		)
		.bind(token, now + LEASE_MS, now)
		.first<{ pruned_at: number }>();
	if (!claim) return;
	let final: Position | undefined;
	try {
		final = await follow(db, now, limit, deadline, token);
		if (Number(claim.pruned_at) <= now - PRUNE_INTERVAL_MS) {
			await db.batch([
				db
					.prepare(`DELETE FROM event_dedup WHERE ends < ? AND ${HOLDS_LEASE}`)
					.bind(now - KEEP_ENDED_MS, token),
				db
					.prepare('UPDATE event_dedup_state SET pruned_at = ? WHERE id = 1 AND lease_token = ?')
					.bind(now, token)
			]);
		}
	} finally {
		await db
			.prepare(
				`UPDATE event_dedup_state SET lease_token = NULL, lease_until = 0,
				changes_at = COALESCE(?, changes_at), changes_uri = COALESCE(?, changes_uri)
				WHERE id = 1 AND lease_token = ?`
			)
			.bind(final?.at ?? null, final?.uri ?? null, token)
			.run();
	}
}
