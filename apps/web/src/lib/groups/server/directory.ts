import type { Database } from '@atmo-dev/contrail';
import type { PublicGroup } from '@atmo-dev/contrail-groups';
import { isDid } from '@atcute/lexicons/syntax';
import { directoryCandidates, serverOrigin } from './declared';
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

/** Name only current declarations. Search keeps RSVP's literal substring and
 * declaration order, not the directory's description matches or name order. */
export async function directoryProfiles(db: Database, dids?: string[], term?: string) {
	// Keep handle matches on failure, never substitute legacy profile data.
	try {
		return await readProfiles(db, dids, term);
	} catch {
		console.warn('[groups] public directory unavailable');
		return new Map<string, PublicGroup>();
	}
}

async function readProfiles(db: Database, dids?: string[], term?: string) {
	const profiles = new Map<string, PublicGroup>();
	if (dids?.length === 0 || !directoryEnabled()) return profiles;
	const { index, ids } = await candidates(db, dids);
	// Use one short word to narrow the lookup without exceeding D1's LIKE
	// pattern limit. The caller checks the full literal against the name.
	const query = term?.match(/[a-zA-Z0-9]{1,32}/)?.[0];
	for (let start = 0; start < ids.length; start += 100) {
		const page = await index.listPublic({ groups: ids.slice(start, start + 100), query });
		for (const profile of page.groups) profiles.set(profile.did, profile);
	}
	return profiles;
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
