// Signing in as a group: an OAuth session on the group's account, approved at its group host by
// someone who holds a role there, and kept under the person here who started it. The sign-in
// library's delegated sessions do it (./link-client.ts sets that client up): it starts and
// finishes the approval, keeps each session under its person, and revokes what is not kept.
// Here is what the pages are told of how an approval went, and the names the group code calls.
import { env } from 'cloudflare:workers';
import { getRequestEvent } from '$app/server';
import type { Did, OAuthSession } from '@svelte-atproto/oauth/server';
import { getAuth } from '#lib/atproto/server/oauth.js';
import { guardedSession } from '#lib/spaces/server/other-servers.js';
import { groupsEnabled } from './enabled';
import { forgetHeldAtGroupHost } from './group';
import { groupsKV } from './kv';
import type { LinkRejection } from './link-client';
import { groupAbilities } from '../scopes';
import { clearRoleDropNote } from './role-note';
import type { XrpcHandle } from './xrpc';

export { GROUP_SESSION_SCOPE } from './link-client';

/** Only for a deployed site, with a public address and a key: the client the library uses without
 *  them, in development, has not been tried at a group host. One client serves every group host:
 *  it finds each group's host from the group's DID. */
export function groupSignInAvailable(): boolean {
	return Boolean(env.OAUTH_PUBLIC_URL && env.CLIENT_ASSERTION_KEY && groupsKV() && groupsEnabled());
}

const delegated = () => getAuth().delegated;

/** The library keeps, reads and removes a link for the person signed in on this request, and takes
 *  no other owner. So the person named here must be that one: for anyone else it would answer with
 *  the signed-in person's links. */
function onlyTheirOwn(personDid: string): void {
	if (getRequestEvent().locals.did !== personDid) {
		throw new Error('a group link is read only for the person signed in');
	}
}

/** Where the person goes once the host has approved, besides the group's page: a fixed set, named
 *  in the sign-in state this site keeps, never an address from the request. `post`: the form for a
 *  new event as the group. */
export const LINK_DESTINATIONS = ['post'] as const;
export type LinkDestination = (typeof LINK_DESTINATIONS)[number];

export function linkDestination(value: unknown): LinkDestination | undefined {
	return LINK_DESTINATIONS.find((known) => known === value);
}

/** Where to send the browser. The host signs in whoever approves, at their own PDS, and
 *  turns them away unless they hold a role in the group. The group is the request's
 *  `login_hint`, which the client takes from the account it signs in as; the host offers
 *  that group to approve. Nothing names the person to the host. Throws when it can't be started. */
export async function startGroupLink(
	groupDid: string,
	personDid: string,
	then?: LinkDestination
): Promise<URL> {
	onlyTheirOwn(personDid);
	const destination = linkDestination(then);
	const { url } = await delegated().start({
		account: groupDid,
		...(destination ? { state: { then: destination } } : {})
	});
	return new URL(url);
}

export type GroupLinkResult =
	| {
			ok: true;
			groupDid: string;
			/** Where the link was started to go, with whether the approval lets atmo post events as
			 *  the group, public or members-only, as the form for a new one asks. */
			then?: LinkDestination;
			canPost?: boolean;
			/** The approval lets atmo neither post events as the group nor turn members-only events
			 *  on, so it was revoked and never stored, and the person has no link to the group. */
			dropped?: boolean;
			/** The approval lets atmo neither post events as the group nor turn members-only events
			 *  on, so it was revoked, and the link the person already had to the group is kept as it
			 *  was. */
			kept?: boolean;
	  }
	| {
			ok: false;
			groupDid: string | null;
			/** The group approved at the host instead of the one asked for. */
			approvedAs?: string;
			/** Only when the person signed in now is the one who started it. */
			then?: LinkDestination;
			/** `expired`: the sign-in state had ended, so it took too long, or it came back to another
			 *  browser than the one it was started in. `unreachable`: the group host gave no answer, or
			 *  the link could not be stored. `other-account`: someone else than the one who started it
			 *  finished it, or the host names another member than them as the one who approved it.
			 *  `no-approver`: the host did not say who approved it. `signed-out`: nobody was signed
			 *  in to finish it. Otherwise the host turned it down. */
			cause?: 'expired' | 'unreachable' | 'other-account' | 'no-approver' | 'signed-out';
			reason: string;
	  };

/** Approved afresh, so an earlier drop for the person's role is no longer news, nor a public post
 *  refused for it: this approval's own result says whether it can post. And a group just made at
 *  the host is in its list at once. None undoes the approval when it fails: a note left behind
 *  only makes a later page say it again, or keeps public posting off until the next approval. */
async function approvedAfresh(groupDid: string, personDid: string): Promise<void> {
	await forgetHeldAtGroupHost().catch((e) => {
		console.warn(`[groups] the list of groups held at the host could not be forgotten:`, e);
	});
	await clearRoleDropNote(groupDid, personDid).catch((e) => {
		console.warn(`[groups] ${groupDid}: the note of a dropped link could not be cleared:`, e);
	});
	await clearPostRefused(groupDid, personDid).catch((e) => {
		console.warn(`[groups] ${groupDid}: the note of a refused post could not be cleared:`, e);
	});
}

/** Finishes an approval the group's host sent back, for the request it came back on. Only the
 *  person who started it finishes it, in the browser they started it in; a new approval is kept
 *  only when ./link-client.ts keeps it, and is revoked otherwise, with a link the person already
 *  holds left as it was. */
export async function finishGroupLink(params: URLSearchParams): Promise<GroupLinkResult> {
	const result = await delegated().finish(params);
	const destination = linkDestination((result.state as { then?: unknown } | undefined)?.then);
	const then = destination ? { then: destination } : {};
	if (result.ok) {
		await approvedAfresh(result.account, result.owner);
		// Kept, so it may post events, public or members-only, or turn members-only events on
		// (./link-client.ts): the form for a new event is only for one that may post.
		const can = groupAbilities(result.scope.join(' '), result.account);
		return { ok: true, groupDid: result.account, ...then, canPost: can.post || can.membersOnly };
	}

	const groupDid = result.account ?? null;
	const refused = (reason: string, more: Partial<GroupLinkResult & { ok: false }> = {}) => ({
		ok: false as const,
		groupDid,
		...then,
		...more,
		reason
	});
	switch (result.reason) {
		case 'invalid_state':
			return refused('unknown or expired state, or another browser', { cause: 'expired' });
		case 'signed_out':
			return refused('finished by nobody', { cause: 'signed-out' });
		case 'owner_mismatch':
			return refused('finished by someone else than who started it', { cause: 'other-account' });
		case 'unavailable':
			return refused('no answer from the host, or the link could not be stored', {
				cause: 'unreachable'
			});
		case 'account_mismatch':
			return refused(`${result.authorized} was authorized, not ${groupDid}`, {
				approvedAs: result.authorized
			});
		case 'rejected': {
			const rejection = result.rejection as LinkRejection | undefined;
			if (rejection === 'other-member') {
				return refused('approved at the host by another member', { cause: 'other-account' });
			}
			if (rejection === 'no-member') {
				return refused('the host did not say which member approved', { cause: 'no-approver' });
			}
			if (rejection === 'cannot-post' && groupDid && result.owner) {
				await approvedAfresh(groupDid, result.owner);
				// A link that can't be read is taken as none: the page then says what to do next.
				const kept = await delegated()
					.has(groupDid as Did)
					.catch((e) => {
						console.warn(`[groups] ${groupDid}: whether a link is held could not be read:`, e);
						return false;
					});
				return {
					ok: true,
					groupDid,
					...then,
					canPost: false,
					...(kept ? { kept: true } : { dropped: true })
				};
			}
			return refused('the approval was not kept');
		}
		// The host's own answer, such as the person declining.
		default:
			return refused(result.code ? `${result.reason}: ${result.code}` : result.reason);
	}
}

/** Whether the person holds a link to the group that is still good to try: one store read. Also
 *  where a new link can't be made (`groupSignInAvailable`), so one made before still shows and
 *  comes off. */
export async function hasGroupSession(groupDid: string, personDid: string): Promise<boolean> {
	if (!groupsEnabled()) return false;
	onlyTheirOwn(personDid);
	return delegated().has(groupDid as Did);
}

/** The person's session as the group, or null when they hold none that can be used. Not refreshed
 *  here: the session refreshes its own token on first use, so a grant that has ended shows there. */
export async function groupSession(
	groupDid: string,
	personDid: string
): Promise<OAuthSession | null> {
	if (!groupSignInAvailable()) return null;
	onlyTheirOwn(personDid);
	const restored = await delegated().restore(groupDid as Did, { refresh: false });
	return restored?.session ?? null;
}

/** Sends as the group, with one log line per write, never the token. Like any stored session used
 *  on someone's behalf: a time limit on each request, and a redirect comes back as the 3xx it is,
 *  so a host cannot send a read anywhere else. */
export function groupHandle(session: OAuthSession, personDid: string): XrpcHandle {
	const send = guardedSession(session);
	return async (pathname, init) => {
		const res = await send(pathname, init);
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
	onlyTheirOwn(personDid);
	return delegated().list();
}

/** Forgotten here, then revoked at the group's host when it answers. Throws when the link could
 *  not be removed here. */
export async function unlinkGroup(groupDid: string, personDid: string): Promise<void> {
	onlyTheirOwn(personDid);
	await delegated().revoke(groupDid as Did);
	await clearPostRefused(groupDid, personDid).catch((e) => {
		console.warn(`[groups] ${groupDid}: the note of a refused post could not be cleared:`, e);
	});
}

// A link whose public post the host refused for the person's role, which the token does not show:
// its granted scope stays what it was at approval. Kept in `groupsKV()` beside the person's other
// notes. It lasts as long as an unused link's session, and is not renewed: once it ends, posting
// is offered again, and a refusal notes it again.
const POST_REFUSED_PREFIX = 'group:post-refused:';
const POST_REFUSED_TTL_SECONDS = 90 * 86_400;

// A DID holds no `/`.
const postRefusedKey = (personDid: string, groupDid: string) =>
	`${POST_REFUSED_PREFIX}${personDid}/${groupDid}`;

/** The host refused a public post through the person's link for their role: the link stops
 *  offering public posting until it is approved again. */
export async function notePostRefused(groupDid: string, personDid: string): Promise<void> {
	await groupsKV().put(postRefusedKey(personDid, groupDid), '1', {
		expirationTtl: POST_REFUSED_TTL_SECONDS
	});
}

export async function postRefused(groupDid: string, personDid: string): Promise<boolean> {
	return (await groupsKV().get(postRefusedKey(personDid, groupDid), 'text')) !== null;
}

async function clearPostRefused(groupDid: string, personDid: string): Promise<void> {
	await groupsKV().delete(postRefusedKey(personDid, groupDid));
}
