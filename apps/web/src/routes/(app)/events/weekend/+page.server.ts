import { env } from 'cloudflare:workers';
import { getServerClient } from '#lib/contrail/index.js';
import { weekendQuery } from '#lib/contrail/queries.js';
import { rawForQuery } from '#lib/contrail/cursor.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url }) => ({
	pageTitle: 'This weekend',
	...(await weekendQuery(
		getServerClient(env.DB),
		rawForQuery(url.searchParams.get('cursor'), 'weekend')
	))
});
