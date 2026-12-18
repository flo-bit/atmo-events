import { error } from '@sveltejs/kit';
import { getActor } from '#lib/actor.js';
import { publicDesignEvent } from '#lib/event-pages/design.server.js';
import { presentationText } from '#lib/event-pages/private.js';
import { eventPage } from '#lib/event-pages/page.js';

export async function load({ locals, params, setHeaders }) {
	setHeaders({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
	const { client, did } = locals;
	if (!client || !did || did !== (await getActor(params.actor))) error(404, 'Event unavailable.');
	const { value, cid, key } = await publicDesignEvent(client, did, params.rkey);
	if (
		typeof value.name !== 'string' ||
		typeof value.startsAt !== 'string' ||
		value.visibility === 'private'
	)
		error(404, 'Event unavailable.');
	return {
		pageTitle: 'Design invitation',
		did,
		rkey: params.rkey,
		privateEvent: false,
		details: {
			value: presentationText({ ...value, name: value.name, startsAt: value.startsAt }),
			uri: `at://${did}/${key.collection}/${key.rkey}`
		},
		cid,
		pin: eventPage(value, did)
	};
}
