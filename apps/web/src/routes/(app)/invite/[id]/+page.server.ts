import type { ServerLoadEvent } from '@sveltejs/kit';
import { spacesServer } from '#lib/private-events/server/spaces-server.js';

/** What a link preview shows of any invite link: the same words and picture for every one. */
const INVITE_PREVIEW = {
	ogTitle: "You're invited",
	pageDescription: 'A private event on atmo.rsvp.',
	ogImage: '/og-invite.png'
} as const;

/** An invite link's page. This GET looks nothing up and grants nothing: the link's secret is in
 *  the address's fragment, which never reaches the server, and the page's script posts it. So the
 *  answer is the same for every id and every visitor, and nothing here is worth caching or
 *  indexing. Its link preview is a fixed one that says nothing of the event. */
export function load({ url, setHeaders }: Pick<ServerLoadEvent, 'url' | 'setHeaders'>) {
	setHeaders({ 'cache-control': 'private, no-store' });
	return {
		pageTitle: 'Invitation',
		...INVITE_PREVIEW,
		ogImage: `${url.origin}${INVITE_PREVIEW.ogImage}`,
		spacesServer: spacesServer()
	};
}
