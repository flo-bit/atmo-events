import type { LoginPermission } from '@atmo-dev/kit';
import { PREFERRED_CLIENT_SCOPE } from '@atmo-dev/kit/social';
import { CONNECTION_SCOPE } from '../meet/connection.ts';
import Calendar from '@sketchyicons/svelte/icons/calendar';
import MessageCircle from '@sketchyicons/svelte/icons/message-circle';
import Handshake from '@sketchyicons/svelte/icons/handshake';
import LockKeyhole from '@sketchyicons/svelte/icons/lock-keyhole';
import Users from '@sketchyicons/svelte/icons/users';
import { JOIN_SCOPES } from '../groups/scopes.ts';
import type { Capability } from '@svelte-atproto/oauth/permissions';
import { GUEST_RESPONSE_SCOPE, HOST_SCOPE, HOST_SCOPES } from '../private-events/scopes.ts';

// Shared with Vite: import only framework-free helpers, types and icon data.
// ATMO_DEV_PORT moves it, so a second local network's atmo can run beside another's.
export const DEV_PORT = Number(globalThis.process?.env?.ATMO_DEV_PORT) || 5454;

// Writable calendar collections for the server-side record allowlist.
// OAuth access is granted by community.lexicon.calendar.authFull below.
export const collections = [
	'community.lexicon.calendar.event',
	'community.lexicon.calendar.rsvp'
] as const;

export const allowedCollections = [...collections, 'app.bsky.feed.post'] as const;

// Request only the permissions needed for publishing.
// Event RPCs are public; the old rsvp.atmo.permissionSet include also grants
// obsolete private Spaces methods and must not be requested.
export const requiredScopes = [
	'atproto',
	// No audience: we need the repo grants, not the set's inherited RPC grants.
	'include:community.lexicon.calendar.authFull',
	'blob?accept=image/*'
];

export const blueskyPostingScope = 'include:app.bsky.authCreatePosts';

// Metadata declares all supported permissions. Each login explicitly requests
// only requiredScopes plus the optional permissions selected by the user.
// Requested only by moderators from /mod. Optional group reporting uses a separate Space grant.
export const moderationActionScope =
	'repo:tools.atmo.moderation.action?action=create&action=delete';
// Client-selection writes are requested progressively from /settings, never at login/signup.
export const scopes = [
	...requiredScopes,
	blueskyPostingScope,
	moderationActionScope,
	PREFERRED_CLIENT_SCOPE,
	CONNECTION_SCOPE
];

export const loginPermissions: readonly LoginPermission[] = [
	{
		id: 'calendar',
		icon: Calendar,
		label: 'Events and RSVPs',
		description: 'Create and edit events and RSVPs.',
		scopes: requiredScopes.slice(1),
		required: true
	},
	{
		id: 'private-events',
		icon: LockKeyhole,
		label: 'Private events',
		description: HOST_SCOPES.includes(GUEST_RESPONSE_SCOPE)
			? 'Host and join private events. Includes access to RSVPs by name.'
			: 'Host and join events only invited people can see.',
		scopes: HOST_SCOPES,
		defaultSelected: true
	},
	{
		id: 'bluesky',
		icon: MessageCircle,
		label: 'Bluesky posts',
		description: 'Share events directly from your account.',
		scopes: [blueskyPostingScope],
		defaultSelected: true
	}
];

export interface LoginContext {
	meetings?: boolean;
	/** The sign-in a group's "Sign in to join" starts, which asks for what joining takes too, so
	 *  the visitor makes one trip to their server, not two. */
	groups?: boolean;
}

const meetingsPermission: LoginPermission = {
	id: 'meetings',
	icon: Handshake,
	label: 'Meetings',
	description: 'Save public connections to people you meet.',
	scopes: [CONNECTION_SCOPE],
	required: true
};

const groupsPermission: LoginPermission = {
	id: 'groups',
	icon: Users,
	label: 'Groups',
	description: 'Join groups and see the ones you are in.',
	scopes: [...JOIN_SCOPES],
	required: true
};

/** Meeting-page sign-in, and a group's "Sign in to join", request their tool permission in the
 *  first OAuth grant. */
export function getLoginPermissions({
	meetings = false,
	groups = false
}: LoginContext = {}): readonly LoginPermission[] {
	return meetings || groups
		? [
				...loginPermissions,
				...(meetings ? [meetingsPermission] : []),
				...(groups ? [groupsPermission] : [])
			]
		: loginPermissions;
}

/** Optional permissions a login or signup may ask for, when selected. */
const optionalLoginScopes: readonly string[] = [...HOST_SCOPES, blueskyPostingScope];

/** Always retain required permissions; tool permissions need an explicit context. */
export function getLoginScopes(
	selected: readonly string[] = [],
	{ meetings = false, groups = false }: LoginContext = {}
): string[] {
	return [
		...requiredScopes,
		// Bundle replies with hosting, including older selections. Never grant them alone.
		...optionalLoginScopes.filter((scope) =>
			selected.includes(scope === GUEST_RESPONSE_SCOPE ? HOST_SCOPE : scope)
		),
		...(meetings ? [CONNECTION_SCOPE] : []),
		...(groups ? JOIN_SCOPES : [])
	];
}

export const blueskyPostCapability = {
	type: 'repo',
	collection: 'app.bsky.feed.post',
	action: 'create'
} as const satisfies Capability;

// set to false to disable signup
export const ALLOW_SIGNUP = true;

// which PDS to use for signup (change to your preferred PDS)
export const signUpPDS = {
	development: 'https://pds.rip/',
	production: 'https://selfhosted.social/'
};

// where to redirect after oauth login/signup
export const REDIRECT_PATH = '/oauth/callback';

// Where a sign-out is posted. One value for the OAuth library's server side, the browser's call
// and the request hook that answers it (hooks.server.ts), so they cannot drift apart: a sign-out
// that reached the library instead would revoke the grant the host's invite links act with.
export const LOGOUT_PATH = '/oauth/logout';

// redirect the user back to the page they were on before login
export const REDIRECT_TO_LAST_PAGE_ON_LOGIN = true;
