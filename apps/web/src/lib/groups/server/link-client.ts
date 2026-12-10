// The client a person signs in as a group with: the sign-in library's delegated client, set up
// here and handed to the library where the main client is made (../../atproto/server/oauth.ts).
// It is a second client beside the main one, with its own client_id, so its sessions are never
// ones a `did` cookie restores and its callback never signs the browser in as the group. This
// site's own part is which approvals it keeps (`keepsApproval`).
import { env } from 'cloudflare:workers';
import { scope } from '@atcute/oauth-node-client';
import type {
	DelegatedConfig,
	DelegatedDecision,
	DelegatedGrant
} from '@svelte-atproto/oauth/server';
import { oauthOrigin } from '#lib/atproto/server/origin.js';
import {
	groupAbilities,
	GROUP_CALENDAR_SET_SCOPE,
	GROUP_META_READ_SCOPE,
	MEMBERS_ONLY_SCOPES
} from '../scopes';
import { groupsEnabled } from './enabled';
import webManifest from '../../../../static/site.webmanifest?raw';

export const GROUP_CLIENT_METADATA_PATH = '/oauth/group/client-metadata.json';
export const GROUP_CALLBACK_PATH = '/oauth/group/callback';

/** How the group host shows this site when someone approves a link: by the name and the 192 px
 *  PNG icon the site's web manifest gives, so the two never differ. */
const manifest = JSON.parse(webManifest) as {
	name: string;
	icons: { src: string; sizes: string; type: string }[];
};
const LOGO_PATH = manifest.icons.find(
	(icon) => icon.sizes === '192x192' && icon.type === 'image/png' && icon.src.startsWith('/')
)?.src;

/** The host narrows each scope to what the approving member's roles allow: of the calendar set,
 *  the parts they grant; the meta read whole, its own scope so that it survives for a member whose
 *  roles grant no writes; image uploads only beside a write it keeps; and each of members-only
 *  events' scopes whole, each its own. Every scope for one space names the same key, since the
 *  host's approval page cannot show one space as two rows. Turning members-only events on reads
 *  the group's index of its spaces, in the members space. */
export const GROUP_SESSION_SCOPES = [
	'atproto',
	GROUP_META_READ_SCOPE,
	GROUP_CALENDAR_SET_SCOPE,
	scope.blob({ accept: ['image/*'] }),
	...MEMBERS_ONLY_SCOPES
];
export const GROUP_SESSION_SCOPE = GROUP_SESSION_SCOPES.join(' ');

/** Why a new approval was not kept. `other-member`: the host names another member than the person
 *  signed in here as the one who approved. `no-member`: the host names no one. `cannot-post`: it
 *  lets atmo neither post events as the group nor turn members-only events on. */
export type LinkRejection = 'other-member' | 'no-member' | 'cannot-post';

/** Whether a new approval is kept, before anything is stored. One that is not is revoked by the
 *  library, and a link the person already holds to the group stays as it was.
 *
 *  - bluesky-social/group-host adds `member`, the DID of the member who approved, to its token
 *    answer. Approved as another member than the person signed in here, the link would let this
 *    account post for the group with that member's role. A host that names no member can't be
 *    held to this, so its approvals are not kept.
 *  - A link that can neither post events, public or members-only, nor turn members-only events on
 *    is of no use, and would stay approved for less once an admin lets the person's role post:
 *    they approve afresh instead. */
export function keepsApproval({
	owner,
	account,
	scope,
	tokenResponse
}: DelegatedGrant): DelegatedDecision {
	const member = tokenResponse.member;
	if (typeof member !== 'string') return { reject: 'no-member' satisfies LinkRejection };
	if (member !== owner) return { reject: 'other-member' satisfies LinkRejection };
	const can = groupAbilities(scope.join(' '), account);
	if (!can.post && !can.membersOnly && !can.turnOnMembersOnly) {
		return { reject: 'cannot-post' satisfies LinkRejection };
	}
	return true;
}

/** Nothing with groups off: the library then mounts no second client. Its sessions are kept where
 *  the main client's are, for 90 days from each refresh (the library's default), which is as long
 *  as a group host keeps a confidential client's grant unused. */
export function groupLinkClient(): DelegatedConfig | undefined {
	if (!groupsEnabled()) return undefined;
	// The library's origin, so a trailing slash in the setting is the same client.
	const origin = oauthOrigin(env.OAUTH_PUBLIC_URL);
	return {
		scope: GROUP_SESSION_SCOPES,
		metadataPath: GROUP_CLIENT_METADATA_PATH,
		redirectPath: GROUP_CALLBACK_PATH,
		...(origin
			? {
					metadata: {
						client_name: manifest.name,
						...(LOGO_PATH ? { logo_uri: origin + LOGO_PATH } : {})
					}
				}
			: {}),
		accept: keepsApproval
	};
}
