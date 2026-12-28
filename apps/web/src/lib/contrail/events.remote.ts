import { env } from 'cloudflare:workers';
import { command } from '$app/server';
import * as v from 'valibot';
import { getServerClient } from './index';
import { weekendQuery } from './queries';
import { rawForQuery } from './cursor';
import { listEventsInput, runLoadMoreEvents } from './events-load-more';

export const loadWeekend = command(
	v.object({ weekend: v.string(), cursor: v.optional(v.string()) }),
	async ({ weekend, cursor }) =>
		weekendQuery(getServerClient(env.DB), weekend, rawForQuery(cursor, 'weekend', { weekend }))
);

export const loadMoreEvents = command(listEventsInput, async (input) => {
	return runLoadMoreEvents(env, input);
});
