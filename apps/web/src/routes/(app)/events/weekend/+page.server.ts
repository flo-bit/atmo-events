import { env } from 'cloudflare:workers';
import { getServerClient } from '#lib/contrail/index.js';
import { weekendQuery } from '#lib/contrail/queries.js';
import { rawForQuery } from '#lib/contrail/cursor.js';
import { localWeekend } from '#lib/contrail/weekend.js';
import type { PageServerLoad } from './$types';

// Also provide a usable list without JavaScript, in the same zone as SSR cards.
export const load: PageServerLoad = async ({ url }) => {
	const weekend = localWeekend();
	const resume = url.searchParams.get('cursor') ?? undefined;
	return {
		pageTitle: 'This weekend',
		weekend,
		resume,
		...(await weekendQuery(
			getServerClient(env.DB),
			weekend,
			rawForQuery(resume, 'weekend', { weekend })
		))
	};
};
