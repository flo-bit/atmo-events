import { coverAccent } from '#lib/components/cover-accent.js';
import { dev } from '$app/env';
import { error } from '@sveltejs/kit';
import { env } from 'cloudflare:workers';
import { flattenEventRecords, listDiscoverableEventsFromContrail } from '#lib/contrail.js';
import { getServerClient } from '#lib/contrail/index.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async () => {
	if (!dev) error(404);
	const page = await listDiscoverableEventsFromContrail(getServerClient(env.DB), {
		startsAtMin: new Date().toISOString(),
		sort: 'startsAt',
		order: 'asc',
		limit: 60,
		profiles: false
	});
	return {
		events: flattenEventRecords(page?.records ?? [])
			.filter(({ name }, i, all) => all.findIndex((e) => e.name === name) === i)
			.slice(0, 36)
			.map((event) => ({
				uri: event.uri,
				name: event.name,
				startsAt: event.startsAt,
				timezone: event.timezone,
				accent: coverAccent(event)
			}))
	};
};
