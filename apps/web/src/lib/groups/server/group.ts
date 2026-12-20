// What this site knows of a group. There is no table of groups: a group is an account at the group
// host, findable by its declaration in the index, and described by its meta space, read here
// through a link, with a person's own access, or, for a public group, as anyone. A copy of its
// profile is cached for visitors, in a table of its own.
import {
	metaOf,
	GroupsError,
	isGroupsError,
	isRefusal,
	type GroupMeta as HostedMeta
} from '@atmo-dev/groups';
import { ABOUT_COLLECTION, CONFIG_COLLECTION, SPACE_POLICY_COLLECTION } from '@atmo-dev/groups/ids';
import { createSpaceRepo } from '@atmo-dev/groups/space';
import { groupReader } from './group-reader';
import { directoryIndex, groupIndex, indexedMeta } from './projection';
import { env } from 'cloudflare:workers';
import type { ActorIdentifier } from '@atcute/lexicons';
import type { ResourceUri } from '@atcute/lexicons/syntax';
import type { OAuthSession } from '@atcute/oauth-node-client';
import { createActorResolver } from '@svelte-atproto/oauth/network';
import { fetchOtherServer } from '#lib/spaces/server/other-servers.js';
import { isPictureCid } from '#lib/private-events/pictures.js';
import { ensureInit, getServerClient } from '#lib/contrail/index.js';
import {
	declarationUri,
	DECLARATION_COLLECTION,
	metaSpaceUri,
	SELF_KEY,
	type GroupJoinPolicy
} from '../ids';
import { directoryEnabled, groupHostUrl } from './enabled';
import { groups, publicNamesNetwork } from './groups';
import {
	cachedProfiles,
	cacheProfile,
	DECLARED_PAGE,
	ensureGroupSchema,
	groupLabels,
	groupServers,
	SERVERS_SHOWN,
	upcomingGroups,
	type GroupHome,
	type GroupLabel,
	type GroupServer,
	type UpcomingPage
} from './declared';
import { ttlCache } from './limits';
import { errorKind, isRecordNotFound, xrpc, type XrpcHandle } from './xrpc';

export interface ResolvedGroup {
	did: string;
	/** Null when the two-way check fails: an unverified handle is never shown. */
	handle: string | null;
	pds: string;
}

let resolver: ReturnType<typeof createActorResolver> | undefined;

/** Any visitor can name an actor here, so its lookups go only to public names
 *  (`publicNamesNetwork`): a group is never at a did:web or a handle at a private address. */
export async function resolveGroup(actor: string): Promise<ResolvedGroup | null> {
	return (await lookUpGroup(actor)).group;
}

/** Names of the identity resolver's errors that say the account is not there, or is not one that
 *  can be: asking again would say the same. */
const NOT_THERE = new Set([
	'DocumentNotFoundError',
	'DidNotFoundError',
	'UnsupportedDidMethodError',
	'ImproperDidError',
	'InvalidResolvedHandleError',
	'AmbiguousHandleError'
]);

/** Whether a failed lookup could succeed on another try: the network or a server failed, as
 *  against the account being missing or malformed. Anything unrecognised counts as a failure. */
function lookupFailed(e: unknown): boolean {
	for (let at: unknown = e, depth = 0; at instanceof Error && depth < 4; depth++) {
		if (NOT_THERE.has(at.name)) return false;
		if (at.name === 'ActorResolutionError' && !(at.cause instanceof Error)) return false;
		at = at.cause;
	}
	return true;
}

/** `resolveGroup`, saying apart an account that is not found from a lookup that failed. */
export async function lookUpGroup(
	actor: string
): Promise<{ group: ResolvedGroup | null; failed: boolean }> {
	resolver ??= createActorResolver({ network: publicNamesNetwork() });
	try {
		const { did, handle, pds } = await resolver.resolve(actor as ActorIdentifier);
		return {
			group: { did, handle: handle === 'handle.invalid' ? null : handle, pds },
			failed: false
		};
	} catch (e) {
		return { group: null, failed: lookupFailed(e) };
	}
}

export function groupHostOrigin(): string | null {
	return groupHostUrl()?.origin ?? null;
}

type LinkSession = Pick<OAuthSession, 'getTokenInfo'>;

/** The host a link was approved at: the origin its token is for (`aud`), kept with the session, so
 *  read with no call to the host. Null when it is not a host this site asks. */
export async function linkHost(session: LinkSession): Promise<string | null> {
	return groups().allowedOrigin((await session.getTokenInfo(false)).aud);
}

/** Whether the host a link was approved at is still the group's host today: the PDS its DID
 *  document names, as a host this site asks. False once the group names another host, or its host
 *  is blocked; null when the stored session cannot say, which the link's own read tells apart. A
 *  link is used only while this holds, so it never acts at a host it was not approved at. */
export async function linkStillAtHost(
	session: LinkSession,
	group: Pick<ResolvedGroup, 'pds'>
): Promise<boolean | null> {
	const host = groups().allowedOrigin(group.pds);
	if (host === null) return false;
	let approvedAt: string | null;
	try {
		approvedAt = await linkHost(session);
	} catch {
		return null;
	}
	return approvedAt === host;
}

/** The index alone answers, so a declaration moderation hid stays hidden. Throws when the
 *  index cannot say, so "could not ask" never reads as "not declared". */
export async function isDeclared(groupDid: string): Promise<boolean> {
	const res = await getServerClient(env.DB).get('rsvp.atmo.declaration.getRecord', {
		params: { uri: declarationUri(groupDid) as ResourceUri }
	});
	if (res.ok) return true;
	if (res.status === 404 || res.data.error === 'RecordNotFound') return false;
	throw new Error(`the declaration index answered ${res.status} ${res.data.error ?? ''}`.trim());
}

/** The index's tables and the groups' own, made when first needed. */
async function groupsDatabase(): Promise<D1Database> {
	await ensureInit(env.DB);
	await ensureGroupSchema(env.DB);
	return env.DB;
}

// Which accounts this site's own group host holds. A DID document can name any server as its PDS,
// so an account can name this site's group host without being held there: the list asks the host
// itself, by `com.atproto.sync.listRepos`, and counts as its groups only the accounts it lists. For
// any other server nothing short of asking it would tell, and a server is whatever accounts name
// it: their groups are shown as naming that server, which is all the list can know of them.

/** listRepos pages of 1000 read at most; groups past them are not counted as there. Each page is
 *  one subrequest of the 50 a Worker on the free plan may make in one request. */
const HELD_PAGES = 10;
/** What is taken as a DID: the syntax, and no longer than this, so the list's size is known. */
const HELD_DID = /^did:[a-z]+:[a-zA-Z0-9._:%-]*[a-zA-Z0-9._-]$/;
const HELD_DID_MAX = 512;
/** Read again every five minutes by each Worker isolate for itself, as atmo.garden reads its
 *  host's groups; reads at the same time in one isolate share one, and one that failed is not
 *  kept. */
const held = ttlCache<Promise<string[]>>(5 * 60_000, 4);

/** An optional count setting: a whole number above zero, or else `fallback`. */
function countSetting(value: string | undefined, fallback: number): number {
	const raw = value?.trim() ?? '';
	const n = Number(raw);
	return /^\d+$/.test(raw) && Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

/** The DIDs this site's group host says it holds. Null when there is no host or it did not
 *  answer: then no account counts as one of its groups. */
export async function heldAtGroupHost(): Promise<string[] | null> {
	const origin = groupHostOrigin();
	if (!origin) return null;
	let reading = held.get(origin);
	if (!reading) {
		const read = listHeld(origin);
		read.catch(() => held.get(origin) === read && held.delete(origin));
		held.set(origin, read);
		reading = read;
	}
	return reading.catch((e) => {
		console.warn(`[groups] the group host did not say which groups it holds: ${errorKind(e)}`);
		return null;
	});
}

/** After this site links a group, so this isolate's lists count it at once. */
export function forgetHeldAtGroupHost(): void {
	held.clear();
	listed.clear();
}

async function listHeld(origin: string): Promise<string[]> {
	const dids: string[] = [];
	let cursor: string | null = null;
	for (let page = 0; page < HELD_PAGES; page++) {
		const url = new URL('/xrpc/com.atproto.sync.listRepos', origin);
		url.searchParams.set('limit', '1000');
		if (cursor) url.searchParams.set('cursor', cursor);
		const res = await fetchOtherServer(url, { method: 'GET' });
		if (!res.ok) throw new Error(`listRepos answered ${res.status}`);
		const body = (await res.json()) as {
			repos?: { did?: unknown; active?: unknown }[];
			cursor?: unknown;
		};
		for (const repo of body.repos ?? []) {
			const { did } = repo;
			if (typeof did !== 'string' || did.length > HELD_DID_MAX || !HELD_DID.test(did)) continue;
			if (repo.active !== false) dids.push(did);
		}
		const next = typeof body.cursor === 'string' && body.cursor ? body.cursor : null;
		if (!next || next === cursor) break;
		cursor = next;
	}
	return dids;
}

/** This site's group host and the accounts it holds, for the list: none held when it did not say. */
export async function home(): Promise<GroupHome | null> {
	const origin = groupHostOrigin();
	return origin ? { origin, held: (await heldAtGroupHost()) ?? [] } : null;
}

// Each list's query looks at every declaration, and anyone can declare, so what it found is kept in
// this isolate for a minute and every view in that minute is served from it, signed in or not. A
// page after the first carries the first page's time in its cursor, so everyone paging on in that
// minute asks for the same pages. Kept per isolate: KV would charge a write for each page.
const LISTED_TTL_MS = 60_000;
/** Pages and server lists kept at most; the oldest goes first. */
const LISTED_MAX = 32;
const listed = ttlCache<unknown>(LISTED_TTL_MS, LISTED_MAX);

/** `read`'s answer under `key`, for LISTED_TTL_MS from when it was read. A failed read is not kept. */
async function listedFor<T>(key: string, read: () => Promise<T>): Promise<T> {
	const kept = listed.get(key);
	if (kept !== undefined) return kept as T;
	const value = await read();
	listed.set(key, value);
	return value;
}

/** A page of the groups with an event coming, soonest first: see upcomingGroups. Read from the
 *  index's tables directly, in one query, at most once a minute per page. */
export async function listUpcomingGroups(cursor: string | null = null): Promise<UpcomingPage> {
	const page = await listedFor(`upcoming:${cursor ?? ''}`, async () => {
		const [db, at] = await Promise.all([groupsDatabase(), home()]);
		return upcomingGroups(db, new Date().toISOString(), cursor, at);
	});
	if (!directoryEnabled()) return page;
	// Cache placement, never directory visibility or a stale public name.
	const labels = await readGroupLabels(page.groups.map(({ did }) => did));
	return {
		...page,
		groups: page.groups.map((row) => {
			const label = labels.get(row.did);
			return { ...row, name: label?.name ?? null, avatar: label?.avatar };
		})
	};
}

/** The servers with declared groups, with how many each has and how many of those have an event
 *  coming. One query, at most once a minute. */
export async function listGroupServers(): Promise<GroupServer[]> {
	const shown = countSetting(env.GROUP_SERVERS_SHOWN, SERVERS_SHOWN);
	return listedFor(`servers:${shown}`, async () => {
		const [db, at] = await Promise.all([groupsDatabase(), home()]);
		return groupServers(db, new Date().toISOString(), shown, at);
	});
}

/** For `server`'s own list: this site's group host and the accounts it holds, or null for any
 *  other server, whose list is as its accounts name it. */
export async function homeFor(server: string | null): Promise<GroupHome | null> {
	return server !== null && server === groupHostOrigin() ? home() : null;
}

export interface DeclaredGroupsPage {
	dids: string[];
	/** For the next page; null on the last. */
	cursor: string | null;
}

/** One page of declared groups, newest first, the index's own order: one server's with `server`,
 *  those a search finds with `q`, or both. No `actor`, which would backfill that repo on demand,
 *  and no `profiles`, which contrail refetches on every call for an account without a Bluesky
 *  profile, as a group is. */
export async function listDeclaredGroups({
	cursor = null,
	server = null,
	q = null
}: {
	cursor?: string | null;
	server?: string | null;
	q?: string | null;
} = {}): Promise<DeclaredGroupsPage> {
	const res = await getServerClient(env.DB).get('rsvp.atmo.declaration.listDeclared', {
		params: {
			limit: DECLARED_PAGE,
			...(cursor ? { cursor } : {}),
			...(server ? { server } : {}),
			...(q ? { q } : {})
		}
	});
	if (!res.ok) throw new Error(`the declaration index answered ${res.status}`);
	return {
		dids: res.data.records.map((record) => record.did),
		cursor: res.data.cursor || null
	};
}

/** Current public names only when the directory is on. Keep handle-only
 * labels if the directory is unavailable, never legacy profile data. */
export async function readGroupLabels(dids: string[]): Promise<Map<string, GroupLabel>> {
	const db = await groupsDatabase();
	const labels = await groupLabels(db, dids);
	if (directoryEnabled()) {
		const { directoryProfiles } = await import('./directory');
		const profiles = await directoryProfiles(db, dids);
		for (const [did, label] of labels) {
			const profile = profiles.get(did);
			label.name = profile?.name ?? null;
			label.description = profile?.description ?? null;
			label.join = profile?.joinPolicy ?? null;
			// The picture route still requires an independent public citation.
			if (label.avatar !== profile?.avatar?.cid) delete label.avatar;
		}
	}
	return labels;
}

export interface GroupPicture {
	cid: string;
	/** As the about record gives it, one of GROUP_PICTURE_TYPES. */
	type: string;
}

export interface GroupProfile {
	name: string;
	description: string | null;
	/** Its website, only an http(s) URL; left out when it has none, or one that is not. */
	website?: string;
	/** Its picture; left out when it has none, or one this site would not serve. */
	avatar?: GroupPicture;
}

/** The about record's bound on its picture. */
export const GROUP_PICTURE_BYTES = 2_000_000;

export interface GroupMeta {
	profile: GroupProfile | null;
	/** `publicRead` in the meta space's policy; a missing record reads as private. */
	public: boolean;
}

export interface LinkedMeta extends GroupMeta {
	/** From its config: null for one this site does not know; approval, as the host takes it, for
	 *  none. */
	joinPolicy: GroupJoinPolicy | null;
}

/** A group's meta space as @atmo-dev/groups read it, as this site shows it: no profile without a
 *  name, which the about record requires; a picture only when its CID is one this site serves. */
export function shownMeta(meta: HostedMeta): GroupMeta {
	const { name, description, website, avatar } = meta;
	return {
		profile:
			name === null
				? null
				: {
						name,
						description: description ?? null,
						...(website ? { website } : {}),
						...(avatar && isPictureCid(avatar.cid)
							? { avatar: { cid: avatar.cid, type: avatar.mimeType } }
							: {})
					},
		public: meta.publicRead
	};
}

/** Read as the group itself, through a session someone linked, for that person's page: the
 *  group's own records in its meta space, which its host gives its own session with no space
 *  credential. The session sends to the host the link was approved at, whatever the group's DID
 *  document says now; `origin` is that host, which the package asks for and this read never
 *  looks anything up by. A session whose member may no longer read the space throws a refusal. */
export async function readLinkedMeta(
	handle: XrpcHandle,
	groupDid: string,
	origin: string
): Promise<LinkedMeta> {
	if (!groups().allowedOrigin(origin))
		throw new GroupsError('not-a-group-host', 'Blocked group host');
	const repo = createSpaceRepo({ did: groupDid, handle }, { context: 'group-session' });
	const read = async (collection: string) =>
		(await repo.get(metaSpaceUri(groupDid), collection, SELF_KEY))?.value;
	const [about, config, policy] = await Promise.all([
		read(ABOUT_COLLECTION),
		read(CONFIG_COLLECTION),
		read(SPACE_POLICY_COLLECTION)
	]);
	const meta = metaOf(groupDid, about, config, policy);
	return { ...shownMeta(meta), joinPolicy: meta.joinPolicy };
}

/** Read as anyone, with no person and no link: the meta space's about record and its policy, with
 *  a space credential the group's host, as the space's authority, gives anyone for a space anyone
 *  may read (`authorizeSpaceSync` with no delegation token), at `origin`, the host the group's DID
 *  document names, as already checked. Each record comes back with its MAC, checked as every read
 *  is. `closed` when the host says no one may read it so, as for a private group, or that the
 *  space is deleted. Anything else throws, and says neither: a refusal of this site, or a group
 *  whose host switched it off. */
export async function readPublicMeta(
	groupDid: string,
	origin: string
): Promise<GroupMeta | 'closed'> {
	const index = groupIndex(origin);
	const meta = await indexedMeta(index, groupDid);
	if (meta !== null) return shownMeta(meta);
	// The index gives anyone the same refusal whatever the reason, so as not to say which spaces
	// exist. The host is asked for its own, since a copy is dropped for a closed group alone.
	try {
		await groupReader(null, { did: groupDid, origin }).get({
			space: metaSpaceUri(groupDid),
			repo: groupDid,
			collection: SPACE_POLICY_COLLECTION,
			rkey: SELF_KEY
		});
	} catch (e) {
		if (closedToAnyone(e)) return 'closed';
		throw e;
	}
	throw new GroupsError('unavailable', 'The host and the index disagree on a public read');
}

/** The host's refusal of a read as anyone that says the space is not open to all, or is deleted. */
const closedToAnyone = (e: unknown) =>
	isRefusal(e, 'space-not-found') || isRefusal(e, 'space-deleted');

/** The blob `cid` in the group's meta space, read as anyone as `readPublicMeta` reads and checked
 *  against its CID, at most GROUP_PICTURE_BYTES of it: null when the host says it is not there, or
 *  it is larger. `closed` as for `readPublicMeta`, and anything else throws. Whether `cid` is the
 *  group's picture is the caller's to check, and so is its type. */
export async function readPublicPicture(
	groupDid: string,
	origin: string,
	cid: string
): Promise<Uint8Array<ArrayBuffer> | null | 'closed'> {
	try {
		return await groupReader(null, { did: groupDid, origin }).blob(
			{ space: metaSpaceUri(groupDid), repo: groupDid, cid },
			GROUP_PICTURE_BYTES
		);
	} catch (e) {
		if (closedToAnyone(e)) return 'closed';
		if (isGroupsError(e, 'too-large')) return null;
		throw e;
	}
}

/** Whether the group's public repo holds its declaration, which may not be indexed yet. */
export async function repoHasDeclaration(handle: XrpcHandle, groupDid: string): Promise<boolean> {
	try {
		await xrpc(handle, 'com.atproto.repo.getRecord', {
			query: {
				repo: groupDid,
				collection: DECLARATION_COLLECTION,
				rkey: SELF_KEY
			}
		});
		return true;
	} catch (e) {
		if (isRecordNotFound(e)) return false;
		throw e;
	}
}

/** Logged, not thrown: the write landed, and the index also learns of it from Jetstream. */
export async function notifyIndex(uri: string): Promise<void> {
	try {
		const res = await getServerClient(env.DB).post('rsvp.atmo.notifyOfUpdate', {
			input: { uris: [uri as ResourceUri] }
		});
		if (!res.ok || res.data.errors?.length) {
			console.error('[groups] the index did not take a record');
		}
	} catch (e) {
		console.error(`[groups] could not tell the index about a record: ${errorKind(e)}`);
	}
}

/** A group host writes a public group's declaration itself, when the group is made and each time
 *  the meta space's policy is set while it is public, and deletes it when the meta space turns
 *  private. The index hears of either only through a relay that carries the host. So when someone
 *  who linked the group reads its repo, `inRepo`, and the index says otherwise, the index is told
 *  to read the record again, which adds or removes it. Logged, not thrown: the page shows the same
 *  without it. */
export async function syncDeclarationIndex(groupDid: string, inRepo: boolean): Promise<void> {
	try {
		if ((await isDeclared(groupDid)) === inRepo) return;
		await notifyIndex(declarationUri(groupDid));
		if (!inRepo && directoryEnabled()) {
			await directoryIndex([]).unlistPublic({ group: groupDid });
		}
	} catch (e) {
		console.warn(`[groups] the index could not be asked for the declaration: ${errorKind(e)}`);
	}
}

// The cached group profile: what a visitor who cannot read the meta space is shown of a declared
// group, and what search finds it by. Written only from a read of the meta space at the group's
// host, and only while it is public. Kept in the database, so a list reads every group's in one
// query.

export interface CachedGroupProfile extends GroupProfile {
	handle: string | null;
	/** When it was last read at the group's host, in ms; left out for one kept before that was. */
	checkedAt?: number;
}

/** None, rather than a failed page, when the database does not answer. */
export async function readCachedProfiles(dids: string[]): Promise<Map<string, CachedGroupProfile>> {
	if (dids.length === 0) return new Map();
	try {
		return await cachedProfiles(await groupsDatabase(), dids);
	} catch (e) {
		console.warn(`[groups] the cached profiles could not be read: ${errorKind(e)}`);
		return new Map();
	}
}

/** A private group's cached profile is removed, so its name never reaches a visitor. Every page
 *  view by someone who reads the group lands here, so a profile the same as the cached one writes
 *  nothing. */
export async function storeCachedProfile(
	group: Pick<ResolvedGroup, 'did' | 'handle'>,
	meta: GroupMeta
): Promise<void> {
	const profile = meta.public && meta.profile ? { ...meta.profile, handle: group.handle } : null;
	await cacheProfile(await groupsDatabase(), group.did, profile);
}
