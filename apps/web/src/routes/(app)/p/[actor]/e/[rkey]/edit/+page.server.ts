import { env } from 'cloudflare:workers';
import { error } from '@sveltejs/kit';
import { isRecordKey } from '@atcute/lexicons/syntax';
import { safeParse } from '@atcute/lexicons/validations';
import { getActor } from '#lib/actor.js';
import { flattenEventRecord, getEventRecordFromContrail } from '#lib/contrail.js';
import { getServerClient } from '#lib/contrail/index.js';
import { EVENT_COLLECTION } from '#lib/private-events/ids.js';
import { mainSchema } from '../../../../../../../lexicon-types/types/community/lexicon/calendar/event';

export async function load({ params, locals, setHeaders }) {
	setHeaders({ 'cache-control': 'no-store' });
	const { rkey } = params;
	const did = await getActor(params.actor);
	if (!did || !isRecordKey(rkey)) error(404, 'Event not found');
	const page = { pageTitle: 'Edit Event', actorDid: did, rkey };

	// Keep the public view for visitors, but never read another account through their session.
	if (locals.did !== did) {
		const indexed = await getEventRecordFromContrail(getServerClient(env.DB), { did, rkey }).catch(
			() => null
		);
		return { ...page, eventData: indexed ? flattenEventRecord(indexed) : null };
	}

	// An edit replaces the entire record. The value and swap CID must come from the same
	// read, including just after an invitation change that has not reached the index yet.
	if (!locals.client) error(401, 'Sign in again to edit this event.');
	const found = await locals.client
		.get('com.atproto.repo.getRecord', {
			params: { repo: locals.did, collection: EVENT_COLLECTION, rkey }
		})
		.catch(() => null);
	if (!found?.ok) {
		if (found?.data.error === 'RecordNotFound') error(404, 'Event not found');
		error(502, 'Could not load the current event. Try again shortly.');
	}
	const { uri, cid, value } = found.data;
	const parsed = safeParse(mainSchema, value);
	if (
		!cid ||
		uri !== `at://${did}/${EVENT_COLLECTION}/${rkey}` ||
		!parsed.ok ||
		!parsed.value.startsAt
	)
		error(502, 'Could not verify the current event.');
	const eventData = flattenEventRecord({ uri, cid, did: locals.did, rkey, value: parsed.value });
	return { ...page, eventData };
}
