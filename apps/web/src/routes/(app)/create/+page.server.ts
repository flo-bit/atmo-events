import { redirect } from '@sveltejs/kit';
import { now as tidNow } from '@atcute/tid';
import { privateEventAccess } from '#lib/private-events/permissions-asked.js';
import { holdsHostGrant } from '#lib/private-events/scopes.js';
import { callerSession, type CallerSession } from '#lib/private-events/server/caller.js';
import { spacesServer } from '#lib/private-events/server/spaces-server.js';

/** Why "Private" needs a step first; null when it doesn't. A session that can't be read counts as
 *  no grant, so no one fills in a private event that can't be saved. */
function hostAccess(caller: CallerSession | null, did: string, url: URL) {
	if (caller && holdsHostGrant(caller.scope, caller.did)) return null;
	return privateEventAccess(url, did);
}

export async function load({ locals, url }) {
	if (!locals.did) {
		redirect(303, '/login');
	}

	const caller = await callerSession(locals.session ?? null);
	return {
		pageTitle: 'Create Event',
		actorDid: locals.did,
		rkey: tidNow(),
		hostAccess: hostAccess(caller, locals.did, url),
		spacesServer: spacesServer()
	};
}
