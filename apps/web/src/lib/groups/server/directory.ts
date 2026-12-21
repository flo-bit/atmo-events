import type { Database } from '@atmo-dev/contrail';
import type { PublicGroup, PublicPage } from '@atmo-dev/contrail-groups';
import { isDid } from '@atcute/lexicons/syntax';
import { declaredHosts, directoryCandidates, serverOrigin } from './declared';
import { directoryEnabled } from './enabled';
import { groupHostOrigin, heldAtGroupHost } from './group';
import { groups } from './groups';
import { directoryIndex } from './projection';

// A declaration is only a nomination. Public visibility and moderation of the
// profile are decided independently in GROUPS_DB. Never nominate from a visit.
async function candidates(db: Database, dids?: string[]) {
	const preferred = groupHostOrigin();
	const held = preferred ? await heldAtGroupHost() : null;
	const rows = await directoryCandidates(
		db,
		preferred ? { origin: preferred, held: held ?? [] } : null,
		dids
	);
	const client = groups();
	const eligible = rows.filter(
		({ did, origin }) =>
			isDid(did) && serverOrigin(origin) && client.allowedOrigin(origin) === origin
	);
	const hosts = [...new Set(eligible.map(({ origin }) => origin))].sort();
	return {
		index: directoryIndex(hosts),
		ids: eligible.map(({ did }) => did),
		// Without the preferred host's list, its groups are missing here, not withdrawn.
		whole: !preferred || held !== null
	};
}

/** The public profiles of these groups, by DID, for those that are current declarations. Empty,
 *  and logged, when the directory cannot be read. */
export async function directoryProfiles(db: Database, dids: string[]) {
	try {
		return await readProfiles(db, dids);
	} catch {
		console.warn('[groups] public directory unavailable');
		return new Map<string, PublicGroup>();
	}
}

async function readProfiles(db: Database, dids: string[]) {
	const profiles = new Map<string, PublicGroup>();
	if (dids.length === 0 || !directoryEnabled()) return profiles;
	const { index, ids } = await candidates(db, dids);
	for (let start = 0; start < ids.length; start += 100) {
		const page = await index.listPublic({ groups: ids.slice(start, start + 100) });
		for (const profile of page.groups) profiles.set(profile.did, profile);
	}
	return profiles;
}

// The one search of the public directory, for the groups page (groups-list.ts) and
// rsvp.atmo.declaration.listDeclared alike: Contrail's listPublic, which finds the groups with each
// word in their name or description, in any case, by name.

/** D1 refuses a LIKE pattern over 50 bytes, and listPublic makes `%word%` of each word, with `\`
 *  before each `\`, `%` and `_`. */
const likeBytes = (word: string) =>
	new TextEncoder().encode(word.replace(/[\\%_]/g, '\\$&')).length + 2;

/** A search as listPublic takes it on D1: lower case, as listPublic cases it; its first eight
 *  words, each cut to fit a pattern D1 takes, so it matches more, never less; at most 200
 *  characters. Undefined for no words. */
export function directoryQuery(text: string | null | undefined): string | undefined {
	const words = (text ?? '')
		.toLowerCase()
		.split(/\s+/)
		.filter(Boolean)
		.slice(0, 8)
		.map((word) => {
			let letters = [...word];
			while (likeBytes(letters.join('')) > 50) letters = letters.slice(0, -1);
			return letters.join('');
		});
	while (words.join(' ').length > 200) words.pop();
	return words.join(' ') || undefined;
}

/** A page of Contrail's public directory, by name, of the group hosts the visible declarations
 *  name, or of `host` alone, as listPublic scopes it by the hosts it is opened with. Empty, and
 *  logged, for a host this site does not ask, or none at all. Throws when the directory cannot
 *  be read, or for a cursor that is not one of its own. */
export async function publicGroups(
	db: Database,
	page: { query?: string | null; cursor?: string | null; host?: string | null; limit: number }
): Promise<PublicPage> {
	const client = groups();
	const asked = (origin: string) =>
		serverOrigin(origin) === origin && client.allowedOrigin(origin) === origin;
	const hosts = page.host ? [page.host] : (await declaredHosts(db)).filter(asked).sort();
	if (!hosts.every(asked) || hosts.length === 0) {
		const why = page.host ? 'not a host this site asks' : 'no declared group names a host it asks';
		console.info(`[groups] no groups listed: ${why}`);
		return { groups: [] };
	}
	return directoryIndex(hosts).listPublic({
		query: directoryQuery(page.query),
		limit: page.limit,
		...(page.cursor ? { cursor: page.cursor } : {})
	});
}

/** The groups the directory finds for `term`, for listDeclared to keep those it declares: the
 *  first hundred by name. Empty, and logged, when it cannot be read, so the endpoint's handle
 *  matches still answer. */
export async function directoryMatches(db: Database, term: string): Promise<string[]> {
	try {
		const page = await publicGroups(db, { query: term, limit: 100 });
		return page.groups.map(({ did }) => did);
	} catch {
		console.warn('[groups] public directory unavailable');
		return [];
	}
}

/** Remember just nominated public DIDs, not profiles, so a deleted or moderated
 * declaration can be withdrawn even after the profile has stopped listing. */
export async function refreshDirectory(db: Database) {
	if (!directoryEnabled()) return;
	const now = Date.now();
	const { index, ids, whole } = await candidates(db);
	await db.prepare('CREATE TABLE IF NOT EXISTS group_nominations (did TEXT PRIMARY KEY)').run();
	if (whole) {
		const withdrawn = await db
			.prepare(
				`SELECT did FROM group_nominations
			WHERE did NOT IN (SELECT value FROM json_each(?)) LIMIT 10`
			)
			.bind(JSON.stringify(ids))
			.all<{ did: string }>();
		for (const { did } of withdrawn.results ?? []) {
			await index.unlistPublic({ group: did });
			await db.prepare('DELETE FROM group_nominations WHERE did = ?').bind(did).run();
		}
	} else {
		console.warn(
			'[groups] no directory withdrawals this tick: the group host did not say what it holds'
		);
	}
	if (!ids.length) return;
	// Rotate the SDK's bounded input when more than 500 accounts declare.
	const start = Math.floor(Math.random() * ids.length);
	const batch = ids.slice(start).concat(ids.slice(0, start)).slice(0, 500);
	await db
		.prepare('INSERT OR IGNORE INTO group_nominations (did) SELECT value FROM json_each(?)')
		.bind(JSON.stringify(batch))
		.run();
	await index.refreshPublic({ groups: batch, now, limit: 1 });
}
