// Filter Contrail's directory by visible declarations and add each group's featured event.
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

export const GROUPS_PAGE = 24;

const EVENTS = recordsTableName('event');

export interface ListedGroup {
	did: string;
	name: string;
	description: string | null;
	avatar: string | null;
	join: 'open' | 'approval' | 'invite' | null;
	next?: { title: string; startsAt: string; onNow?: true };
	last?: { title: string; startsAt: string };
}

export interface ListedPage {
	groups: ListedGroup[];
	cursor: string | null;
}

// After a day, an ongoing event yields to upcoming events.
const ON_NOW_RANKED_MS = 24 * 60 * 60 * 1000;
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

// Rank upcoming and recent starts first, then long events ending soonest, then the latest past event.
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
	// Recheck moderation and declarations even when the same page was just requested.
	return readPage(query, cursor, host);
}

/** Event cards can still render without group names if the directory is unavailable. */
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
