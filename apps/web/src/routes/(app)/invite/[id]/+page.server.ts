import { privateEventAccess } from '#lib/private-events/permissions-asked.js';
import { spacesServer } from '#lib/private-events/server/spaces-server.js';

/** An invite link's page. This GET looks nothing up and grants nothing: the link's secret is in
 *  the address's fragment, which never reaches the server, and the page's script posts it. So the
 *  answer is the same for every id, and nothing here is worth caching, indexing or previewing. */
export function load({ locals, url, setHeaders }) {
	setHeaders({ 'cache-control': 'private, no-store' });
	return {
		pageTitle: 'Invitation',
		noPreview: true,
		// Whether they just came back from being asked for private events, as on an event's page.
		access: locals.did ? privateEventAccess(url, locals.did) : null,
		spacesServer: spacesServer()
	};
}
