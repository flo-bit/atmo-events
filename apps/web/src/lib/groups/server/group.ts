// What this site knows of a group. There is no table of groups: a group is an account at the group
// host, findable by its declaration in the index, and described by its meta space, which only
// someone who linked it reads here. A copy of its profile is cached for visitors, in a table of
// its own.
import { env } from 'cloudflare:workers';
import type { ActorIdentifier } from '@atcute/lexicons';
import type { ResourceUri } from '@atcute/lexicons/syntax';
import { createActorResolver } from '@svelte-atproto/oauth/network';
import { timeLimitedNetwork } from '#lib/spaces/server/other-servers.js';
import { didSpaceHosts, type SpaceHosts } from '#lib/spaces/server/space-credential.js';
import { credentialSpaceReader } from '#lib/spaces/server/space-read.js';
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
import {
	cachedProfiles,
	cacheProfile,
	ensureGroupSchema,
	groupLabels,
	type GroupLabel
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

/** This site changes only groups whose PDS is its own group host. */
export function atGroupHost(group: Pick<ResolvedGroup, 'pds'>): boolean {
	const origin = groupHostOrigin();
	if (origin === null) return false;
	try {
		return new URL(group.pds).origin === origin;
	} catch {
		return false;
	}
}

/** A group's spaces as this site reads them through a link: their authority is the configured
 *  group host, whatever the group's DID document says now, so a document changed since the link
 *  cannot send the link's reads elsewhere. Only the key that checks the host's answers comes from
 *  the document. */
export const groupHostSpaces: SpaceHosts = {
	repoHost: async () => {
		const origin = groupHostOrigin();
		if (!origin) throw new Error('no group host is set');
		return origin;
	},
	kemKey: (did, fresh) => didSpaceHosts.kemKey(did, fresh)
};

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

/** The groups' handles and cached names, read from the database with no network call. */
export async function readGroupLabels(dids: string[]): Promise<Map<string, GroupLabel>> {
	return groupLabels(await groupsDatabase(), dids);
}

export interface GroupProfile {
	name: string;
	description: string | null;
	/** Its website, only an http(s) URL; left out when it has none, or one that is not. */
	website?: string;
}

/** The about record requires `displayName`; a record without one reads as no profile. */
export function parseGroupProfile(value: unknown): GroupProfile | null {
	if (!value || typeof value !== 'object') return null;
	const raw = value as Record<string, unknown>;
	const name = typeof raw.displayName === 'string' ? raw.displayName.trim() : '';
	if (!name) return null;
	const description = typeof raw.description === 'string' ? raw.description.trim() : '';
	const website = groupWebsite(raw.website);
	return { name, description: description || null, ...(website ? { website } : {}) };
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
	hosts: SpaceHosts = groupHostSpaces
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
// group, and what search finds it by. Written only from a read as the group, and only while it is
// public. Kept in the database, so a list reads every group's in one query.

export interface CachedGroupProfile extends GroupProfile {
	handle: string | null;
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
