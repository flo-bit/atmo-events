import { error } from '@sveltejs/kit';
import { groupAccess } from '#lib/groups/permissions-asked.js';
import { holdsParticipate } from '#lib/groups/scopes.js';
import { browseLinked, browseServers, yourGroups } from '#lib/groups/server/browse.js';
import { listGroups } from '#lib/groups/server/groups-list.js';
import { searchTerm, serverOrigin } from '#lib/groups/server/declared.js';
import { errorKind } from '#lib/groups/server/xrpc.js';
import { requireGroupsEnabled } from '#lib/groups/server/enabled.js';
import { newGroupUrl } from '#lib/groups/server/host-api.js';
import { groupSignInAvailable } from '#lib/groups/server/sign-in.js';
import { callerSession } from '#lib/private-events/server/caller.js';
import { spacesServer } from '#lib/private-events/server/spaces-server.js';

const LINK_NOTICES = {
	'not-here': 'That isn’t a group at a group host atmo can use.',
	blocked: 'Groups at that group host can’t be used on this site.',
	failed:
		"Posting for that group wasn't approved at the group host. Only someone with a role in the group can approve it.",
	unreachable: "The group host couldn't be reached, so nothing changed. Try again shortly.",
	expired: 'That approval didn’t go through, so nothing changed. Try again from here.',
	'other-account': 'That approval was made by a different account, so nothing changed. Try again.',
	'no-approver':
		"That group host didn't say who approved, so atmo can't use the approval. Nothing changed.",
	'signed-out':
		'You were signed out before that finished, so nothing changed. Sign in and try again.',
	'other-group':
		'Nothing changed: the group approved at the group host was not the one you asked to post for. What you had approved before is unchanged.',
	'no-posting':
		"Your role in that group doesn't include posting events. An admin can change that at the group host; then try again here."
} as const;

export async function load({ locals, url, setHeaders }) {
	requireGroupsEnabled();
	// The caller's own groups and linked ones lead the list, so it depends on who's asking.
	setHeaders({ 'cache-control': 'no-store' });
	const asked = url.searchParams.get('server');
	const server = serverOrigin(asked);
	if (asked !== null && !server) error(404, 'Not found');
	const q = searchTerm(url.searchParams.get('q'));
	const cursor = url.searchParams.get('cursor');
	// The groups list, of every host by default or of one server's groups, with the same search,
	// order and pages either way; or the servers themselves.
	const view = server ? 'server' : url.searchParams.get('by') === 'host' ? 'host' : 'directory';
	const canLink = Boolean(locals.did) && groupSignInAvailable();
	// The person's own groups lead the first page of the whole list, not a search's.
	const firstPage = view === 'directory' && !cursor && !q;
	const person = firstPage && locals.did ? await callerSession(locals.session ?? null) : null;
	const [listed, hosts, own, linked] = await Promise.all([
		view === 'host'
			? null
			: listGroups({ query: q, cursor, host: server }).catch((e) => {
					console.error(`[groups] the groups list could not be read: ${errorKind(e)}`);
					return null;
				}),
		view === 'host' ? browseServers() : null,
		person ? yourGroups(person) : null,
		firstPage && locals.did ? browseLinked(locals.did) : []
	]);
	const yours = own === 'unavailable' ? null : own;
	// A group in "Your groups" is shown there only.
	const ownDids = new Set((yours ?? []).map((group) => group.did));
	const access = person && !holdsParticipate(person.scope) ? groupAccess(url, person.did) : null;
	const host = server ? new URL(server).host : null;
	const link = url.searchParams.get('link');
	return {
		pageTitle: host ? `Groups at ${host}` : view === 'host' ? 'Groups by host' : 'Groups',
		pageDescription: 'Groups on atmo and the events they host.',
		server: server && host ? { origin: server, host } : null,
		/** What was searched for, as searched; null for no search. */
		q,
		/** Which list: the groups list, one server's part of it, or the servers. */
		view,
		/** The groups list's page, groups with events first; searched, if `q`. */
		directory:
			view === 'directory' ? (listed?.groups ?? []).filter((group) => !ownDids.has(group.did)) : [],
		/** The groups list could not be read. */
		directoryUnavailable: view === 'directory' && listed === null,
		/** On the page by host: every server with declared groups, and its counts. */
		servers: hosts?.servers ?? [],
		serversUnavailable: Boolean(hosts?.unavailable),
		/** One server's groups: the same list, of that server alone. */
		groups: view === 'server' ? (listed?.groups ?? []) : [],
		cursor: listed?.cursor ?? null,
		/** One server's groups could not be read. */
		unavailable: view === 'server' && listed === null,
		canLink,
		/** Where a group is made: the group host's own page. */
		newGroupUrl: newGroupUrl(),
		signedIn: Boolean(locals.did),
		you: locals.did,
		/** The groups the caller is in, by the preferred host's list and the ones they confirmed in;
		 *  null when not asked, or no list came. */
		yourGroups: yours,
		/** Asked, but no list came. */
		yourGroupsUnavailable: own === 'unavailable',
		/** The groups the caller has linked, by this site's record of their links, private and
		 *  unlisted ones too, but for those in yourGroups. */
		linked: (linked ?? []).filter((group) => !ownDids.has(group.did)),
		linkedUnavailable: linked === null,
		/** What the caller's own sign-in needs to list their groups and join others. */
		access,
		spacesServer: access === 'refused' ? spacesServer() : null,
		/** Back from leaving a group they no longer see, or from linking one. */
		notice: url.searchParams.has('left')
			? 'You left that group.'
			: link && Object.hasOwn(LINK_NOTICES, link)
				? LINK_NOTICES[link as keyof typeof LINK_NOTICES]
				: null
	};
}
