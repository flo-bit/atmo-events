import { error } from '@sveltejs/kit';
import { loadEditPage } from '#lib/private-events/server/event-page.js';
import { privateDetails } from '#lib/event-pages/private.js';
import { eventPage } from '#lib/event-pages/page.js';

export async function load(request) {
	request.setHeaders({ 'referrer-policy': 'no-referrer' });
	const { actorDid: did, eventData, rkey } = await loadEditPage(request);
	const details = privateDetails(eventData, did, rkey);
	if (!details || !eventData.cid) error(404, 'Event unavailable.');
	return {
		pageTitle: 'Design invitation',
		did,
		rkey,
		privateEvent: true,
		details: { value: details.value, uri: details.event.uri, space: details.space },
		cid: eventData.cid,
		pin: eventPage(eventData, did)
	};
}
