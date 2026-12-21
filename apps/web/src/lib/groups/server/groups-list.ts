// The groups list: what the groups page lists and searches, and what an event card names its
// group by. A group is on it when it has a visible `self` declaration at a group host this site
// asks, and a name: readGroupLabels gives that, from Contrail's public directory with
// GROUP_DIRECTORY on (directory.ts, kept by the cron), else from the profiles this site caches from
// visits to group pages. Every public view of the groups page reads it through this file, with the
// same search, order and pages: all hosts by default, one host with `?server=`; and so do the event
// cards. "Your groups" and linked groups keep their own sources (browse.ts).
import { env } from 'cloudflare:workers';
import { recordsTableName, visibleRecordSql, type Database } from '@atmo-dev/contrail';
import { isDid } from '@atcute/lexicons/syntax';
import { ensureInit } from '#lib/contrail/index.js';
import { discoverableSql } from '../../contrail/discoverability';
import { hasParentEventSql } from '../../legacy-conference';
import { groupPicturePath } from '../ids';
import { directoryCandidates, folded, serverOrigin } from './declared';
import { home, readGroupLabels } from './group';
import { groups } from './groups';
import { ttlCache } from './limits';

/** Groups on a page of the list. */
export const GROUPS_PAGE = 24;
/** Pages deep a list goes. */
const PAGES_MAX = 100;
/** What a search takes: words, and characters. */
const QUERY_WORDS = 8;
const QUERY_CHARS = 200;
/** Accounts looked up by DID at once, at most. */
const BY_DID_MAX = 100;

const EVENTS = recordsTableName('event');

export type ListedJoin = 'open' | 'approval' | 'invite';

export interface ListedGroup {
	did: string;
	name: string;
	description: string | null;
	/** Where this site serves its picture; null when it has none. */
	avatar: string | null;
	/** How a person gets in; null for a group whose rule this site does not know. */
	join: ListedJoin | null;
	/** Its next public event, when it has one coming or going on; `onNow` for one under way. */
	next?: { title: string; startsAt: string; onNow?: true };
	/** Its latest public event, when it has none coming but has had one. */
	last?: { title: string; startsAt: string };
}

export interface ListedPage {
	groups: ListedGroup[];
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
	/** Where the event puts the group: SOON, LONG or PAST. */
	tier?: number | null;
	on_now?: number | null;
}

/** The named groups among the visible declarations at the hosts this site asks (of `dids` alone,
 *  when given; at the group host `host` alone, when given), as rows for a query to read from JSON
 *  (`FROM`). */
async function named(db: Database, dids?: string[], host?: string | null): Promise<Row[]> {
	const client = groups();
	const candidates = (await directoryCandidates(db, await home(), dids)).filter(
		({ did, origin }) =>
			isDid(did) &&
			serverOrigin(origin) !== null &&
			client.allowedOrigin(origin) === origin &&
			(!host || origin === host)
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

function shown(row: Row): ListedGroup {
	const join = row.join_policy;
	const event =
		typeof row.starts_at === 'string'
			? {
					title: typeof row.title === 'string' ? row.title : '',
					startsAt: row.starts_at,
					...(row.on_now === 1 ? { onNow: true as const } : {})
				}
			: null;
	return {
		did: row.did,
		name: row.name,
		description: row.description || null,
		avatar: row.avatar_cid ? groupPicturePath(row.did, row.avatar_cid) : null,
		join: join === 'open' || join === 'approval' || join === 'invite' ? join : null,
		...(event ? (row.tier === PAST ? { last: event } : { next: event }) : {})
	};
}

/** What was searched for: its first words, and no more characters than a search takes, cased as
 *  SQLite's lower() cases the text they are looked for in (`folded`). */
function wordsOf(query: string | null): string[] {
	const words = (query ?? '').trim().slice(0, QUERY_CHARS).split(/\s+/).filter(Boolean);
	return words.slice(0, QUERY_WORDS).map(folded);
}

// A page is kept a minute per isolate (per search, host and place), as the other lists are.
const KEPT_MS = 60_000;
const pages = ttlCache<Promise<ListedPage>>(KEPT_MS, 64);

/** How long an event under way counts as one that is on now, ranked with those coming soon. One
 *  that has gone on longer (a season, a festival of weeks) ranks after every group with an event
 *  coming, so a long event cannot hold a group at the top. */
export const ON_NOW_RANKED_MS = 24 * 60 * 60 * 1000;
/** Where a group's activity puts it: an event coming, or on now since less than ON_NOW_RANKED_MS;
 *  an event that has been on for longer; a past event. Groups with no event come after these. */
const SOON = 0;
const LONG = 1;
const PAST = 2;

/** The order of the list: groups with a public event coming or just begun first, the soonest
 *  first; then those with only a long event under way, the one ending first first; then those whose
 *  latest public event is behind them, the most recent first; then the rest, those with a picture
 *  and a description before those without, each by name.
 *
 *  `found` is the groups the page is about (all, or those a search matches), so a search looks at
 *  the events of those groups alone. Each one's single event that shows its activity is the first
 *  of its events in that same order. Public is what the events lists show: discoverable, not a part
 *  of a conference, visible. Takes: the time and the time ON_NOW_RANKED_MS before, as ISO text; the
 *  groups, as JSON (`FROM`); the search's words (three times each); the limit and the offset. */
function pageQuery(words: number): string {
	const matches = Array.from(
		{ length: words },
		() => `(instr(lower(p.name), ?) > 0 OR instr(lower(COALESCE(p.description, '')), ?) > 0
			OR EXISTS (SELECT 1 FROM identities i WHERE i.did = p.did
				AND i.handle <> 'handle.invalid' AND instr(lower(i.handle), ?) > 0))`
	).join(' AND ');
	return `WITH clock AS (SELECT ? AS now, ? AS day_ago), found AS (
		SELECT ${COLUMNS} FROM ${FROM}${matches ? ` WHERE ${matches}` : ''}
	), ev AS (
		SELECT e.did, e.uri, json_extract(e.record, '$.name') AS title,
			json_extract(e.record, '$.startsAt') AS starts_at,
			COALESCE(json_extract(e.record, '$.endsAt'), json_extract(e.record, '$.startsAt')) AS ends_at
		FROM ${EVENTS} e
		WHERE e.did IN (SELECT did FROM found)
			AND json_extract(e.record, '$.startsAt') IS NOT NULL
			AND ${discoverableSql('e.record')} AND NOT ${hasParentEventSql('e.record')}
			AND ${visibleRecordSql('e')}
	), tiered AS (
		SELECT ev.*, (ev.starts_at < c.now AND ev.ends_at >= c.now) AS on_now,
			CASE WHEN ev.starts_at >= c.now THEN ${SOON}
				WHEN ev.ends_at >= c.now AND ev.starts_at >= c.day_ago THEN ${SOON}
				WHEN ev.ends_at >= c.now THEN ${LONG}
				ELSE ${PAST} END AS tier
		FROM ev, clock c
	), latest AS (
		SELECT tiered.*, ROW_NUMBER() OVER (
			PARTITION BY did
			ORDER BY tier, CASE WHEN tier = ${SOON} THEN starts_at END ASC,
				CASE WHEN tier = ${LONG} THEN ends_at END ASC, starts_at DESC, uri
		) AS rn FROM tiered
	)
	SELECT p.*, a.title, a.starts_at, a.tier, a.on_now
	FROM found p LEFT JOIN latest a ON a.did = p.did AND a.rn = 1
	ORDER BY COALESCE(a.tier, ${PAST + 1}),
		CASE WHEN a.tier = ${SOON} THEN a.starts_at END ASC,
		CASE WHEN a.tier = ${LONG} THEN a.ends_at END ASC,
		CASE WHEN a.tier = ${PAST} THEN a.starts_at END DESC,
		CASE WHEN a.did IS NULL AND p.avatar_cid IS NOT NULL AND COALESCE(p.description, '') <> ''
			THEN 0 ELSE 1 END,
		lower(p.name), p.did
	LIMIT ? OFFSET ?`;
}

async function readPage(words: string[], from: number, host: string | null): Promise<ListedPage> {
	const db = env.DB;
	await ensureInit(db);
	const listed = await named(db, undefined, host);
	const { results } = await db
		.prepare(pageQuery(words.length))
		.bind(
			new Date().toISOString(),
			new Date(Date.now() - ON_NOW_RANKED_MS).toISOString(),
			JSON.stringify(listed),
			...words.flatMap((word) => [word, word, word]),
			GROUPS_PAGE + 1,
			from
		)
		.all<Row>();
	const rows = results ?? [];
	return {
		groups: rows.slice(0, GROUPS_PAGE).map(shown),
		cursor:
			rows.length > GROUPS_PAGE && from + GROUPS_PAGE < PAGES_MAX * GROUPS_PAGE
				? String(from + GROUPS_PAGE)
				: null
	};
}

/** One page of the groups anyone can read, in the order set out at `pageQuery`: those whose name,
 *  description or handle holds every word of `query`, or all of them; with `host`, only those at
 *  that group host (an origin, as `serverOrigin` gives it), with the same search, order and pages.
 *  The cursor is a place in the list. Throws when the database cannot answer. */
export async function listGroups({
	query = null,
	cursor = null,
	host = null
}: {
	query?: string | null;
	cursor?: string | null;
	host?: string | null;
} = {}): Promise<ListedPage> {
	const words = wordsOf(query);
	const at = cursor && /^\d{1,4}$/.test(cursor) ? Number(cursor) : 0;
	// Only a place this list hands out: a multiple of a page, and no deeper than it goes.
	const from = at % GROUPS_PAGE === 0 && at <= PAGES_MAX * GROUPS_PAGE ? at : 0;
	const only = host ? serverOrigin(host) : null;
	// A host that is no origin holds no group, rather than standing for every host.
	if (host && !only) return { groups: [], cursor: null };
	const key = JSON.stringify([words, from, only]);
	let reading = pages.get(key);
	if (!reading) {
		const read = readPage(words, from, only);
		read.catch(() => pages.get(key) === read && pages.delete(key));
		pages.set(key, read);
		reading = read;
	}
	return reading;
}

/** The names of these accounts as groups of the list, by DID: the ones among them it lists.
 *  For naming the group an event came from. At most 100 are looked at. Empty, rather than a
 *  failure, when the database cannot answer. */
export async function listedGroupNames(dids: string[]): Promise<Map<string, string>> {
	const found = new Map<string, string>();
	const asked = [...new Set(dids)].slice(0, BY_DID_MAX);
	if (asked.length === 0) return found;
	try {
		const db = env.DB;
		await ensureInit(db);
		for (const row of await named(db, asked)) found.set(row.did, row.name);
	} catch (e) {
		console.warn(
			`[groups] the groups list could not name groups: ${e instanceof Error ? e.name : typeof e}`
		);
	}
	return found;
}
