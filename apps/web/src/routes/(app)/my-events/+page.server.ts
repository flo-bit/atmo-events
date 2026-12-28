import { redirect } from '@sveltejs/kit';
import { yourEvents } from '#lib/server/your-events.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, setHeaders }) => {
	if (!locals.did) redirect(303, '/');
	return { pageTitle: 'My events', owner: locals.did, ...(await yourEvents(locals, setHeaders)) };
};
