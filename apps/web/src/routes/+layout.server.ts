import { hasCapability } from '@svelte-atproto/oauth/permissions';
import { destination, holdsDirectReportGrant } from '#lib/moderation/destination.server.js';
import { env } from 'cloudflare:workers';
import type { LayoutServerLoad } from './$types';
import { getViewerProfileFromContrail } from '#lib/contrail.js';
import { getAuth } from '#lib/atproto/server/oauth.js';
import { blueskyPostCapability } from '#lib/atproto/settings.js';
import { getServerClient } from '#lib/contrail/index.js';
import { isModerator } from '#lib/moderation/server.js';
import { groupsEnabled } from '#lib/groups/server/enabled.js';

// Groups are left out unless on, so with them off every page's data is what it was without them.
const groups = (): { groupsEnabled?: true } => (groupsEnabled() ? { groupsEnabled: true } : {});

export const load: LayoutServerLoad = async ({ locals }) => {
	if (!locals.did || !locals.client) {
		return {
			did: null,
			profile: null,
			canPostToBluesky: false,
			isModerator: false,
			...groups()
		};
	}

	const profile = await getViewerProfileFromContrail(getServerClient(env.DB), locals.did);
	let canPostToBluesky = false;
	const reports = destination();
	let granted: boolean | undefined;
	try {
		if (reports && reports !== 'invalid') {
			// Use the same token snapshot as posting. No additional request on page load.
			const snapshot = await getAuth().api.getPermissions();
			if (snapshot.did === locals.did) {
				canPostToBluesky = hasCapability(snapshot.grantedScope, blueskyPostCapability);
				granted =
					reports.mode === 'direct'
						? holdsDirectReportGrant(snapshot.grantedScope, reports.group)
						: hasCapability(snapshot.grantedScope, reports.capability);
			}
		} else canPostToBluesky = await getAuth().api.can(blueskyPostCapability);
	} catch {
		// An unavailable token is not permission to write. Retry on the next load.
		console.warn('[oauth] permission check temporarily unavailable');
	}
	return {
		did: locals.did,
		profile,
		canPostToBluesky,
		isModerator: isModerator(locals.did),
		...(reports
			? {
					reporting:
						reports === 'invalid' || granted === undefined
							? null
							: reports.mode === 'direct'
								? {
										mode: 'direct' as const,
										recipient: reports.recipient,
										scope: reports.scope,
										version: reports.version,
										granted
									}
								: {
										mode: 'service' as const,
										recipient: reports.recipient,
										scope: reports.scope,
										capability: reports.capability,
										version: reports.version,
										granted
									}
				}
			: {}),
		...groups()
	};
};
