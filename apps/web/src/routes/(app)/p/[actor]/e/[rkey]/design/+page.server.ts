import { error } from '@sveltejs/kit';
import { getActor } from '#lib/actor.js';
import { publicDesignEvent } from '#lib/event-pages/design.server.js';
import { eventPage } from '#lib/event-pages/page.js';

export async function load({ locals, params, setHeaders }) {
	setHeaders({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
	const { client, did } = locals;
	if (!client || !did || did !== (await getActor(params.actor))) error(404, 'Event unavailable.');
	const { value, cid } = await publicDesignEvent(client, did, params.rkey);
	return {
		pageTitle: 'Design invitation',
		did,
		rkey: params.rkey,
		privateEvent: false,
		name: String(value.name),
		cid,
		pin: eventPage(value, did)
	};
}
