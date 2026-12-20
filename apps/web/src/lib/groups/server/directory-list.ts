// The directory of groups: what the groups page lists and searches, and what an event card names its
// group by. A group is in it when it has a visible `self` declaration at a group host this site
// asks, and a name: readGroupLabels gives that, from Contrail's public directory with
// GROUP_DIRECTORY on (directory.ts, kept by the cron), else from the profiles this site caches from
// visits to group pages. This is the only file the page and the event cards read the list through.
import { env } from 'cloudflare:workers';
import { recordsTableName, visibleRecordSql, type Database } from '@atmo-dev/contrail';
import { isDid } from '@atcute/lexicons/syntax';
import { ensureInit } from '#lib/contrail/index.js';
import { discoverableSql } from '../../contrail/discoverability';
import { hasParentEventSql } from '../../legacy-conference';
import { groupPicturePath } from '../ids';
import { directoryCandidates, serverOrigin } from './declared';
import { home, readGroupLabels } from './group';
import { groups } from './groups';
import { ttlCache } from './limits';

/** Groups on a page of the directory. */
export const DIRECTORY_PAGE = 24;
/** Pages deep a list goes. */
const PAGES_MAX = 100;
/** What a search takes: words, and characters. */
const QUERY_WORDS = 8;
const QUERY_CHARS = 200;
/** Accounts looked up by DID at once, at most. */
const BY_DID_MAX = 100;

const EVENTS = recordsTableName('event');

export type DirectoryJoin = 'open' | 'approval' | 'invite';

export interface DirectoryGroup {
	did: string;
	name: string;
	description: string | null;
	/** Where this site serves its picture; null when it has none. */
	avatar: string | null;
	/** How a person gets in; null for a group whose rule this site does not know. */
	join: DirectoryJoin | null;
	/** Its next public event, when it has one coming. */
	next?: { title: string; startsAt: string };
	/** Its latest public event, when it has none coming but has had one. */
	last?: { title: string; startsAt: string };
}

export interface DirectoryPage {
	groups: DirectoryGroup[];
	/** For the next page; null on the last. */
	cursor: string | null;
}

interface Row {
	did: string;
	name: string;
	description: string | null;
	avatar_cid: string | null;
	join_policy: string | null;
	title?: unknown;
	starts_at?: string | null;
	upcoming?: number | null;
}

/** The named groups among the visible declarations at the hosts this site asks (of `dids` alone,
 *  when given), as rows for a query to read from JSON (`FROM`). */
async function named(db: Database, dids?: string[]): Promise<Row[]> {
	const client = groups();
	const candidates = (await directoryCandidates(db, await home(), dids)).filter(
		({ did, origin }) =>
			isDid(did) && serverOrigin(origin) !== null && client.allowedOrigin(origin) === origin
	);
	if (candidates.length === 0) return [];
	const labels = await readGroupLabels(candidates.map(({ did }) => did));
	const rows: Row[] = [];
	for (const [did, label] of labels) {
		if (!label.name) continue;
		rows.push({
			did,
			name: label.name,
			description: label.description,
			avatar_cid: label.avatar ?? null,
			join_policy: label.join ?? null
		});
	}
	return rows;
}

const COLUMNS = `p.did, p.name, p.description, p.avatar_cid, p.join_policy`;
/** The rows `named` gives, bound as one JSON parameter. */
const FROM = `(SELECT json_extract(j.value, '$.did') AS did, json_extract(j.value, '$.name') AS name,
		json_extract(j.value, '$.description') AS description,
		json_extract(j.value, '$.avatar_cid') AS avatar_cid,
		json_extract(j.value, '$.join_policy') AS join_policy
	FROM json_each(?) j) p`;

function shown(row: Row): DirectoryGroup {
	const join = row.join_policy;
	const event =
		typeof row.starts_at === 'string'
			? { title: typeof row.title === 'string' ? row.title : '', startsAt: row.starts_at }
			: null;
	return {
		did: row.did,
		name: row.name,
		description: row.description || null,
		avatar: row.avatar_cid ? groupPicturePath(row.did, row.avatar_cid) : null,
		join: join === 'open' || join === 'approval' || join === 'invite' ? join : null,
		...(event ? { [row.upcoming === 1 ? 'next' : 'last']: event } : {})
	};
}

/** What was searched for: its first words, and no more characters than a search takes. */
function wordsOf(query: string | null): string[] {
	const words = (query ?? '').trim().slice(0, QUERY_CHARS).split(/\s+/).filter(Boolean);
	return words.slice(0, QUERY_WORDS).map((word) => word.toLowerCase());
}

// A page is kept a minute per isolate (per search and place), as the other lists are.
const KEPT_MS = 60_000;
const pages = ttlCache<Promise<DirectoryPage>>(KEPT_MS, 64);

/** The order of the list: groups with a public event coming or going on first, the soonest first;
 *  then those whose latest public event is behind them, the most recent first; then the rest, those
 *  with a picture and a description before those without, each by name.
 *
 *  `found` is the groups the page is about (all, or those a search matches), so a search looks at
 *  the events of those groups alone. Each one's single event that shows its activity is its next
 *  public event, or, when none is coming, its latest. Public is what the events lists show:
 *  discoverable, not a part of a conference, visible. Takes: the groups, as JSON
 *  (`FROM`); the search's words (twice each); then the time, as ISO text. */
function pageQuery(words: number): string {
	const matches = Array.from(
		{ length: words },
		() => `(instr(lower(p.name), ?) > 0 OR instr(lower(COALESCE(p.description, '')), ?) > 0)`
	).join(' AND ');
	return `WITH found AS (
		SELECT ${COLUMNS} FROM ${FROM}${matches ? ` WHERE ${matches}` : ''}
	), ev AS (
		SELECT e.did, json_extract(e.record, '$.name') AS title,
			json_extract(e.record, '$.startsAt') AS starts_at,
			COALESCE(json_extract(e.record, '$.endsAt'), json_extract(e.record, '$.startsAt')) >= ? AS upcoming,
			e.uri
		FROM ${EVENTS} e
		WHERE e.did IN (SELECT did FROM found)
			AND json_extract(e.record, '$.startsAt') IS NOT NULL
			AND ${discoverableSql('e.record')} AND NOT ${hasParentEventSql('e.record')}
			AND ${visibleRecordSql('e')}
	), latest AS (
		SELECT ev.*, ROW_NUMBER() OVER (
			PARTITION BY did
			ORDER BY upcoming DESC, CASE WHEN upcoming THEN starts_at END ASC, starts_at DESC, uri
		) AS rn FROM ev
	)
	SELECT p.*, a.title, a.starts_at, a.upcoming
	FROM found p LEFT JOIN latest a ON a.did = p.did AND a.rn = 1
	ORDER BY CASE WHEN a.did IS NULL THEN 2 WHEN a.upcoming = 1 THEN 0 ELSE 1 END,
		CASE WHEN a.upcoming = 1 THEN a.starts_at END ASC,
		CASE WHEN a.upcoming = 0 THEN a.starts_at END DESC,
		CASE WHEN a.did IS NULL AND p.avatar_cid IS NOT NULL AND COALESCE(p.description, '') <> ''
			THEN 0 ELSE 1 END,
		lower(p.name), p.did
	LIMIT ? OFFSET ?`;
}

async function readPage(words: string[], from: number): Promise<DirectoryPage> {
	const db = env.DB;
	await ensureInit(db);
	const listed = await named(db);
	const { results } = await db
		.prepare(pageQuery(words.length))
		.bind(
			JSON.stringify(listed),
			...words.flatMap((word) => [word, word]),
			new Date().toISOString(),
			DIRECTORY_PAGE + 1,
			from
		)
		.all<Row>();
	const rows = results ?? [];
	return {
		groups: rows.slice(0, DIRECTORY_PAGE).map(shown),
		cursor:
			rows.length > DIRECTORY_PAGE && from + DIRECTORY_PAGE < PAGES_MAX * DIRECTORY_PAGE
				? String(from + DIRECTORY_PAGE)
				: null
	};
}

/** One page of the groups anyone can read, in the order set out at `pageQuery`: those whose name or
 *  description holds every word of `query`, or all of them. The cursor is a place in the list. Throws when the database cannot
 *  answer. */
export async function listDirectory({
	query = null,
	cursor = null
}: {
	query?: string | null;
	cursor?: string | null;
} = {}): Promise<DirectoryPage> {
	const words = wordsOf(query);
	const at = cursor && /^\d{1,4}$/.test(cursor) ? Number(cursor) : 0;
	// Only a place this list hands out: a multiple of a page, and no deeper than it goes.
	const from = at % DIRECTORY_PAGE === 0 && at <= PAGES_MAX * DIRECTORY_PAGE ? at : 0;
	const key = JSON.stringify([words, from]);
	let reading = pages.get(key);
	if (!reading) {
		const read = readPage(words, from);
		read.catch(() => pages.get(key) === read && pages.delete(key));
		pages.set(key, read);
		reading = read;
	}
	return reading;
}

/** These accounts as groups of the directory, by DID: the ones among them it lists. For naming the
 *  group an event came from. At most 100 are looked at. Empty, rather than a failure, when the
 *  database cannot answer. */
export async function directoryGroupsByDid(dids: string[]): Promise<Map<string, DirectoryGroup>> {
	const found = new Map<string, DirectoryGroup>();
	const asked = [...new Set(dids)].slice(0, BY_DID_MAX);
	if (asked.length === 0) return found;
	try {
		const db = env.DB;
		await ensureInit(db);
		for (const row of await named(db, asked)) found.set(row.did, shown(row));
	} catch (e) {
		console.warn(
			`[groups] the directory could not name groups: ${e instanceof Error ? e.name : typeof e}`
		);
	}
	return found;
}
