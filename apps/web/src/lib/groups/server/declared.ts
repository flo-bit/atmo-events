// What the groups list reads from the index, and the one table groups add to it. A group is listed
// when the index holds its declaration at rkey self and moderation leaves it visible. Its server is
// the PDS address in the account's DID document, as contrail resolved it when it indexed the
// account's records. A DID document can name any server, so a server's groups are the groups that
// name it.
//
// The default list is of groups with an upcoming event, soonest first. Any account can declare
// itself a group, so one server could fill that list: a page holds at most UPCOMING_PER_SERVER of
// any server's, and the rest of that server's follow on the next page, while other servers' groups
// fill the page. Every group, with an event coming or not, is on its server's own list and found by
// search.
import {
	recordsTableName,
	visibleRecordSql,
	type Database,
	type RecordSource
} from '@atmo-dev/contrail';
import { discoverableSql } from '../../contrail/discoverability';
import { hasParentEventSql } from '../../legacy-conference';

export const UPCOMING_PAGE = 30;
export const UPCOMING_PER_SERVER = 15;
/** A page of rsvp.atmo.declaration.listDeclared, as its tests ask for one; the groups page no
 *  longer reads that endpoint (groups-list.ts). */
export const DECLARED_PAGE = 50;
/** The servers the list names, those with the most groups with an event coming first. */
export const SERVERS_SHOWN = 50;
/** A search's longest term. */
export const SEARCH_MAX = 64;

const DECLARATIONS = recordsTableName('declaration');
const EVENTS = recordsTableName('event');
const PROFILES = 'group_profiles';
const NEXT_EVENTS = 'group_next_events';
/** Read and written by the declaration catch-up (declaration-catchup.ts). */
export const CATCHUP = 'group_declaration_catchup';

/** The table groups add to the database, made when a group list or page first needs it, so only
 *  while groups are on: the profiles cached for visitors. Small, and made in one quick statement,
 *  so a request may make it. */
const PROFILES_TABLE = `CREATE TABLE IF NOT EXISTS ${PROFILES} (
		did TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		description TEXT,
		handle TEXT,
		website TEXT,
		checked_at INTEGER,
		avatar_cid TEXT,
		avatar_type TEXT
	)`;

/** How long a cached profile counts as current: a group page that has no other read of the group
 *  reads it again, as anyone, once its copy is older (`checked_at`, in ms). */
export const PROFILE_FRESH_MS = 10 * 60 * 1000;

/** Each group's next event as the scheduled job last found it (storeNextEvents), so a list reads
 *  it by key instead of looking through the group's events on every view. A group with no event
 *  coming has no row. */
const NEXT_EVENTS_TABLE = `CREATE TABLE IF NOT EXISTS ${NEXT_EVENTS} (
		did TEXT PRIMARY KEY,
		uri TEXT NOT NULL
	)`;

/** Where the walk through a relay's list of declaring accounts stands (declaration-catchup.ts), per
 *  relay: the cursor its next page starts at, and when the last walk reached the end (ms). */
const CATCHUP_TABLE = `CREATE TABLE IF NOT EXISTS ${CATCHUP} (
		relay TEXT PRIMARY KEY,
		cursor TEXT,
		done_at INTEGER
	)`;

const schemaReady = new WeakMap<object, Promise<void>>();

/** Once per database, after contrail has made its tables. */
export function ensureGroupSchema(db: Database): Promise<void> {
	let ready = schemaReady.get(db);
	if (!ready) {
		ready = (async () => {
			await db.prepare(PROFILES_TABLE).run();
			await db.prepare(NEXT_EVENTS_TABLE).run();
			await db.prepare(CATCHUP_TABLE).run();
		})().catch((e) => {
			schemaReady.delete(db);
			throw e;
		});
		schemaReady.set(db, ready);
	}
	return ready;
}

/** Accounts contrail has not resolved yet count under '', so they share one server's places. */
const serverOf = (identity: string) => `COALESCE(RTRIM(LOWER(${identity}.pds), '/'), '')`;
/** A handle that failed its two-way check is no handle. */
const handleOf = (identity: string) =>
	`CASE WHEN ${identity}.handle IN ('', 'handle.invalid') THEN NULL ELSE ${identity}.handle END`;
const startsAt = (event: string) => `json_extract(${event}.record, '$.startsAt')`;

/** This site's own group host, and the accounts it says it holds. */
export interface GroupHome {
	origin: string;
	held: string[];
}

/** The visible declarations at rkey self, each with its account's identity as `i`. Built per
 *  request, since the moderation check inlines the time. With `home`, an account that names this
 *  site's group host is one only when the host holds it, which takes parameters after those of
 *  `columns`: the host's origin and the accounts it holds, as JSON in one or more parts. */
function declared(columns: string, home: GroupHome | null): string {
	const held = home ? `AND (${serverOf('i')} <> ? OR d.did IN (${heldIn(home)}))` : '';
	return `SELECT ${columns} FROM ${DECLARATIONS} d LEFT JOIN identities i ON i.did = d.did
		WHERE d.rkey = 'self' AND ${visibleRecordSql('d')} ${held}`;
}

const homeValues = (home: GroupHome | null) => (home ? [home.origin, ...heldParts(home.held)] : []);

/** Visible self declarations only, with the same preferred-host check as browse. */
export async function directoryCandidates(db: Database, home: GroupHome | null, dids?: string[]) {
	const sql = declared(`d.did, ${serverOf('i')} AS origin`, home);
	const { results } = await db
		.prepare(sql + (dids ? ' AND d.did IN (SELECT value FROM json_each(?))' : ''))
		.bind(...homeValues(home), ...(dids ? [JSON.stringify(dids)] : []))
		.all<{ did: string; origin: string }>();
	return results ?? [];
}

/** The accounts `home` holds, as a subquery that takes heldParts' values. */
const heldIn = (home: GroupHome) =>
	heldParts(home.held)
		.map(() => 'SELECT value FROM json_each(?)')
		.join(' UNION ALL ');

/** The longest a bound value is made: D1 takes at most 2 MB for one. */
const HELD_PART_CHARS = 1_000_000;

/** The held accounts as JSON arrays of at most HELD_PART_CHARS characters each, at least one. A DID
 *  is ASCII and needs no escaping, so its size in the JSON is its length and three. */
function heldParts(held: string[]): string[] {
	const parts: string[] = [];
	let part: string[] = [];
	let size = 2;
	for (const did of held) {
		if (part.length > 0 && size + did.length + 3 > HELD_PART_CHARS) {
			parts.push(JSON.stringify(part));
			part = [];
			size = 2;
		}
		part.push(did);
		size += did.length + 3;
	}
	parts.push(JSON.stringify(part));
	return parts;
}

/** How many of a group's events starting from now on the list looks through, at most, for one that
 *  counts. Those soonest to start are taken first, then checked: so a group whose next
 *  NEXT_EVENT_LOOKAHEAD events are all hidden from discovery, a conference's talks, or hidden by
 *  moderation counts as having no event coming until enough of them have started, however many
 *  more it has after. No group's future events, however many, are read past that on any view. */
export const NEXT_EVENT_LOOKAHEAD = 25;

/** The group's events that count as coming: public, starting from the bound parameter on, among the
 *  first NEXT_EVENT_LOOKAHEAD of them to start, shown in discovery, not a conference's talk, and
 *  left visible by moderation. */
function upcomingEvents(groupDid: string): string {
	return `FROM ${EVENTS} e WHERE e.uri IN (
			SELECT c.uri FROM ${EVENTS} c WHERE c.did = ${groupDid} AND ${startsAt('c')} >= ?
			ORDER BY ${startsAt('c')} LIMIT ${NEXT_EVENT_LOOKAHEAD}
		)
		AND ${discoverableSql('e.record')} AND NOT ${hasParentEventSql('e.record')}
		AND ${visibleRecordSql('e')}`;
}

/** Stores each visible declared group's next event that counts as of `now`, and forgets those of
 *  groups with none: the scheduled job's, once a tick, so the lists read each group's next event by
 *  key. A group declared, or an event made, moved or removed, since the last run is listed as the
 *  run before found it until the next run; an event that has started or been hidden since is not
 *  listed meanwhile (see upcomingGroups). A run writes only what changed: a row for a group that
 *  had none or whose next event is another, and the removal of a row whose group is no longer
 *  declared, is hidden, or has no event coming. A run that finds what the last one stored writes
 *  nothing. */
export async function storeNextEvents(db: Database, now: string): Promise<void> {
	await ensureGroupSchema(db);
	await db
		.prepare(
			`INSERT INTO ${NEXT_EVENTS} (did, uri)
			SELECT did, uri FROM (${declared(
				`d.did, (SELECT e.uri ${upcomingEvents('d.did')} ORDER BY ${startsAt('e')}, e.uri LIMIT 1) AS uri`,
				null
			)}) WHERE uri IS NOT NULL
			ON CONFLICT (did) DO UPDATE SET uri = excluded.uri
			WHERE ${NEXT_EVENTS}.uri <> excluded.uri`
		)
		.bind(now)
		.run();
	// Each stored group checked once more, by key: only rows of groups with an event coming stay.
	await db
		.prepare(
			`DELETE FROM ${NEXT_EVENTS} WHERE NOT EXISTS (
				SELECT 1 FROM ${DECLARATIONS} d
				WHERE d.did = ${NEXT_EVENTS}.did AND d.rkey = 'self' AND ${visibleRecordSql('d')}
				AND EXISTS (SELECT 1 ${upcomingEvents('d.did')})
			)`
		)
		.bind(now)
		.run();
}

/** A group's stored next event as `e`, when it is still to start as of the bound parameter and
 *  moderation still leaves it visible. */
const storedNext = (groupDid: string) =>
	`FROM ${NEXT_EVENTS} ne JOIN ${EVENTS} e ON e.uri = ne.uri
	WHERE ne.did = ${groupDid} AND ${startsAt('e')} >= ? AND ${visibleRecordSql('e')}`;

/** An http(s) origin such as `https://pds.example`, exactly as URL writes it, or null. */
export function serverOrigin(value: string | null | undefined): string | null {
	if (!value) return null;
	try {
		const url = new URL(value);
		return /^https?:$/.test(url.protocol) && url.origin === value ? value : null;
	} catch {
		return null;
	}
}

/** What a search looks for: trimmed, without a leading @, at most SEARCH_MAX characters; null for
 *  nothing to look for. */
export function searchTerm(value: string | null | undefined): string | null {
	const term = (value ?? '').trim().replace(/^@/, '').slice(0, SEARCH_MAX).trim();
	return term || null;
}

/** The term as the text it is looked for in is cased: ASCII only, as SQLite's lower() does. LIKE
 *  would take 50 bytes of pattern at most on D1, so the text is searched with instr() instead,
 *  which holds the term as it is: no wildcards, and no limit on its length. */
export const folded = (term: string) => term.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** rsvp.atmo.declaration.listDeclared. Same shape as listRecords, but only the declaration at
 *  rkey `self`, so an account is listed once however many records it writes. `server` lists that
 *  server's groups; `q` the groups whose handle, or whose name as this site cached it, holds it.
 *  `home` is given for this site's own group host's list, which holds only the accounts it holds,
 *  so each page is a full one. */
export async function declaredSource(
	db: Database,
	params: URLSearchParams,
	home: GroupHome | null = null,
	directory?: ReadonlyMap<string, { name: string }>
): Promise<RecordSource> {
	const conditions = [`r.rkey = 'self'`];
	const values: string[] = [];
	const only = serverOrigin(params.get('server'));
	if (only) {
		// One key lookup per declaration: the server is an expression no index covers.
		conditions.push(
			`EXISTS (SELECT 1 FROM identities i WHERE i.did = r.did AND ${serverOf('i')} = ?)`
		);
		values.push(only);
		if (home?.origin === only) {
			conditions.push(`r.did IN (${heldIn(home)})`);
			values.push(...heldParts(home.held));
		}
	}
	const term = searchTerm(params.get('q'));
	if (term) {
		await ensureGroupSchema(db);
		const byName = directory
			? 'r.did IN (SELECT value FROM json_each(?))'
			: `EXISTS (SELECT 1 FROM ${PROFILES} p WHERE p.did = r.did AND instr(lower(p.name), ?) > 0)`;
		conditions.push(`(EXISTS (SELECT 1 FROM identities i WHERE i.did = r.did
				AND i.handle <> 'handle.invalid' AND instr(lower(i.handle), ?) > 0)
			OR ${byName})`);
		const needle = folded(term);
		values.push(
			needle,
			directory
				? JSON.stringify(
						[...directory]
							.filter(([, profile]) => folded(profile.name).includes(needle))
							.map(([did]) => did)
					)
				: needle
		);
	}
	return { conditions, params: values };
}

export interface UpcomingGroup {
	did: string;
	/** '' for an account contrail has not resolved yet. */
	server: string;
	handle: string | null;
	/** As this site cached it; null when it has none. */
	name: string | null;
	/** Its picture's CID, as cached with its name; left out when it has none. */
	avatar?: string;
	next: { uri: string; title: string; startsAt: string };
}

export interface UpcomingPage {
	groups: UpcomingGroup[];
	/** For the next page; null on the last. */
	cursor: string | null;
}

/** Where the next page starts: the time the first page was read at, which every later page reads
 *  at too, so an event that starts in between moves nothing; the last group shown, by its next
 *  event's start and its DID; and, for each server with groups left out of a page because it held
 *  UPCOMING_PER_SERVER of them already, the last of its groups shown. Each place is a group's own
 *  next event and DID, so a group or an event added in between moves no other group: one placed
 *  after these shows once, one placed before them not at all. A group not shown yet whose own next
 *  event is moved, or added, to before them in between is missed. */
interface Place {
	at: string;
	last: [startsAt: string, did: string];
	behind: Record<string, [startsAt: string, did: string]>;
}

const isKey = (value: unknown): value is [string, string] =>
	Array.isArray(value) && value.length === 2 && value.every((part) => typeof part === 'string');

function placeCursor(place: Place): string {
	return btoa(JSON.stringify(place)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** How long after the first page the pages after it may still be read as of its time. */
const PLACE_MAX_AGE_MS = 24 * 60 * 60_000;
/** Clocks apart between one request and the next. */
const PLACE_SKEW_MS = 60_000;

/** A cursor the client sends back: one whose time is not from the day before `now` is no cursor,
 *  so none lists events as upcoming as of another time. */
function parsePlace(cursor: string | null, now: string): Place | null {
	if (!cursor || cursor.length > 4096) return null;
	try {
		const place = JSON.parse(atob(cursor.replace(/-/g, '+').replace(/_/g, '/'))) as Place;
		const age = Date.parse(now) - Date.parse(place?.at);
		if (typeof place?.at !== 'string' || !(age >= -PLACE_SKEW_MS && age <= PLACE_MAX_AGE_MS)) {
			return null;
		}
		if (!isKey(place.last) || !place.behind || typeof place.behind !== 'object') return null;
		if (!Object.values(place.behind).every(isKey)) return null;
		return { at: place.at, last: place.last, behind: place.behind };
	} catch {
		return null;
	}
}

const after = (a: [string, string], b: [string, string]) =>
	a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);

/** One page of the groups with an event coming, by the start of their next one, soonest first,
 *  as of `now` on the first page and as of the first page's time on the pages after it. A page
 *  holds at most UPCOMING_PER_SERVER of one server's groups: a server's groups past those are
 *  left for the next page, which shows them first among those after the last group shown, and
 *  other servers' groups take the rest of the page meanwhile. One query: each group's next event
 *  is the one the scheduled job stored for it, read by key. */
export async function upcomingGroups(
	db: Database,
	now: string,
	cursor: string | null = null,
	home: GroupHome | null = null
): Promise<UpcomingPage> {
	const place = parsePlace(cursor, now);
	const at = place?.at ?? now;
	const last = place?.last ?? ['', ''];
	const behind = place?.behind ?? {};
	const { results } = await db
		.prepare(
			`WITH next AS MATERIALIZED (${declared(
				`d.did, ${serverOf('i')} AS server, ${handleOf('i')} AS handle,
				(SELECT e.uri ${storedNext('d.did')}) AS uri`,
				home
			)}),
			placed AS (
				SELECT n.did, n.server, n.handle, n.uri,
					json_extract(e.record, '$.name') AS title, ${startsAt('e')} AS starts_at
				FROM next n JOIN ${EVENTS} e ON e.uri = n.uri
			),
			left_to_show AS (
				SELECT placed.*,
					ROW_NUMBER() OVER (PARTITION BY placed.server ORDER BY placed.starts_at, placed.did) AS rn
				FROM placed LEFT JOIN json_each(?) b ON b.key = placed.server
				WHERE (placed.starts_at, placed.did) > (
					COALESCE(json_extract(b.value, '$[0]'), ?), COALESCE(json_extract(b.value, '$[1]'), ?)
				)
			)
			SELECT left_to_show.*, p.name, p.avatar_cid FROM left_to_show LEFT JOIN ${PROFILES} p ON p.did = left_to_show.did
			WHERE rn <= ${UPCOMING_PER_SERVER + 1}
			ORDER BY left_to_show.starts_at, left_to_show.did
			LIMIT ${UPCOMING_PAGE + 3}`
		)
		.bind(at, ...homeValues(home), JSON.stringify(behind), last[0], last[1])
		.all<{
			did: string;
			server: string;
			handle: string | null;
			name: string | null;
			avatar_cid: string | null;
			uri: string;
			title: unknown;
			starts_at: string;
		}>();
	const rows = results ?? [];
	const page: typeof rows = [];
	const shown = new Map<string, number>();
	/** The last of each server's groups shown on this page. */
	const lastOf = new Map<string, [string, string]>();
	/** Servers with groups left for the next page: at most two, since each showed a full share. */
	const full = new Set<string>();
	let more = false;
	for (const row of rows) {
		if (page.length === UPCOMING_PAGE) {
			more = true;
			break;
		}
		const count = shown.get(row.server) ?? 0;
		if (count === UPCOMING_PER_SERVER) {
			full.add(row.server);
			continue;
		}
		shown.set(row.server, count + 1);
		lastOf.set(row.server, [row.starts_at, row.did]);
		page.push(row);
	}
	more ||= full.size > 0;
	const end = page.at(-1);
	let next: string | null = null;
	if (more && end) {
		const pageEnd: [string, string] = [end.starts_at, end.did];
		const nextLast = after(pageEnd, last) ? pageEnd : last;
		const nextBehind: Place['behind'] = {};
		// A server left behind before stays so until a page reaches its place; one whose groups this
		// page left out waits at the last of its shown.
		for (const [server, key] of Object.entries(behind)) {
			const reached = after(pageEnd, key) ? pageEnd : key;
			if (after(nextLast, reached)) nextBehind[server] = reached;
		}
		for (const server of full) nextBehind[server] = lastOf.get(server)!;
		next = placeCursor({ at, last: nextLast, behind: nextBehind });
	}
	return {
		groups: page.map((row) => ({
			did: row.did,
			server: row.server,
			handle: row.handle,
			name: row.name,
			...(row.avatar_cid ? { avatar: row.avatar_cid } : {}),
			next: {
				uri: row.uri,
				title: typeof row.title === 'string' ? row.title : '',
				startsAt: row.starts_at
			}
		})),
		cursor: next
	};
}

export interface GroupServer {
	server: string;
	/** Its declared groups. */
	groups: number;
	/** Those of them with an event coming. */
	upcoming: number;
}

/** The servers with declared groups, those with the most groups with an event coming first, then
 *  the most groups. Counted with the same rules as the list, in one query. Accounts not resolved
 *  yet have no server page to send anyone to. */
export async function groupServers(
	db: Database,
	now: string,
	limit = SERVERS_SHOWN,
	home: GroupHome | null = null
): Promise<GroupServer[]> {
	const { results } = await db
		.prepare(
			`WITH servers AS MATERIALIZED (${declared(
				`${serverOf('i')} AS server, EXISTS (SELECT 1 ${storedNext('d.did')}) AS upcoming`,
				home
			)})
			SELECT server, COUNT(*) AS groups, SUM(upcoming) AS upcoming FROM servers
			WHERE server <> ''
			GROUP BY server
			ORDER BY upcoming DESC, groups DESC, server
			LIMIT ?`
		)
		.bind(now, ...homeValues(home), limit)
		.all<GroupServer>();
	return results ?? [];
}

export interface GroupLabel {
	/** As contrail holds it; else as it was when the profile was cached. */
	handle: string | null;
	name: string | null;
	description: string | null;
	/** Its picture's CID, as cached with its name; left out when it has none. */
	avatar?: string;
	/** Its server, as contrail last resolved it; null for an account it has not. */
	pds: string | null;
	/** How a person gets in, as the public directory last read it: only with the directory on,
	 *  and null for a rule this site does not know. */
	join?: 'open' | 'approval' | 'invite' | null;
}

/** What a list shows of these groups, from the index's identities and the cached profiles, in one
 *  query and with no network call. contrail resolves each account whose records it indexes and
 *  takes handle changes from the relay. */
export async function groupLabels(db: Database, dids: string[]): Promise<Map<string, GroupLabel>> {
	const labels = new Map<string, GroupLabel>();
	if (dids.length === 0) return labels;
	const { results } = await db
		.prepare(
			`SELECT j.value AS did, ${handleOf('i')} AS handle, p.handle AS cached_handle,
				p.name, p.description, p.avatar_cid, i.pds
			FROM json_each(?) j
			LEFT JOIN identities i ON i.did = j.value
			LEFT JOIN ${PROFILES} p ON p.did = j.value`
		)
		.bind(JSON.stringify(dids))
		.all<{
			did: string;
			handle: string | null;
			cached_handle: string | null;
			name: string | null;
			description: string | null;
			avatar_cid: string | null;
			pds: string | null;
		}>();
	for (const row of results ?? []) {
		labels.set(row.did, {
			handle: row.handle ?? row.cached_handle,
			name: row.name,
			description: row.description,
			...(row.avatar_cid ? { avatar: row.avatar_cid } : {}),
			pds: row.pds || null
		});
	}
	return labels;
}

export interface StoredProfile {
	name: string;
	description: string | null;
	handle: string | null;
	/** Left out when the group has none. */
	website?: string;
	/** Its picture, as its about record names it; left out when it has none. */
	avatar?: { cid: string; type: string };
}

export interface CachedProfile extends StoredProfile {
	/** When it was last read at the group's host, in ms; left out for one kept before that was. */
	checkedAt?: number;
}

export async function cachedProfiles(
	db: Database,
	dids: string[]
): Promise<Map<string, CachedProfile>> {
	const profiles = new Map<string, CachedProfile>();
	if (dids.length === 0) return profiles;
	const { results } = await db
		.prepare(
			`SELECT did, name, description, handle, website, checked_at, avatar_cid, avatar_type
			FROM ${PROFILES} WHERE did IN (SELECT value FROM json_each(?))`
		)
		.bind(JSON.stringify(dids))
		.all<
			Omit<StoredProfile, 'website' | 'avatar'> & {
				did: string;
				website: string | null;
				checked_at: number | null;
				avatar_cid: string | null;
				avatar_type: string | null;
			}
		>();
	for (const { did, website, checked_at, avatar_cid, avatar_type, ...profile } of results ?? []) {
		profiles.set(did, {
			...profile,
			...(website ? { website } : {}),
			...(checked_at === null ? {} : { checkedAt: checked_at }),
			...(avatar_cid && avatar_type ? { avatar: { cid: avatar_cid, type: avatar_type } } : {})
		});
	}
	return profiles;
}

/** Keeps `profile` for the group, as read at its host at `checkedAt`, or with null removes what was
 *  kept. A profile that is the same as the one kept writes nothing, unless its checked time is more
 *  than half of PROFILE_FRESH_MS old: so a group read on every view writes at most that often, and
 *  is not read again for a visitor while someone reads it. */
export async function cacheProfile(
	db: Database,
	did: string,
	profile: StoredProfile | null,
	checkedAt = Date.now()
): Promise<void> {
	if (!profile) {
		await db.prepare(`DELETE FROM ${PROFILES} WHERE did = ?`).bind(did).run();
		return;
	}
	await db
		.prepare(
			`INSERT INTO ${PROFILES}
				(did, name, description, handle, website, checked_at, avatar_cid, avatar_type)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (did) DO UPDATE SET
				name = excluded.name, description = excluded.description, handle = excluded.handle,
				website = excluded.website, checked_at = excluded.checked_at,
				avatar_cid = excluded.avatar_cid, avatar_type = excluded.avatar_type
			WHERE name IS NOT excluded.name OR description IS NOT excluded.description
				OR handle IS NOT excluded.handle OR website IS NOT excluded.website
				OR avatar_cid IS NOT excluded.avatar_cid OR avatar_type IS NOT excluded.avatar_type
				OR checked_at IS NULL OR checked_at <= ?`
		)
		.bind(
			did,
			profile.name,
			profile.description,
			profile.handle,
			profile.website ?? null,
			checkedAt,
			profile.avatar?.cid ?? null,
			profile.avatar?.type ?? null,
			checkedAt - PROFILE_FRESH_MS / 2
		)
		.run();
}
