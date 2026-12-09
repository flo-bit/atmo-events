// What this site knows of a group. There is no table of groups: a group is an account at the group
// host, findable by its declaration in the index, and described by its meta space, read here
// through a link, with a person's own access, or, for a public group, as anyone. A copy of its
// profile is cached for visitors, in a table of its own.
import { groupsKV } from './kv';
import { env, waitUntil } from 'cloudflare:workers';
import type { ActorIdentifier } from '@atcute/lexicons';
import type { ResourceUri } from '@atcute/lexicons/syntax';
import type { OAuthSession } from '@atcute/oauth-node-client';
import { createActorResolver } from '@svelte-atproto/oauth/network';
import { fetchOtherServer, timeLimitedNetwork } from '#lib/spaces/server/other-servers.js';
import {
	didSpaceHosts,
	isSpaceAccessDenied,
	type SpaceHosts
} from '#lib/spaces/server/space-credential.js';
import { credentialSpaceReader } from '#lib/spaces/server/space-read.js';
import { isPictureCid } from '#lib/private-events/pictures.js';
import { ensureInit, getServerClient } from '#lib/contrail/index.js';
import {
	declarationUri,
	GROUP_ABOUT_COLLECTION,
	GROUP_ABOUT_RKEY,
	GROUP_CONFIG_COLLECTION,
	GROUP_CONFIG_RKEY,
	GROUP_DECLARATION_COLLECTION,
	GROUP_DECLARATION_RKEY,
	metaSpaceUri,
	SPACE_POLICY_COLLECTION,
	SPACE_POLICY_RKEY,
	type GroupJoinPolicy
} from '../ids';
import { groupJoinPolicy, groupWebsite } from '../fields';
import { groupHostUrl } from './enabled';
import { allowedHostOrigin } from './host-api';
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
import { isRecordNotFound, xrpc, type XrpcHandle } from './xrpc';

export interface ResolvedGroup {
	did: string;
	/** Null when the two-way check fails: an unverified handle is never shown. */
	handle: string | null;
	pds: string;
}

let resolver: ReturnType<typeof createActorResolver> | undefined;

export async function resolveGroup(actor: string): Promise<ResolvedGroup | null> {
	resolver ??= createActorResolver({ network: timeLimitedNetwork() });
	try {
		const { did, handle, pds } = await resolver.resolve(actor as ActorIdentifier);
		return { did, handle: handle === 'handle.invalid' ? null : handle, pds };
	} catch {
		return null;
	}
}

export function groupHostOrigin(): string | null {
	return groupHostUrl()?.origin ?? null;
}

type LinkSession = Pick<OAuthSession, 'getTokenInfo'>;

/** The host a link was approved at: the origin its token is for (`aud`), kept with the session, so
 *  read with no call to the host. Null when it is not a host this site asks. */
async function linkHost(session: LinkSession): Promise<string | null> {
	return allowedHostOrigin((await session.getTokenInfo(false)).aud);
}

/** Whether the host a link was approved at is still the group's host today: the PDS its DID
 *  document names, as a host this site asks. False once the group names another host, or its host
 *  is blocked; null when the stored session cannot say, which the link's own read tells apart. A
 *  link is used only while this holds, so it never acts at a host it was not approved at. */
export async function linkStillAtHost(
	session: LinkSession,
	group: Pick<ResolvedGroup, 'pds'>
): Promise<boolean | null> {
	const host = allowedHostOrigin(group.pds);
	if (host === null) return false;
	let approvedAt: string | null;
	try {
		approvedAt = await linkHost(session);
	} catch {
		return null;
	}
	return approvedAt === host;
}

/** A group's spaces as this site reads them through a link: their authority is the host the link
 *  was approved at, whatever the group's DID document says now, so a document changed since the
 *  link cannot send the link's reads elsewhere. Only the key that checks the host's answers comes
 *  from the document. */
export function linkSpaces(session: LinkSession): SpaceHosts {
	return {
		repoHost: async () => {
			const origin = await linkHost(session);
			if (!origin) throw new Error('the link was approved at a host this site does not ask');
			return origin;
		},
		kemKey: (did, fresh) => didSpaceHosts.kemKey(did, fresh)
	};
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

const HELD_KEY = 'groups:held-at-host';
const HELD_TTL_SECONDS = 600;
/** Accounts read at most, by listRepos pages of 1000; groups past them are not counted as there.
 *  GROUP_HOST_ACCOUNTS_READ sets it, rounded up to a whole page, up to HELD_ACCOUNTS_MAX. */
const HELD_ACCOUNTS = 10_000;
/** Each page is one subrequest, so 20 pages leave 30 of the 50 a Worker on the free plan may make
 *  in one request. At this many, of the longest DIDs taken, the cached list stays well under KV's
 *  25 MB for one value, and the database takes it in a few parts (see declared). */
const HELD_ACCOUNTS_MAX = 20_000;
/** What is taken as a DID: the syntax, and no longer than this, so the list's size is known. */
const HELD_DID = /^did:[a-z]+:[a-zA-Z0-9._:%-]*[a-zA-Z0-9._-]$/;
const HELD_DID_MAX = 512;
/** For the whole read, every page in it: a host that hangs costs the list this wait, no more. */
const HELD_TIME_LIMIT_MS = 8_000;
/** KV's shortest expiry, and the least GROUP_HOST_RETRY_SECONDS can set. */
const HELD_FAILURE_TTL_SECONDS = 60;

/** An optional count setting: a whole number above zero, or else `fallback`. */
function countSetting(value: string | undefined, fallback: number): number {
	const raw = value?.trim() ?? '';
	const n = Number(raw);
	return /^\d+$/.test(raw) && Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

let heldReading: Promise<string[] | null> | null = null;
/** Counts the times the answer was forgotten here, so a read that began before is not cached. */
let heldForgotten = 0;

/** The DIDs this site's group host says it holds, at most HELD_ACCOUNTS of them, cached for
 *  ten minutes. Null when there is no host or it did not answer in time: then no account counts
 *  as one of its groups. A host that did not answer is remembered for a minute, or as long as
 *  GROUP_HOST_RETRY_SECONDS says, and reads at the same time share one, so a host that is down
 *  costs one wait, not one per page. */
export async function heldAtGroupHost(): Promise<string[] | null> {
	const origin = groupHostOrigin();
	if (!origin) return null;
	const cached = await groupsKV()
		?.get<{ origin: string; dids?: string[] }>(HELD_KEY, 'json')
		.catch(() => null);
	if (cached?.origin === origin) return cached.dids ?? null;
	if (!heldReading) {
		heldReading = readHeld(origin).finally(() => {
			heldReading = null;
		});
		// Other requests may wait on this read: kept going past the one that began it, which a Worker
		// would otherwise cut off once it answers, failing the read for every one of them.
		waitUntil(heldReading);
	}
	return heldReading;
}

/** After this site links a group, so the list counts it at once rather than once the cached
 *  answer expires. A read already under way is not cached, since it may have begun before
 *  the group was there. */
export async function forgetHeldAtGroupHost(): Promise<void> {
	heldForgotten++;
	heldReading = null;
	listed.clear();
	await groupsKV()
		?.delete(HELD_KEY)
		.catch((e) => {
			console.warn('[groups] what the group host holds could not be forgotten:', e);
		});
}

/** Stops before the next page once `signal` aborts. */
async function listHeld(origin: string, signal: AbortSignal): Promise<string[]> {
	const dids: string[] = [];
	let cursor: string | null = null;
	const accounts = countSetting(env.GROUP_HOST_ACCOUNTS_READ, HELD_ACCOUNTS);
	const pages = Math.ceil(Math.min(accounts, HELD_ACCOUNTS_MAX) / 1000);
	for (let page = 0; page < pages; page++) {
		signal.throwIfAborted();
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

async function readHeld(origin: string): Promise<string[] | null> {
	const kv = groupsKV();
	const forgotten = heldForgotten;
	const current = () => forgotten === heldForgotten;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stop = new AbortController();
	try {
		const late = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				const reason = new Error('listRepos had no answer in time');
				stop.abort(reason);
				reject(reason);
			}, HELD_TIME_LIMIT_MS);
		});
		const dids = await Promise.race([listHeld(origin, stop.signal), late]);
		if (current()) {
			await kv
				?.put(HELD_KEY, JSON.stringify({ origin, dids }), { expirationTtl: HELD_TTL_SECONDS })
				.catch((e) => console.warn('[groups] what the group host holds was not cached:', e));
		}
		return dids;
	} catch (e) {
		console.warn('[groups] the group host did not say which groups it holds:', e);
		if (current()) {
			await kv
				?.put(HELD_KEY, JSON.stringify({ origin }), {
					expirationTtl: Math.max(
						HELD_FAILURE_TTL_SECONDS,
						countSetting(env.GROUP_HOST_RETRY_SECONDS, HELD_FAILURE_TTL_SECONDS)
					)
				})
				.catch(() => {});
		}
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/** This site's group host and the accounts it holds, for the list: none held when it did not say. */
async function home(): Promise<GroupHome | null> {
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
const listed = new Map<string, { until: number; value: unknown }>();

/** `read`'s answer under `key`, for LISTED_TTL_MS from when it was read. A failed read is not kept. */
async function listedFor<T>(key: string, read: () => Promise<T>): Promise<T> {
	const kept = listed.get(key);
	if (kept && kept.until > Date.now()) return kept.value as T;
	const value = await read();
	listed.delete(key);
	listed.set(key, { until: Date.now() + LISTED_TTL_MS, value });
	while (listed.size > LISTED_MAX) listed.delete(listed.keys().next().value!);
	return value;
}

/** A page of the groups with an event coming, soonest first: see upcomingGroups. Read from the
 *  index's tables directly, in one query, at most once a minute per page. */
export async function listUpcomingGroups(cursor: string | null = null): Promise<UpcomingPage> {
	return listedFor(`upcoming:${cursor ?? ''}`, async () => {
		const [db, at] = await Promise.all([groupsDatabase(), home()]);
		return upcomingGroups(db, new Date().toISOString(), cursor, at);
	});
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

/** The groups' handles and cached names, read from the database with no network call. */
export async function readGroupLabels(dids: string[]): Promise<Map<string, GroupLabel>> {
	return groupLabels(await groupsDatabase(), dids);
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

/** The types the about record takes for its picture, each one a browser shows as an image and
 *  never runs. */
const GROUP_PICTURE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp'];
/** The about record's bound on its picture. */
export const GROUP_PICTURE_BYTES = 2_000_000;

/** The about record's `avatar`, a blob: its CID and type. */
function groupPicture(value: unknown): GroupPicture | null {
	const blob = value as { $type?: unknown; ref?: { $link?: unknown }; mimeType?: unknown } | null;
	if (!blob || typeof blob !== 'object' || blob.$type !== 'blob') return null;
	const cid = blob.ref?.$link;
	const type = blob.mimeType;
	if (!isPictureCid(cid) || typeof type !== 'string' || !GROUP_PICTURE_TYPES.includes(type)) {
		return null;
	}
	return { cid, type };
}

/** The about record requires `displayName`; a record without one reads as no profile. */
export function parseGroupProfile(value: unknown): GroupProfile | null {
	if (!value || typeof value !== 'object') return null;
	const raw = value as Record<string, unknown>;
	const name = typeof raw.displayName === 'string' ? raw.displayName.trim() : '';
	if (!name) return null;
	const description = typeof raw.description === 'string' ? raw.description.trim() : '';
	const website = groupWebsite(raw.website);
	const avatar = groupPicture(raw.avatar);
	return {
		name,
		description: description || null,
		...(website ? { website } : {}),
		...(avatar ? { avatar } : {})
	};
}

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

/** Read as the group itself, through a session someone linked, for that person's page. A group
 *  host serves a space's records only to a space credential: the session asks the host for a
 *  delegation token for the meta space, the host, as the space's authority, exchanges it for a
 *  credential, and each record comes back with a MAC. All three reads share the one credential. A
 *  session whose member may no longer read the space throws `SpaceAccessDenied`. */
export async function readLinkedMeta(
	handle: XrpcHandle,
	groupDid: string,
	hosts: SpaceHosts
): Promise<LinkedMeta> {
	const reader = credentialSpaceReader({ handle }, hosts);
	const space = metaSpaceUri(groupDid);
	const read = (collection: string, rkey: string) =>
		reader.get({ space, repo: groupDid, collection, rkey });
	const [about, config, policy] = await Promise.all([
		read(GROUP_ABOUT_COLLECTION, GROUP_ABOUT_RKEY),
		read(GROUP_CONFIG_COLLECTION, GROUP_CONFIG_RKEY),
		read(SPACE_POLICY_COLLECTION, SPACE_POLICY_RKEY)
	]);
	const joinPolicy = config?.value.joinPolicy;
	return {
		...groupMetaOf(about?.value ?? null, policy?.value ?? null),
		joinPolicy: joinPolicy === undefined ? 'approval' : groupJoinPolicy(joinPolicy)
	};
}

/** A read as anyone goes only to the group's own repo, at `origin`, the host its DID document
 *  names, as already checked. Only the key that checks the host's answers comes from the document. */
function publicSpaces(groupDid: string, origin: string): SpaceHosts {
	return {
		repoHost: async (did) => {
			if (did !== groupDid) throw new Error(`a read as anyone reads only ${groupDid}`);
			return origin;
		},
		kemKey: (did, fresh) => didSpaceHosts.kemKey(did, fresh)
	};
}

/** Read as anyone, with no person and no link: the meta space's about record and its policy, with
 *  a space credential the group's host, as the space's authority, gives anyone for a space anyone
 *  may read (`authorizeSpaceSync` with no delegation token). Each record comes back with its MAC,
 *  checked as every read is. `closed` when the host says no one may read it so, as for a private
 *  group, or that the space is deleted. Anything else throws, and says neither: a refusal of this
 *  site, or a group whose host switched it off. */
export async function readPublicMeta(
	groupDid: string,
	origin: string
): Promise<GroupMeta | 'closed'> {
	const reader = credentialSpaceReader(null, publicSpaces(groupDid, origin));
	const space = metaSpaceUri(groupDid);
	const read = (collection: string, rkey: string) =>
		reader.get({ space, repo: groupDid, collection, rkey });
	try {
		const [about, policy] = await Promise.all([
			read(GROUP_ABOUT_COLLECTION, GROUP_ABOUT_RKEY),
			read(SPACE_POLICY_COLLECTION, SPACE_POLICY_RKEY)
		]);
		return groupMetaOf(about?.value ?? null, policy?.value ?? null);
	} catch (e) {
		if (closedToAnyone(e)) return 'closed';
		throw e;
	}
}

/** The host's refusal of a read as anyone that says the space is not open to all, or is deleted. */
const closedToAnyone = (e: unknown) =>
	isSpaceAccessDenied(e) && /(SpaceNotFound|SpaceDeleted)$/.test(e.reason);

/** The blob `cid` in the group's meta space, read as anyone as `readPublicMeta` reads, at most
 *  GROUP_PICTURE_BYTES of it: null when the host says it is not there, or it is larger. `closed` as
 *  for `readPublicMeta`, and anything else throws. Whether `cid` is the group's picture is the
 *  caller's to check, and so is its type. */
export async function readPublicPicture(
	groupDid: string,
	origin: string,
	cid: string
): Promise<Uint8Array<ArrayBuffer> | null | 'closed'> {
	const reader = credentialSpaceReader(null, publicSpaces(groupDid, origin));
	try {
		return await reader.blob(
			{ space: metaSpaceUri(groupDid), repo: groupDid, cid },
			GROUP_PICTURE_BYTES
		);
	} catch (e) {
		if (closedToAnyone(e)) return 'closed';
		throw e;
	}
}

/** From the meta space's about record and its published policy, either missing. */
export function groupMetaOf(
	about: Record<string, unknown> | null,
	policy: Record<string, unknown> | null
): GroupMeta {
	const publicRead = (policy?.policy as { publicRead?: unknown } | undefined)?.publicRead;
	return { profile: parseGroupProfile(about), public: publicRead === true };
}

/** Whether the group's public repo holds its declaration, which may not be indexed yet. */
export async function repoHasDeclaration(handle: XrpcHandle, groupDid: string): Promise<boolean> {
	try {
		await xrpc(handle, 'com.atproto.repo.getRecord', {
			query: {
				repo: groupDid,
				collection: GROUP_DECLARATION_COLLECTION,
				rkey: GROUP_DECLARATION_RKEY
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
			console.error(`[groups] the index did not take ${uri}`);
		}
	} catch (e) {
		console.error(`[groups] could not tell the index about ${uri}:`, e);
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
	} catch (e) {
		console.warn(`[groups] ${groupDid}: the index could not be asked for the declaration:`, e);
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
		console.warn('[groups] the cached profiles could not be read:', e);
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
