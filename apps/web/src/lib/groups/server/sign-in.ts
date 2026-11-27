// Signing in as a group: an OAuth session on the group's account, approved at its group
// host by someone who holds a role there, and kept under the person here who started it.
// The host signs in whoever approves, so it is kept only when the member the host names as
// approving is that person, not another account they can also sign in as. It is a second
// client beside the library's, with its own client_id, so its sessions are never ones a
// `did` cookie restores and its sign-in state never reaches the library's callback, which
// would finish any state in its store and sign the browser in as the group.
import { env } from 'cloudflare:workers';
import {
	OAuthCallbackError,
	OAuthClient,
	OAuthResponseError,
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
import { groupAbilities, GROUP_CALENDAR_SET_SCOPE, GROUP_META_READ_SCOPE } from '../scopes';
import { groupsEnabled } from './enabled';
import { forgetHeldAtGroupHost } from './group';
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
/** The notes beside a link end with an unused link's session. A refused post's note is
 *  not renewed: once it ends, posting is offered again, and a refusal notes it again. */
const NOTE_TTL = { expirationTtl: SESSION_TTL_SECONDS };
/** A link whose public post the host refused for the person's role, which a refresh of the token
 *  would not show: its granted scope stays what it was at approval. */
const POST_REFUSED_PREFIX = 'group:post-refused:';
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

/** `lock` names the client's own request lock. `watch`, given the client's own fetch, returns the
 *  one the client uses instead. */
function buildClient(
	lock: string,
	sessions: Store<Did, StoredSession>,
	watch?: (send: typeof fetch) => typeof fetch
): OAuthClient {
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
		fetch: watch ? watch(network.fetch as typeof fetch) : (network.fetch as typeof fetch),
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

/** The member the group host names as the one who approved, read from its answer to the
 *  approval's code. bluesky-social/group-host adds `member`, that member's DID, to its token
 *  answer, its own field, not OAuth's; the OAuth client keeps only OAuth's fields, so it is read
 *  off the answer as it passes. Undefined when the host names no one. */
function approvingMember() {
	const seen: { member?: string } = {};
	const watch =
		(send: typeof fetch): typeof fetch =>
		async (input, init) => {
			const request = new Request(input, init);
			const code =
				request.method === 'POST' &&
				new URLSearchParams(await request.clone().text()).get('grant_type') ===
					'authorization_code';
			const response = await send(request);
			if (code && response.ok) {
				const answer: unknown = await response
					.clone()
					.json()
					.catch(() => null);
				const member = (answer as { member?: unknown } | null)?.member;
				if (typeof member === 'string') seen.member = member;
			}
			return response;
		};
	return { seen, watch };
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

/** Where the person goes once the host has approved, besides the group's page: a fixed set, named
 *  in the sign-in state this site keeps, never an address from the request. `post`: the form for a
 *  new event as the group. */
export const LINK_DESTINATIONS = ['post'] as const;
export type LinkDestination = (typeof LINK_DESTINATIONS)[number];

export function linkDestination(value: unknown): LinkDestination | undefined {
	return LINK_DESTINATIONS.find((known) => known === value);
}

interface LinkState {
	groupDid: string;
	by: string;
	then?: LinkDestination;
}

function linkState(value: unknown): LinkState | null {
	if (!value || typeof value !== 'object') return null;
	const { groupDid, by, then } = value as Record<string, unknown>;
	if (typeof groupDid !== 'string' || !groupDid.startsWith('did:')) return null;
	if (typeof by !== 'string' || !by.startsWith('did:')) return null;
	const destination = linkDestination(then);
	return { groupDid, by, ...(destination ? { then: destination } : {}) };
}

/** Where to send the browser. The host signs in whoever approves, at their own PDS, and
 *  turns them away unless they hold a role in the group. The group is the request's
 *  `login_hint`, which the client takes from the account it signs in as; the host offers
 *  that group to approve. Nothing names the person to the host. */
export async function startGroupLink(
	groupDid: string,
	personDid: string,
	then?: LinkDestination
): Promise<URL> {
	const destination = linkDestination(then);
	const { url } = await clientFor(personDid).authorize({
		target: { type: 'account', identifier: groupDid as Did },
		scope: GROUP_SESSION_SCOPE,
		state: {
			groupDid,
			by: personDid,
			...(destination ? { then: destination } : {})
		} satisfies LinkState
	});
	return url;
}

export type GroupLinkResult =
	| {
			ok: true;
			groupDid: string;
			/** Where the link was started to go, with whether the approval lets atmo post events as
			 *  the group, as the form for a new one asks. */
			then?: LinkDestination;
			canPost?: boolean;
			/** Asked for to post, the approval let atmo do nothing for the group, so it was revoked
			 *  and never stored, and the person has no link to the group. */
			dropped?: boolean;
			/** The approval doesn't let atmo post events as the group, so it was revoked, and the
			 *  link the person already had to the group is kept as it was. */
			kept?: boolean;
	  }
	| {
			ok: false;
			groupDid: string | null;
			/** The group approved at the host instead of the one asked for. */
			approvedAs?: string;
			/** Only when the person signed in now is the one who started it. */
			then?: LinkDestination;
			/** `expired`: the sign-in state had ended, so it took too long. `unreachable`: the group
			 *  host gave no answer. `other-account`: someone else than the one who started it finished it,
			 *  or the host names another member than them as the one who approved it.
			 *  `signed-out`: nobody was signed in to finish it. Otherwise the host turned it down. */
			cause?: 'expired' | 'unreachable' | 'other-account' | 'signed-out';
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
	if (!stateId || !link) {
		return { ok: false, groupDid: null, cause: 'expired', reason: 'unknown or expired state' };
	}

	if (signedInDid !== link.by) {
		// Single use, as the client's own callback would make it.
		await states.delete(stateId);
		return {
			ok: false,
			groupDid: link.groupDid,
			cause: signedInDid ? 'other-account' : 'signed-out',
			reason: `started by ${link.by}, finished by ${signedInDid ?? 'nobody'}`
		};
	}

	// The new approval is finished in a client of its own that holds sessions in memory only, and
	// is stored under the person only once it is the group asked for and, asked for to post, can
	// post. Until then the link the person already has, to this group or any other, is not touched.
	const { held, store: approval } = memorySessions();
	const approver = approvingMember();
	const client = buildClient(`${link.by}:approval`, approval, approver.watch);
	const then = link.then ? { then: link.then } : {};
	let session: OAuthSession;
	try {
		({ session } = await client.callback(params));
	} catch (e) {
		// The host's own answer, such as the person declining, comes as one of these. A server
		// error at the token step is no answer: the host could not be reached as it should.
		const answered =
			e instanceof OAuthCallbackError || (e instanceof OAuthResponseError && e.status < 500);
		return {
			ok: false,
			groupDid: link.groupDid,
			...then,
			...(answered ? {} : { cause: 'unreachable' as const }),
			reason: e instanceof Error ? e.message : 'failed'
		};
	}
	if (session.did !== link.groupDid) {
		await revokeApproval(client, session.did);
		return {
			ok: false,
			groupDid: link.groupDid,
			approvedAs: session.did,
			...then,
			reason: `${session.did} was authorized, not ${link.groupDid}`
		};
	}
	// Approved at the host as another member than the person signed in here, it would let this
	// account post for the group with that member's role: revoked, and nothing changes here. A host
	// that names no member can't be held to this.
	const member = approver.seen.member;
	if (member && member !== link.by) {
		await revokeApproval(client, link.groupDid);
		return {
			ok: false,
			groupDid: link.groupDid,
			...then,
			cause: 'other-account',
			reason: `approved at the host by ${member}, not ${link.by}`
		};
	}
	await env.OAUTH_SESSIONS.delete(postRefusedKey(link.by, link.groupDid));
	// A group just made at the host is in its list at once.
	await forgetHeldAtGroupHost();
	if (link.then) {
		// As granted at the approval, capped at the person's roles.
		const scope = await session.getTokenInfo(false).then(
			(token) => token.scope,
			() => null
		);
		// A link that can't post (or can't be told to) is of no use, and would stay approved for
		// less once an admin lets the person's role post: they approve afresh instead. Only the new
		// grant is revoked; a link the person already has stays as it is, since it may still post.
		if (scope === null || !groupAbilities(scope).post) {
			await revokeApproval(client, link.groupDid);
			// A link that can't be read is taken as none: the page then says what to do next.
			const kept = await hasGroupSession(link.groupDid, link.by).catch((e) => {
				console.warn(
					`[groups] ${link.groupDid}: whether ${link.by} holds a link could not be read:`,
					e
				);
				return false;
			});
			return {
				ok: true,
				groupDid: link.groupDid,
				then: link.then,
				canPost: false,
				...(kept ? { kept: true } : { dropped: true })
			};
		}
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
			...then,
			cause: 'unreachable',
			reason: e instanceof Error ? e.message : 'failed'
		};
	}
	// Revoked only once the new link is stored.
	if (replaced) await revokeReplaced(link.groupDid, link.by, replaced);
	if (!link.then) return { ok: true, groupDid: link.groupDid };
	return { ok: true, groupDid: link.groupDid, then: link.then, canPost: true };
}

const postRefusedKey = (personDid: string, groupDid: string) =>
	`${POST_REFUSED_PREFIX}${personDid}/${groupDid}`;

/** The host refused a public post through the person's link for their role: the link stops
 *  offering posting until it is linked again. */
export async function notePostRefused(groupDid: string, personDid: string): Promise<void> {
	await env.OAUTH_SESSIONS?.put(postRefusedKey(personDid, groupDid), '1', NOTE_TTL);
}

export async function postRefused(groupDid: string, personDid: string): Promise<boolean> {
	return (await env.OAUTH_SESSIONS?.get(postRefusedKey(personDid, groupDid), 'text')) != null;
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
		await env.OAUTH_SESSIONS.delete(postRefusedKey(personDid, groupDid));
	}
}
