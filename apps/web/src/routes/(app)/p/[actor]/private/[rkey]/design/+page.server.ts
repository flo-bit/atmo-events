import { error } from '@sveltejs/kit';
import { loadEditPage } from '#lib/private-events/server/event-page.js';
import { privateCreatorAllowed } from '#lib/event-pages/creators.js';
import { eventPage } from '#lib/event-pages/page.js';

export async function load(request) {
	request.setHeaders({ 'referrer-policy': 'no-referrer' });
	const { actorDid: did, eventData, rkey } = await loadEditPage(request);
	if (!privateCreatorAllowed(did) || !eventData.cid) error(404, 'Event unavailable.');
	return {
		pageTitle: 'Design invitation',
		did,
		rkey,
		privateEvent: true,
		name: eventData.name,
		cid: eventData.cid,
		pin: eventPage(eventData, did)
	};
}
