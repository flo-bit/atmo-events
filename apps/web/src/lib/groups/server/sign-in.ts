// Signing in as a group: an OAuth session on the group's account, approved at its group
// host by someone who holds a role there, and kept under the person here who started it.
// Those are meant to be the same person, but the host signs in whoever approves, so someone
// who can also sign in as another account could approve as that one. It is a second
// client beside the library's, with its own client_id, so its sessions are never ones a
// `did` cookie restores and its sign-in state never reaches the library's callback, which
// would finish any state in its store and sign the browser in as the group.
import { env } from 'cloudflare:workers';
import {
	OAuthClient,
	scope,
	type ClientAssertionPrivateJwk,
	type OAuthSession,
	type Store,
	type StoredSession,
	type StoredState
} from '@atcute/oauth-node-client';
import type { Did } from '@atcute/lexicons';
import { createActorResolver } from '@svelte-atproto/oauth/network';
import { oauthRequestLock } from '#lib/atproto/server/oauth.js';
import { oauthOrigin } from '#lib/atproto/server/origin.js';
import { timeLimitedNetwork } from '#lib/spaces/server/other-servers.js';
import { GROUP_CALENDAR_SET_SCOPE, GROUP_META_READ_SCOPE } from '../scopes';
import { groupsEnabled } from './enabled';
import { listKeys, prefixedKV } from './kv';
import type { XrpcHandle } from './xrpc';
import webManifest from '../../../../static/site.webmanifest?raw';

export const GROUP_CLIENT_METADATA_PATH = '/oauth/group/client-metadata.json';
export const GROUP_CALLBACK_PATH = '/oauth/group/callback';
/** The library's, which serves the same key. */
const JWKS_PATH = '/oauth/jwks.json';

/** How the group host shows this site when someone approves a link: by the name and the 192 px
 *  PNG icon the site's web manifest gives, so the two never differ. */
const manifest = JSON.parse(webManifest) as {
	name: string;
	icons: { src: string; sizes: string; type: string }[];
};
const LOGO_PATH = manifest.icons.find(
	(icon) => icon.sizes === '192x192' && icon.type === 'image/png' && icon.src.startsWith('/')
)?.src;

const SESSION_PREFIX = 'group:session:';
/** A group host keeps a confidential client's grant 90 days from its last refresh, and the session
 *  is stored again at each refresh: one unused that long is dead at the host too, and goes from
 *  here, so the group shows as not linked, to link again. */
const SESSION_TTL_SECONDS = 90 * 86_400;
const STATE_PREFIX = 'group:state:';
const STATE_TTL_SECONDS = 600;

/** The host narrows each scope to what the approving member's roles allow: of the calendar set,
 *  the parts they grant; the meta read whole, its own scope so that it survives for a member whose
 *  roles grant no writes; image uploads only beside a write it keeps. Every scope for one space
 *  names the same key, since the host's approval page cannot show one space as two rows. */
export const GROUP_SESSION_SCOPE = [
	'atproto',
	GROUP_META_READ_SCOPE,
	GROUP_CALENDAR_SET_SCOPE,
	scope.blob({ accept: ['image/*'] })
].join(' ');

/** A loopback client cannot have a second client_id, and only one group host is served. */
export function groupSignInAvailable(): boolean {
	return Boolean(
		env.OAUTH_PUBLIC_URL && env.CLIENT_ASSERTION_KEY && env.OAUTH_SESSIONS && groupsEnabled()
	);
}

// A DID holds no `/`.
const personPrefix = (personDid: string) => `${SESSION_PREFIX}${personDid}/`;
const sessionStore = (personDid: string) =>
	prefixedKV<Did, StoredSession>(env.OAUTH_SESSIONS, personPrefix(personDid), {
		ttl: SESSION_TTL_SECONDS
	});

// Per binding, so a test's fresh env gets fresh clients; per person, since each person's
// sessions are their own store. Kept per isolate for the metadata and DPoP nonce caches.
const clients = new WeakMap<KVNamespace, Map<string, OAuthClient>>();

/** `personDid` null is the client that serves the metadata, which holds no session. */
function clientFor(personDid: string | null): OAuthClient {
	const kv = env.OAUTH_SESSIONS;
	let byPerson = clients.get(kv);
	if (!byPerson) clients.set(kv, (byPerson = new Map()));
	const key = personDid ?? '';
	let client = byPerson.get(key);
	if (!client) {
		client = buildClient(key, sessionStore(key));
		byPerson.set(key, client);
	}
	return client;
}

/** `lock` names the client's own request lock. */
function buildClient(lock: string, sessions: Store<Did, StoredSession>): OAuthClient {
	// The library's origin, so a trailing slash in the setting is the same client.
	const origin = oauthOrigin(env.OAUTH_PUBLIC_URL);
	// Every call to the group host, its sign-in and the group's own session alike, with the same
	// time limit as other servers: a page waits on them.
	const network = timeLimitedNetwork();
	return new OAuthClient({
		metadata: {
			client_id: origin + GROUP_CLIENT_METADATA_PATH,
			redirect_uris: [origin + GROUP_CALLBACK_PATH],
			scope: GROUP_SESSION_SCOPE,
			jwks_uri: origin + JWKS_PATH,
			client_name: manifest.name,
			...(LOGO_PATH ? { logo_uri: origin + LOGO_PATH } : {})
		},
		keyset: [JSON.parse(env.CLIENT_ASSERTION_KEY) as ClientAssertionPrivateJwk],
		actorResolver: createActorResolver({ network }),
		fetch: network.fetch as typeof fetch,
		stores: {
			sessions,
			states: prefixedKV<string, StoredState>(env.OAUTH_SESSIONS, STATE_PREFIX, {
				ttl: STATE_TTL_SECONDS
			})
		},
		requestLock: (name, operation) => oauthRequestLock(`group:${lock}:${name}`, operation)
	});
}

/** Sessions held for one request only, never stored. */
function memorySessions(entries: [Did, StoredSession][] = []) {
	const held = new Map<Did, StoredSession>(entries);
	const store: Store<Did, StoredSession> = {
		get: (did) => held.get(did),
		set: (did, session) => void held.set(did, session),
		delete: (did) => void held.delete(did),
		clear: () => held.clear()
	};
	return { held, store };
}

/** Revokes a session a new link replaced in the store, so its grant does not stay live at the
 *  group's PDS until it expires. Through a client that holds that session alone, so the new one,
 *  stored under the same key, is left as it is. Logged, not thrown: the new link works either way. */
async function revokeReplaced(
	groupDid: string,
	personDid: string,
	replaced: StoredSession
): Promise<void> {
	const { store } = memorySessions([[groupDid as Did, replaced]]);
	try {
		await buildClient(`${personDid}:replaced`, store).revoke(groupDid as Did);
	} catch (e) {
		console.warn(`[groups] revoking ${personDid}'s replaced session for ${groupDid} failed:`, e);
	}
}

/** Revokes a new approval that is not kept, through the client that holds it alone. */
async function revokeApproval(client: OAuthClient, did: string): Promise<void> {
	try {
		await client.revoke(did as Did);
	} catch (e) {
		console.error(`[groups] revoking a session for ${did} failed:`, e);
	}
}

export function groupClientMetadata() {
	return clientFor(null).metadata;
}

interface LinkState {
	groupDid: string;
	by: string;
}

function linkState(value: unknown): LinkState | null {
	if (!value || typeof value !== 'object') return null;
	const { groupDid, by } = value as Record<string, unknown>;
	if (typeof groupDid !== 'string' || !groupDid.startsWith('did:')) return null;
	if (typeof by !== 'string' || !by.startsWith('did:')) return null;
	return { groupDid, by };
}

/** Where to send the browser. The host signs in whoever approves, at their own PDS, and
 *  turns them away unless they hold a role in the group. The group is the request's
 *  `login_hint`, which the client takes from the account it signs in as; the host offers
 *  that group to approve. Nothing names the person to the host. */
export async function startGroupLink(groupDid: string, personDid: string): Promise<URL> {
	const { url } = await clientFor(personDid).authorize({
		target: { type: 'account', identifier: groupDid as Did },
		scope: GROUP_SESSION_SCOPE,
		state: { groupDid, by: personDid } satisfies LinkState
	});
	return url;
}

export type GroupLinkResult =
	| { ok: true; groupDid: string }
	| {
			ok: false;
			groupDid: string | null;
			/** The group approved at the host instead of the one asked for. */
			approvedAs?: string;
			reason: string;
	  };

/** Only the person who started the link finishes it. The state is checked against who is
 *  signed in, not the browser, so any browser signed in as them can. */
export async function finishGroupLink(
	params: URLSearchParams,
	signedInDid: string | null
): Promise<GroupLinkResult> {
	const stateId = params.get('state');
	const states = prefixedKV<string, StoredState>(env.OAUTH_SESSIONS, STATE_PREFIX);
	const stored = stateId ? await states.get(stateId) : undefined;
	const link = linkState(stored?.userState);
	if (!stateId || !link) return { ok: false, groupDid: null, reason: 'unknown or expired state' };

	if (signedInDid !== link.by) {
		// Single use, as the client's own callback would make it.
		await states.delete(stateId);
		return {
			ok: false,
			groupDid: link.groupDid,
			reason: `started by ${link.by}, finished by ${signedInDid ?? 'nobody'}`
		};
	}

	// The new approval is finished in a client of its own that holds sessions in memory only, and
	// is stored under the person only once it is the group asked for. Until then the link the
	// person already has, to this group or any other, is not touched.
	const { held, store: approval } = memorySessions();
	const client = buildClient(`${link.by}:approval`, approval);
	let session: OAuthSession;
	try {
		({ session } = await client.callback(params));
	} catch (e) {
		return {
			ok: false,
			groupDid: link.groupDid,
			reason: e instanceof Error ? e.message : 'failed'
		};
	}
	if (session.did !== link.groupDid) {
		await revokeApproval(client, session.did);
		return {
			ok: false,
			groupDid: link.groupDid,
			approvedAs: session.did,
			reason: `${session.did} was authorized, not ${link.groupDid}`
		};
	}
	// Stored as the library stores a session, so its DPoP key and refresh carry on from here.
	const approved = held.get(link.groupDid as Did);
	const store = sessionStore(link.by);
	let replaced: StoredSession | undefined;
	try {
		if (!approved) throw new Error('the approved session was not held');
		replaced = await store.get(link.groupDid as Did);
		await store.set(link.groupDid as Did, approved);
	} catch (e) {
		await revokeApproval(client, link.groupDid);
		return {
			ok: false,
			groupDid: link.groupDid,
			reason: e instanceof Error ? e.message : 'failed'
		};
	}
	// Revoked only once the new link is stored.
	if (replaced) await revokeReplaced(link.groupDid, link.by, replaced);
	return { ok: true, groupDid: link.groupDid };
}

export async function hasGroupSession(groupDid: string, personDid: string): Promise<boolean> {
	if (!env.OAUTH_SESSIONS) return false;
	return (await env.OAUTH_SESSIONS.get(personPrefix(personDid) + groupDid, 'text')) !== null;
}

/** The person's session as the group, or null when they have not linked it. Not refreshed
 *  here: the session refreshes its own token on first use. */
export async function groupSession(
	groupDid: string,
	personDid: string
): Promise<OAuthSession | null> {
	if (!groupSignInAvailable() || !(await hasGroupSession(groupDid, personDid))) return null;
	return clientFor(personDid).restore(groupDid as Did, { refresh: false });
}

/** Sends as the group, with one log line per write, never the token. */
export function groupHandle(session: OAuthSession, personDid: string): XrpcHandle {
	return async (pathname, init) => {
		const res = await session.handle(pathname, init);
		if ((init.method ?? 'GET').toUpperCase() !== 'GET') {
			const nsid = pathname.replace(/^\/xrpc\//, '').split('?')[0];
			console.info(`[groups] ${session.did} ${nsid} for ${personDid}: ${res.status}`);
		}
		return res;
	};
}

/** The groups the person has linked, by DID, from this site's own record of their links. */
export async function linkedGroups(personDid: string): Promise<string[]> {
	if (!groupSignInAvailable()) return [];
	return (await listKeys(env.OAUTH_SESSIONS, personPrefix(personDid))).filter((did) =>
		did.startsWith('did:')
	);
}

/** Revoked at the group's PDS when it answers; forgotten here either way. */
export async function unlinkGroup(groupDid: string, personDid: string): Promise<void> {
	try {
		await clientFor(personDid).revoke(groupDid as Did);
	} catch (e) {
		console.warn(`[groups] revoking ${personDid}'s session for ${groupDid} failed:`, e);
	} finally {
		await env.OAUTH_SESSIONS.delete(personPrefix(personDid) + groupDid);
	}
}
