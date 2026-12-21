// The groups list: what the groups page lists and searches, and what an event card names its
// group by. A thin layer over Contrail's public directory (directory.ts, kept by the cron with
// GROUP_DIRECTORY on): a page of it as Contrail gives it, by name, with Contrail's search and
// cursor, of every host by default or of one host with `?server=`. Of that page this site keeps
// the groups with a visible `self` declaration at a group host it asks, as before, and marks each
// card with the group's next or latest public event. With the directory off the list is empty and
// names no group. "Your groups" and linked groups keep their own sources (browse.ts).
import { env } from 'cloudflare:workers';
import { recordsTableName, visibleRecordSql, type Database } from '@atmo-dev/contrail';
import type { PublicGroup } from '@atmo-dev/contrail-groups';
import { ensureInit } from '#lib/contrail/index.js';
import { discoverableSql } from '../../contrail/discoverability';
import { hasParentEventSql } from '../../legacy-conference';
import { groupPicturePath } from '../ids';
import { cachedProfiles, directoryCandidates, ensureGroupSchema, serverOrigin } from './declared';
import { directoryProfiles, publicGroups } from './directory';
import { directoryEnabled } from './enabled';
import { home } from './group';
import { groups } from './groups';
import { ttlCache } from './limits';

/** Groups on a page of the list. */
export const GROUPS_PAGE = 24;

const EVENTS = recordsTableName('event');

export interface ListedGroup {
	did: string;
	name: string;
	description: string | null;
	/** Where this site serves its picture; null when it has none. */
	avatar: string | null;
	/** How a person gets in; null for a group whose rule this site does not know. */
	join: 'open' | 'approval' | 'invite' | null;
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

/** How long an event under way is shown as a group's next one before an event still to come: one
 *  that has gone on longer (a season, a festival of weeks) gives way to the group's next. */
const ON_NOW_RANKED_MS = 24 * 60 * 60 * 1000;
/** Which of a group's events its card shows: one coming, or on now since less than
 *  ON_NOW_RANKED_MS; one that has been on for longer; a past one. */
const SOON = 0;
const LONG = 1;
const PAST = 2;

interface EventRow {
	did: string;
	title: unknown;
	starts_at: string;
	tier: number;
	on_now: number;
}

/** Each of these groups' one public event its card shows: the first in the order of SOON, the
 *  soonest first; LONG, the one ending first first; PAST, the latest first. Public is what the
 *  events lists show: discoverable, not a part of a conference, visible. Only the groups' own
 *  events are read, and the groups keep the order they came in. */
const EVENTS_QUERY = `WITH clock AS (SELECT ? AS now, ? AS day_ago), ev AS (
		SELECT e.did, e.uri, json_extract(e.record, '$.name') AS title,
			json_extract(e.record, '$.startsAt') AS starts_at,
			COALESCE(json_extract(e.record, '$.endsAt'), json_extract(e.record, '$.startsAt')) AS ends_at
		FROM ${EVENTS} e
		WHERE e.did IN (SELECT value FROM json_each(?))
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
	), ranked AS (
		SELECT tiered.*, ROW_NUMBER() OVER (
			PARTITION BY did
			ORDER BY tier, CASE WHEN tier = ${SOON} THEN starts_at END ASC,
				CASE WHEN tier = ${LONG} THEN ends_at END ASC, starts_at DESC, uri
		) AS rn FROM tiered
	)
	SELECT did, title, starts_at, tier, on_now FROM ranked WHERE rn = 1`;

async function eventsOf(db: Database, dids: string[]): Promise<Map<string, EventRow>> {
	const now = Date.now();
	const { results } = await db
		.prepare(EVENTS_QUERY)
		.bind(
			new Date(now).toISOString(),
			new Date(now - ON_NOW_RANKED_MS).toISOString(),
			JSON.stringify(dids)
		)
		.all<EventRow>();
	return new Map((results ?? []).map((row) => [row.did, row]));
}

function card(group: PublicGroup, avatar: string | null, row?: EventRow): ListedGroup {
	const join = group.joinPolicy;
	const event = row
		? {
				title: typeof row.title === 'string' ? row.title : '',
				startsAt: row.starts_at,
				...(row.on_now === 1 ? { onNow: true as const } : {})
			}
		: null;
	return {
		did: group.did,
		name: group.name,
		description: group.description || null,
		// The picture route serves only the picture a group page last cached for it.
		avatar: avatar && group.avatar?.cid === avatar ? groupPicturePath(group.did, avatar) : null,
		join: join === 'open' || join === 'approval' || join === 'invite' ? join : null,
		...(event ? (row!.tier === PAST ? { last: event } : { next: event }) : {})
	};
}

async function readPage(
	query: string | null,
	cursor: string | null,
	host: string | null
): Promise<ListedPage> {
	const db = env.DB;
	await ensureInit(db);
	const page = await publicGroups(db, { query, cursor, host, limit: GROUPS_PAGE });
	const next = page.cursor ?? null;
	if (page.groups.length === 0) return { groups: [], cursor: next };
	const dids = page.groups.map(({ did }) => did);
	await ensureGroupSchema(db);
	const client = groups();
	const [declared, cached, events] = await Promise.all([
		home().then((at) => directoryCandidates(db, at, dids)),
		cachedProfiles(db, dids),
		eventsOf(db, dids)
	]);
	const kept = new Set(
		declared
			.filter(
				({ origin }) =>
					serverOrigin(origin) &&
					client.allowedOrigin(origin) === origin &&
					(!host || origin === host)
			)
			.map(({ did }) => did)
	);
	const shown = page.groups.filter(({ did }) => kept.has(did));
	if (shown.length < page.groups.length) {
		console.info(
			`[groups] ${page.groups.length - shown.length} of a directory page left out: no visible declaration at a host this site asks`
		);
	}
	return {
		groups: shown.map((group) =>
			card(group, cached.get(group.did)?.avatar?.cid ?? null, events.get(group.did))
		),
		cursor: next
	};
}

// A page is kept a minute per isolate (per search, host and place), as the other lists are.
const KEPT_MS = 60_000;
const pages = ttlCache<Promise<ListedPage>>(KEPT_MS, 64);

/** One page of the groups anyone can read, by name, as Contrail's public directory gives it: those
 *  whose name or description holds every word of `query`, or all of them; with `host`, only those
 *  at that group host (an origin, as `serverOrigin` gives it). The cursor is Contrail's. Empty,
 *  and logged, with the directory off. Throws when the directory or the database cannot answer. */
export async function listGroups({
	query = null,
	cursor = null,
	host = null
}: {
	query?: string | null;
	cursor?: string | null;
	host?: string | null;
} = {}): Promise<ListedPage> {
	if (!directoryEnabled()) {
		console.info('[groups] the groups list is empty: GROUP_DIRECTORY is off');
		return { groups: [], cursor: null };
	}
	const key = JSON.stringify([query, cursor, host]);
	let reading = pages.get(key);
	if (!reading) {
		const read = readPage(query, cursor, host);
		read.catch(() => pages.get(key) === read && pages.delete(key));
		pages.set(key, read);
		reading = read;
	}
	return reading;
}

/** The names of these accounts as groups of the list, by DID, from Contrail's public directory:
 *  the ones among them it lists. For naming the group an event came from. At most 100 are looked
 *  at. Empty, and logged, with the directory off or when it cannot answer. */
export async function listedGroupNames(dids: string[]): Promise<Map<string, string>> {
	const found = new Map<string, string>();
	// At most listPublic's own limit.
	const asked = [...new Set(dids)].slice(0, 100);
	if (asked.length === 0) return found;
	if (!directoryEnabled()) {
		console.info('[groups] no group named on event cards: GROUP_DIRECTORY is off');
		return found;
	}
	try {
		const db = env.DB;
		await ensureInit(db);
		for (const [did, profile] of await directoryProfiles(db, asked)) found.set(did, profile.name);
	} catch (e) {
		console.warn(
			`[groups] the groups list could not name groups: ${e instanceof Error ? e.name : typeof e}`
		);
	}
	return found;
}
