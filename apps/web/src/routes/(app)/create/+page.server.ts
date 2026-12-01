import { redirect } from '@sveltejs/kit';
import { now as tidNow } from '@atcute/tid';
import { privateEventAccess } from '#lib/private-events/permissions-asked.js';
import { holdsHostGrant } from '#lib/private-events/scopes.js';
import { callerSession, type CallerSession } from '#lib/private-events/server/caller.js';
import { spacesServer } from '#lib/private-events/server/spaces-server.js';

/** Why "Private" needs a step first; null when it doesn't. */
function hostAccess(caller: CallerSession | null, url: URL) {
	if (!caller || holdsHostGrant(caller.scope, caller.did)) return null;
	return privateEventAccess(url, caller.did);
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
		hostAccess: hostAccess(caller, url),
		spacesServer: spacesServer()
	};
}
