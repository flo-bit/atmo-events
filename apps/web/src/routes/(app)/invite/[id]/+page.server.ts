import { spacesServer } from '#lib/private-events/server/spaces-server.js';

/** An invite link's page. This GET looks nothing up and grants nothing: the link's secret is in
 *  the address's fragment, which never reaches the server, and the page's script posts it. So the
 *  answer is the same for every id and every visitor, and nothing here is worth caching, indexing
 *  or previewing. */
export function load({ setHeaders }) {
	setHeaders({ 'cache-control': 'private, no-store' });
	return { pageTitle: 'Invitation', noPreview: true, spacesServer: spacesServer() };
}
