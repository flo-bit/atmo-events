// The groups list. By default, the groups with an event coming, soonest first, a page at a time
// and at most 15 of one server's on a page, then each server with its counts, leading to that
// server's own list of every group it has. A search finds declared groups by handle, or by name
// where this site has cached it, across all servers or within one. Names come from the cached
// group profiles; a group without one shows the handle the index holds for it. All of it is read
// from the database, with no call to another server but for a linked group the database knows
// nothing of. A signed-in person's linked groups lead the list, for them alone.
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { groupPicturePath } from '../ids';
import { ACTOR_GROUPS_NSID, holdsConfirmedGroups, holdsRpc } from '../scopes';
import { serverOrigin, type GroupLabel } from './declared';
import {
	listDeclaredGroups,
	listGroupServers,
	groupHostOrigin,
	heldAtGroupHost,
	listUpcomingGroups,
	readGroupLabels,
	resolveGroup
} from './group';
import { ACTOR_GROUPS_MAX, groups, hostBlocked } from './groups';
import { within } from './limits';
import { linkedGroups } from './sign-in';
import { errorKind, hostLacksMethod } from './xrpc';

export interface UpcomingEntry {
	did: string;
	name: string;
	handle: string | null;
	/** Where its picture is served, as cached with its name; left out when it has none. */
	avatar?: string;
	next: { title: string; startsAt: string };
}

/** Where a group's picture is served, by the CID cached for it, if any. */
const pictureOf = (did: string, cid: string | undefined) =>
	cid ? { avatar: groupPicturePath(did, cid) } : {};

export interface ServerEntry {
	/** Its origin, which names its own list. */
	server: string;
	/** What the list calls it. */
	host: string;
	groups: number;
	upcoming: number;
}

export interface UpcomingPage {
	groups: UpcomingEntry[];
	/** For the next page; null on the last. */
	cursor: string | null;
	/** On the first page: every server with declared groups. */
	servers: ServerEntry[];
	/** On the first page: the servers could not be read. */
	serversUnavailable: boolean;
	/** The index did not answer. */
	unavailable: boolean;
}

/** One page of the groups with an event coming; on the first, the servers too. */
export async function browseUpcoming(
	cursor: string | null = null,
	{ servers: withServers = true }: { servers?: boolean } = {}
): Promise<UpcomingPage> {
	const [page, servers] = await Promise.all([
		listUpcomingGroups(cursor).catch((e) => {
			console.error(`[groups] the groups with events coming could not be read: ${errorKind(e)}`);
			return null;
		}),
		cursor || !withServers
			? []
			: listGroupServers().catch((e) => {
					console.error(`[groups] the group servers could not be read: ${errorKind(e)}`);
					return null;
				})
	]);
	return {
		groups: (page?.groups ?? []).map(({ did, name, handle, avatar, next }) => ({
			did,
			name: name ?? handle ?? did,
			handle,
			...pictureOf(did, avatar),
			next: { title: next.title, startsAt: next.startsAt }
		})),
		cursor: page?.cursor ?? null,
		servers: (servers ?? []).flatMap(({ server, groups, upcoming }) => {
			// A server the list could not link to its own page is left out.
			const origin = serverOrigin(server);
			return origin ? [{ server: origin, host: new URL(origin).host, groups, upcoming }] : [];
		}),
		serversUnavailable: servers === null,
		unavailable: page === null
	};
}

/** The servers with declared groups, each with its counts, for the page that lists groups by host;
 *  `unavailable` when they could not be read. */
export async function browseServers(): Promise<{ servers: ServerEntry[]; unavailable: boolean }> {
	const servers = await listGroupServers().catch((e) => {
		console.error(`[groups] the group servers could not be read: ${errorKind(e)}`);
		return null;
	});
	return {
		servers: (servers ?? []).flatMap(({ server, groups, upcoming }) => {
			const origin = serverOrigin(server);
			return origin ? [{ server: origin, host: new URL(origin).host, groups, upcoming }] : [];
		}),
		unavailable: servers === null
	};
}

export interface BrowseEntry {
	did: string;
	name: string;
	handle: string | null;
	description: string | null;
	/** Where its picture is served, as cached with its name; left out when it has none. */
	avatar?: string;
}

export interface DeclaredPage {
	groups: BrowseEntry[];
	/** For the next page; null on the last. */
	cursor: string | null;
	/** The index did not answer. */
	unavailable: boolean;
}

/** One page of declared groups, newest first: one server's with `server`, those a search finds
 *  with `q`, or both. */
export async function browseDeclared({
	cursor = null,
	server = null,
	q = null
}: {
	cursor?: string | null;
	server?: string | null;
	q?: string | null;
}): Promise<DeclaredPage> {
	let page: Awaited<ReturnType<typeof listDeclaredGroups>>;
	try {
		// This site's group host's own list holds only the accounts it holds, of those that name it.
		page = await listDeclaredGroups({ cursor, server, q });
	} catch (e) {
		console.error(`[groups] the declaration index did not answer: ${errorKind(e)}`);
		return { groups: [], cursor: null, unavailable: true };
	}
	const labels = await readGroupLabels(page.dids).catch((e) => {
		console.error(`[groups] the groups could not be named from the database: ${errorKind(e)}`);
		return new Map<string, never>();
	});
	return {
		groups: page.dids.map((did) => {
			const label = labels.get(did);
			const handle = label?.handle ?? null;
			return {
				did,
				name: label?.name ?? handle ?? did,
				handle,
				description: label?.description ?? null,
				...pictureOf(did, label?.avatar)
			};
		}),
		cursor: page.cursor,
		unavailable: false
	};
}

/** The groups the person has linked, from this site's own record of their links, private and
 *  unlisted ones too, for that person only. Named from the database; a group it has neither a
 *  name nor a handle for, as an unlisted one may be, is worth one lookup. Null when the links
 *  could not be listed. */
export async function browseLinked(personDid: string): Promise<BrowseEntry[] | null> {
	const dids = await linkedGroups(personDid).catch((e) => {
		console.error(`[groups] the linked groups could not be listed: ${errorKind(e)}`);
		return null;
	});
	if (dids === null) return null;
	if (dids.length === 0) return [];
	const labels = await readGroupLabels(dids).catch((e) => {
		console.error(
			`[groups] the linked groups could not be named from the database: ${errorKind(e)}`
		);
		return new Map<string, never>();
	});
	return Promise.all(
		dids.map(async (did) => {
			const label = labels.get(did);
			const handle =
				label?.handle ?? (label?.name ? null : ((await resolveGroup(did))?.handle ?? null));
			return {
				did,
				name: label?.name ?? handle ?? did,
				handle,
				description: label?.description ?? null,
				...pictureOf(did, label?.avatar)
			};
		})
	);
}

export interface OwnGroup {
	did: string;
	name: string;
	/** Null for a group known here only by its DID. */
	handle: string | null;
	/** Where its picture is served, as cached for it; left out when it has none. */
	avatar?: string;
}

/** How long "Your groups" waits on both lists together; a list not in by then is left out. */
export const YOUR_GROUPS_LIMIT_MS = 8_000;
/** Groups read from the person's own list of members spaces, at most. */
const CONFIRMED_GROUPS_MAX = 300;

interface ActorGroup {
	did: string;
	handle: string;
	/** Only when the person may read the group's meta space. */
	displayName: string | null;
}

/** The groups the person is in at the group host at `origin`, by that host's own
 *  `org.atgrp.internal.getActorGroups`: the spec has no way to list them. `cutOff` when the host
 *  had more than was read, so a group missing from the list may still be one they are in. */
async function actorGroups(
	caller: CallerSession,
	origin: string
): Promise<{ groups: ActorGroup[]; cutOff: boolean }> {
	const { groups: listed, cutOff } = await groups()
		.person(caller)
		.getGroups(origin, { max: ACTOR_GROUPS_MAX });
	return {
		groups: listed.map(({ did, handle, displayName }) => ({
			did,
			handle,
			displayName: displayName?.trim() || null
		})),
		cutOff
	};
}

/** `reading`'s answer, or null when it fails or is not in by `deadline`. */
function inTime<T>(reading: Promise<T>, deadline: number, what: string): Promise<T | null> {
	const read = reading.catch((e) => {
		// A host with no list has none to give, which is no failure.
		if (!hostLacksMethod(e)) {
			console.warn(`[groups] ${what} unread for Your groups: ${errorKind(e)}`);
		}
		return null;
	});
	return within(read, deadline - Date.now(), () => {
		console.info(`[groups] ${what} too slow for Your groups`);
		return null;
	});
}

/** The groups whose members spaces the person's own PDS lists them as having written in: their
 *  confirmations, by the spec's own `listSpaces`, at any host. It goes on listing a space once the
 *  confirmation in it is deleted, so a group here may be one they left. */
async function confirmedGroups(caller: CallerSession): Promise<string[]> {
	const { groups: confirmed } = await groups()
		.person(caller)
		.listConfirmedGroups({ max: CONFIRMED_GROUPS_MAX });
	return confirmed.filter((did) => did !== caller.did);
}

/** "Your groups", from two lists: the preferred group host's own (`getActorGroups`), when one is
 *  set, and the groups the person's own PDS lists them as confirmed in, at any host but a blocked
 *  one. Each group once, named as the host shows it to a member, else as cached here, else by its
 *  DID. A group at another host they never confirmed in shows once they do. A list that fails, or
 *  is not in within YOUR_GROUPS_LIMIT_MS, leaves out only what it alone would show. Null when the
 *  sign-in can ask for neither list; `unavailable` when one was asked for and none came, which the
 *  page says. */
export async function yourGroups(
	caller: CallerSession
): Promise<OwnGroup[] | 'unavailable' | null> {
	const preferred = groupHostOrigin();
	const canList = preferred !== null && holdsRpc(caller.scope, ACTOR_GROUPS_NSID);
	// Their PDS refuses the listing to a sign-in without it, so one granted before is not asked.
	const canConfirm = holdsConfirmedGroups(caller.scope);
	if (!canList && !canConfirm) return null;
	const deadline = Date.now() + YOUR_GROUPS_LIMIT_MS;
	const [here, confirmed, held] = await Promise.all([
		canList && preferred
			? inTime(actorGroups(caller, preferred), deadline, "the preferred host's list")
			: null,
		canConfirm ? inTime(confirmedGroups(caller), deadline, 'the confirmed groups') : null,
		// Which of the groups they confirmed in are at the preferred host, whose whole list then
		// speaks for them: one it leaves out is one they left.
		canList && canConfirm ? inTime(heldAtGroupHost(), deadline, 'the groups the host holds') : null
	]);
	if (here === null && confirmed === null) return 'unavailable';

	const byDid = new Map<string, OwnGroup>();
	for (const { did, handle, displayName } of here?.groups ?? []) {
		if (!byDid.has(did)) byDid.set(did, { did, name: displayName ?? handle, handle });
	}
	const spoken = here && !here.cutOff ? new Set(held ?? []) : new Set<string>();
	const unlisted = [...new Set(confirmed ?? [])].filter(
		(did) => !byDid.has(did) && !spoken.has(did)
	);
	// Each with the picture cached for it, and those the host's list does not name named as cached.
	const shown = [...byDid.keys(), ...unlisted];
	const labels: Map<string, GroupLabel> =
		shown.length > 0 ? await readGroupLabels(shown).catch(() => new Map()) : new Map();
	for (const did of unlisted) {
		const label = labels.get(did);
		// At a blocked host, as the index last resolved it. One the index never resolved is shown:
		// learning its host would take a lookup.
		if (hostBlocked(label?.pds)) continue;
		const handle = label?.handle ?? null;
		byDid.set(did, { did, name: label?.name ?? handle ?? did, handle });
	}
	for (const group of byDid.values()) {
		Object.assign(group, pictureOf(group.did, labels.get(group.did)?.avatar));
	}
	return [...byDid.values()];
}
