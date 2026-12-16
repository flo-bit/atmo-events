import { env } from 'cloudflare:workers';
import { command, getRequestEvent } from '$app/server';
import { error } from '@sveltejs/kit';
import { isDid, isRecordKey } from '@atcute/lexicons/syntax';
import { parseEventUri } from '@atmo-dev/kit/events-data';
import * as v from 'valibot';
import { getServerClient } from '#lib/contrail/index.js';
import { getEventRecordFromContrail } from '#lib/contrail.js';
import { enabled } from './page';
import { authorizePage, writeAnswer } from './answer.server';

// Public only. Never reinterpret a Space reference as a public write.
export const answerEvent = command(
	v.strictObject({
		account: v.string(),
		uri: v.string(),
		cid: v.string(),
		page: v.strictObject({ uri: v.string(), cid: v.string() }),
		rkey: v.pipe(
			v.string(),
			v.check((key) => isRecordKey(key))
		),
		existing: v.boolean(),
		status: v.nullable(v.picklist(['going', 'interested']))
	}),
	async (input) => {
		const { locals } = getRequestEvent();
		if (!enabled || !locals.client || !locals.did || locals.did !== input.account)
			error(403, 'Sign in again.');
		const event = parseEventUri(input.uri);
		if (!event || !isDid(event.did) || !isRecordKey(event.rkey)) error(400, 'Invalid event.');
		const current = await getEventRecordFromContrail(getServerClient(env.DB), event);
		authorizePage(input, event.did, current);
		return writeAnswer(locals.client, locals.did, input);
	}
);
