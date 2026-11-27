// What the groups list reads from the index, and the one table groups add to it. A group is listed
// when the index holds its declaration at rkey self and moderation leaves it visible. Its server is
// the PDS address in the account's DID document, as contrail resolved it when it indexed the
// account's records. A DID document can name any server, so a server's groups are the groups that
// name it.
import type { Database, RecordSource } from '@atmo-dev/contrail';

/** A server's own list, and a search's. */
export const DECLARED_PAGE = 50;
/** A search's longest term. */
export const SEARCH_MAX = 64;

const PROFILES = 'group_profiles';

/** The table groups add to the database, made when a group list or page first needs it, so only
 *  while groups are on: the profiles cached for visitors. Small, and made in one quick statement,
 *  so a request may make it. */
const PROFILES_TABLE = `CREATE TABLE IF NOT EXISTS ${PROFILES} (
		did TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		description TEXT,
		handle TEXT,
		website TEXT
	)`;

const schemaReady = new WeakMap<object, Promise<void>>();

/** Once per database, after contrail has made its tables. */
export function ensureGroupSchema(db: Database): Promise<void> {
	let ready = schemaReady.get(db);
	if (!ready) {
		ready = (async () => {
			await db.prepare(PROFILES_TABLE).run();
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

/** Anywhere in the text, any case, with LIKE's own wildcards taken as themselves. */
const containing = (term: string) => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** rsvp.atmo.declaration.listDeclared. Same shape as listRecords, but only the declaration at
 *  rkey `self`, so an account is listed once however many records it writes. `server` lists that
 *  server's groups; `q` the groups whose handle, or whose name as this site cached it, holds it. */
export async function declaredSource(db: Database, params: URLSearchParams): Promise<RecordSource> {
	const conditions = [`r.rkey = 'self'`];
	const values: string[] = [];
	const only = serverOrigin(params.get('server'));
	if (only) {
		// One key lookup per declaration: the server is an expression no index covers.
		conditions.push(
			`EXISTS (SELECT 1 FROM identities i WHERE i.did = r.did AND ${serverOf('i')} = ?)`
		);
		values.push(only);
	}
	const term = searchTerm(params.get('q'));
	if (term) {
		await ensureGroupSchema(db);
		conditions.push(`(EXISTS (SELECT 1 FROM identities i WHERE i.did = r.did
				AND i.handle <> 'handle.invalid' AND i.handle LIKE ? ESCAPE '\\')
			OR EXISTS (SELECT 1 FROM ${PROFILES} p WHERE p.did = r.did AND p.name LIKE ? ESCAPE '\\'))`);
		values.push(containing(term), containing(term));
	}
	return { conditions, params: values };
}

export interface GroupLabel {
	/** As contrail holds it; else as it was when the profile was cached. */
	handle: string | null;
	name: string | null;
	description: string | null;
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
				p.name, p.description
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
		}>();
	for (const row of results ?? []) {
		labels.set(row.did, {
			handle: row.handle ?? row.cached_handle,
			name: row.name,
			description: row.description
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
}

export async function cachedProfiles(
	db: Database,
	dids: string[]
): Promise<Map<string, StoredProfile>> {
	const profiles = new Map<string, StoredProfile>();
	if (dids.length === 0) return profiles;
	const { results } = await db
		.prepare(
			`SELECT did, name, description, handle, website FROM ${PROFILES}
			WHERE did IN (SELECT value FROM json_each(?))`
		)
		.bind(JSON.stringify(dids))
		.all<Omit<StoredProfile, 'website'> & { did: string; website: string | null }>();
	for (const { did, website, ...profile } of results ?? []) {
		profiles.set(did, { ...profile, ...(website ? { website } : {}) });
	}
	return profiles;
}

/** Keeps `profile` for the group, or with null removes what was kept. A profile that is the same
 *  as the one kept writes nothing. */
export async function cacheProfile(
	db: Database,
	did: string,
	profile: StoredProfile | null
): Promise<void> {
	if (!profile) {
		await db.prepare(`DELETE FROM ${PROFILES} WHERE did = ?`).bind(did).run();
		return;
	}
	await db
		.prepare(
			`INSERT INTO ${PROFILES} (did, name, description, handle, website) VALUES (?, ?, ?, ?, ?)
			ON CONFLICT (did) DO UPDATE SET
				name = excluded.name, description = excluded.description, handle = excluded.handle,
				website = excluded.website
			WHERE name IS NOT excluded.name OR description IS NOT excluded.description
				OR handle IS NOT excluded.handle OR website IS NOT excluded.website`
		)
		.bind(did, profile.name, profile.description, profile.handle, profile.website ?? null)
		.run();
}
