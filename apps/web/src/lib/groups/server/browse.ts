// The groups list. By default, the groups with an event coming, soonest first, a page at a time
// and at most 15 of one server's on a page, then each server with its counts, leading to that
// server's own list of every group it has. A search finds declared groups by handle, or by name
// where this site has cached it, across all servers or within one. Names come from the cached
// group profiles; a group without one shows the handle the index holds for it. All of it is read
// from the database, with no call to another server but for a linked group the database knows
// nothing of. A signed-in person's linked groups lead the list, for them alone.
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { groupPicturePath, MEMBERS_SPACE_TYPE } from '../ids';
import { ACTOR_GROUPS_NSID, holdsConfirmedGroups, holdsRpc } from '../scopes';
import { requestedGroups } from './confirmation';
import { serverOrigin, type GroupLabel } from './declared';
import {
	listDeclaredGroups,
	listGroupServers,
	groupHostOrigin,
	listUpcomingGroups,
	readGroupLabels,
	resolveGroup
} from './group';
import { actorGroups, HostLacksMethod, hostLacks, type ActorGroup, type ActorGroups } from './host';
import { allowedHostOrigin } from './host-api';
import { linkedGroups } from './sign-in';
import { errorKind, xrpc } from './xrpc';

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
export async function browseUpcoming(cursor: string | null = null): Promise<UpcomingPage> {
	const [page, servers] = await Promise.all([
		listUpcomingGroups(cursor).catch((e) => {
			console.error('[groups] the groups with events coming could not be read:', e);
			return null;
		}),
		cursor
			? []
			: listGroupServers().catch((e) => {
					console.error('[groups] the group servers could not be read:', e);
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
		console.error('[groups] the declaration index did not answer:', e);
		return { groups: [], cursor: null, unavailable: true };
	}
	const labels = await readGroupLabels(page.dids).catch((e) => {
		console.error('[groups] the groups could not be named from the database:', e);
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
		console.error(`[groups] ${personDid}'s linked groups could not be listed:`, e);
		return null;
	});
	if (dids === null) return null;
	if (dids.length === 0) return [];
	const labels = await readGroupLabels(dids).catch((e) => {
		console.error('[groups] the linked groups could not be named from the database:', e);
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

export interface OwnGroups {
	groups: OwnGroup[];
	/** Listed at another host past the groups looked up, so never checked, and not shown. */
	notShown: number;
}

/** How long "Your groups" waits on every list together; a list not in by then is left out. */
export const YOUR_GROUPS_LIMIT_MS = 8_000;
/** Group hosts other than the preferred one asked for their list, at most. */
const OTHER_HOSTS_ASKED = 4;
/** Groups looked up to learn or check their hosts, at most, each time: each lookup is a request,
 *  and a Worker on the free plan may make 50 in one. A group on the preferred host's list needs
 *  none. */
const GROUPS_LOOKED_UP = 8;
/** Pages of the person's members spaces read, at most. */
const SPACE_PAGES = 3;
const SPACE_PAGE_LIMIT = 100;

/** `reading`'s answer, or null when it fails or is not in by `deadline`. */
async function within<T>(reading: Promise<T>, deadline: number, what: string): Promise<T | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<null>((resolve) => {
		timer = setTimeout(
			() => {
				console.info(`[groups] ${what} too slow for Your groups`);
				resolve(null);
			},
			Math.max(0, deadline - Date.now())
		);
	});
	try {
		return await Promise.race([
			reading.catch((e) => {
				if (!(e instanceof HostLacksMethod)) {
					console.warn(`[groups] ${what} unread for Your groups: ${errorKind(e)}`);
				}
				return null;
			}),
			late
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** The groups whose members spaces the person's own PDS lists them as having written in: their
 *  confirmations, by the spec's own `listSpaces`. It goes on listing a space once the
 *  confirmation in it is deleted, so a group here may be one they left. */
async function confirmedGroups(caller: CallerSession): Promise<string[]> {
	const dids: string[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < SPACE_PAGES; page++) {
		const found = await xrpc(caller.handle, 'com.atproto.space.listSpaces', {
			query: {
				spaceType: MEMBERS_SPACE_TYPE,
				limit: String(SPACE_PAGE_LIMIT),
				...(cursor ? { cursor } : {})
			}
		});
		const listed = Array.isArray(found.spaces) ? found.spaces : [];
		for (const entry of listed) {
			const space = (entry as { space?: unknown } | null)?.space;
			const match = typeof space === 'string' ? /^at:space\/([^/]+)\/([^/]+)\//.exec(space) : null;
			if (match && match[2] === MEMBERS_SPACE_TYPE && match[1] !== caller.did) dids.push(match[1]);
		}
		cursor = typeof found.cursor === 'string' && found.cursor ? found.cursor : undefined;
		if (!cursor || listed.length === 0) break;
	}
	return dids;
}

/** "Your groups", from every source this site has: the preferred group host's own list, when one
 *  is set; the groups the person's own PDS lists them as confirmed in; and the lists at up to
 *  OTHER_HOSTS_ASKED other hosts, learned from those groups, the ones they post for here, and
 *  their requests to join noted here. A host's list is its own `getActorGroups`, which a host
 *  remembered as lacking it is not asked for. Each group once, named as a host shows it to a
 *  member, else as cached here, else by its handle. A source that fails, or is not in within
 *  YOUR_GROUPS_LIMIT_MS, leaves out only what it alone would show. With them, how many groups
 *  other hosts listed that are left out for want of a lookup. Null when the sign-in can ask for no
 *  list; `unavailable` when a list was asked for and none came, which the page says. */
export async function yourGroups(caller: CallerSession): Promise<OwnGroups | 'unavailable' | null> {
	const canList = holdsRpc(caller.scope, ACTOR_GROUPS_NSID);
	// Their PDS refuses the listing to a sign-in without it, so one granted before is not asked.
	const canConfirm = holdsConfirmedGroups(caller.scope);
	if (!canList && !canConfirm) return null;
	const deadline = Date.now() + YOUR_GROUPS_LIMIT_MS;
	const preferred = groupHostOrigin();
	// A list cut off still shows the groups it holds.
	const hostList = (origin: string) =>
		within(actorGroups(caller, origin), deadline, `the list at ${origin}`);
	/** The hosts whose whole list came: each speaks for its own groups. */
	const whole = new Set<string>();
	const groupsOf = (origin: string, list: ActorGroups | null): ActorGroup[] | null => {
		if (list && !list.cutOff) whole.add(origin);
		return list && list.groups;
	};

	const [hereList, confirmed, linked, requested] = await Promise.all([
		preferred && canList ? hostList(preferred) : null,
		canConfirm ? within(confirmedGroups(caller), deadline, 'the confirmed groups') : null,
		within(linkedGroups(caller.did), deadline, 'the linked groups'),
		within(requestedGroups(caller.did), deadline, 'the requests to join')
	]);

	const here = preferred ? groupsOf(preferred, hereList) : null;

	// Each group's host, from its DID document, for the groups that may name another one: those not
	// on the preferred host's list, which speaks for its own, so however many they have there, those
	// elsewhere are still looked up. The groups they confirmed in first, then links, then requests.
	const listedHere = new Set((here ?? []).map(({ did }) => did));
	const learned = [
		...new Set([...(confirmed ?? []), ...(linked ?? []), ...(requested ?? [])])
	].filter((did) => !listedHere.has(did));
	const resolved =
		(await within(
			Promise.all(
				learned.slice(0, GROUPS_LOOKED_UP).map((did) => resolveGroup(did).catch(() => null))
			),
			deadline,
			"the groups' hosts"
		)) ?? [];
	const hostOf = new Map<string, string | null>();
	for (const group of resolved) if (group) hostOf.set(group.did, allowedHostOrigin(group.pds));
	const others = canList
		? [...new Set(hostOf.values())]
				.filter((origin): origin is string => origin !== null && origin !== preferred)
				.filter((origin) => !hostLacks(origin, ACTOR_GROUPS_NSID))
				.slice(0, OTHER_HOSTS_ASKED)
		: [];
	const elsewhere = (await Promise.all(others.map(hostList))).map((list, i) =>
		groupsOf(others[i], list)
	);

	// A host speaks only for its own groups: one it lists that names another host is left out, so
	// no host can name another's group for it.
	const listed = [
		...new Set(
			elsewhere.flatMap((list) => list ?? []).flatMap(({ did }) => (hostOf.has(did) ? [] : [did]))
		)
	];
	const unchecked = listed.slice(0, GROUPS_LOOKED_UP);
	const checked =
		(await within(
			Promise.all(unchecked.map((did) => resolveGroup(did).catch(() => null))),
			deadline,
			"the listed groups' hosts"
		)) ?? [];
	for (const group of checked) if (group) hostOf.set(group.did, allowedHostOrigin(group.pds));
	const own = (origin: string, list: ActorGroup[] | null) =>
		list && list.filter(({ did }) => hostOf.get(did) === origin);

	const lists = [here, ...elsewhere.map((list, i) => own(others[i], list))].filter(
		(list): list is ActorGroup[] => list !== null
	);
	if (lists.length === 0 && confirmed === null) {
		const asked = Boolean(preferred && canList) || canConfirm || others.length > 0;
		return asked ? 'unavailable' : null;
	}

	const groups = new Map<string, OwnGroup>();
	for (const { did, handle, displayName } of lists.flat()) {
		if (!groups.has(did)) groups.set(did, { did, name: displayName ?? handle, handle });
	}
	// Confirmed in, but on no list that came: at a host this site asks, as far as it can tell, and
	// not one whose whole list came without it. Their PDS still lists a members space once they
	// leave, with their confirmation gone from it, and once an admin removes them.
	const unlisted = (confirmed ?? []).filter((did) => {
		if (groups.has(did)) return false;
		const origin = hostOf.get(did);
		return origin !== null && !(origin !== undefined && whole.has(origin));
	});
	// Each with the picture cached for it, and those no list names named as cached.
	const shown = [...groups.keys(), ...unlisted];
	const labels: Map<string, GroupLabel> =
		shown.length > 0 ? await readGroupLabels(shown).catch(() => new Map()) : new Map();
	for (const did of unlisted) {
		const label = labels.get(did);
		const handle = label?.handle ?? resolved.find((group) => group?.did === did)?.handle ?? null;
		groups.set(did, { did, name: label?.name ?? handle ?? did, handle });
	}
	for (const group of groups.values()) {
		Object.assign(group, pictureOf(group.did, labels.get(group.did)?.avatar));
	}
	// Those past the lookups, but for any shown from another source. A host never asked, for want
	// of a lookup to learn it, is not counted: what it would list is not known.
	const notShown = listed.slice(GROUPS_LOOKED_UP).filter((did) => !groups.has(did)).length;
	return { groups: [...groups.values()], notShown };
}
