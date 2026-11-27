import { browseLinked } from '#lib/groups/server/browse.js';
import { requireGroupsEnabled } from '#lib/groups/server/enabled.js';
import { newGroupUrl } from '#lib/groups/server/host-api.js';
import { groupSignInAvailable } from '#lib/groups/server/sign-in.js';

const LINK_NOTICES = {
	'not-here': 'That is not a group at this site’s group host.',
	failed:
		"Posting for that group wasn't approved at the group host. Only someone with a role in the group can approve it.",
	unreachable: "The group host couldn't be reached, so nothing changed. Try again shortly.",
	expired: 'That took too long, so nothing changed. Try again.',
	'other-account': 'That approval was made by a different account, so nothing changed. Try again.',
	'signed-out':
		'You were signed out before that finished, so nothing changed. Sign in and try again.',
	'other-group':
		'Nothing changed: the group approved at the group host was not the one you asked to post for. What you had approved before is unchanged.',
	'no-posting':
		"Your role in that group doesn't include posting events. An admin can change that at the group host; then try again here."
} as const;

export async function load({ locals, url, setHeaders }) {
	requireGroupsEnabled();
	// The caller's linked groups lead the list, so it depends on who's asking.
	setHeaders({ 'cache-control': 'no-store' });
	const canLink = Boolean(locals.did) && groupSignInAvailable();
	const linked = locals.did ? await browseLinked(locals.did) : [];
	const link = url.searchParams.get('link');
	return {
		pageTitle: 'Groups',
		pageDescription: 'Groups on atmo and the events they host.',
		canLink,
		/** Where a group is made: the group host's own page. */
		newGroupUrl: newGroupUrl(),
		signedIn: Boolean(locals.did),
		/** The groups the caller has linked, by this site's record of their links, private and
		 *  unlisted ones too. */
		linked: linked ?? [],
		linkedUnavailable: linked === null,
		notice:
			link && Object.hasOwn(LINK_NOTICES, link)
				? LINK_NOTICES[link as keyof typeof LINK_NOTICES]
				: null
	};
}
