import { nearbyEvents } from '#lib/server/nearby-events.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ request, url, setHeaders }) => {
	setHeaders({ 'cache-control': 'private, no-store' });
	return {
		pageTitle: 'Nearby',
		pageDescription: 'Find upcoming events near you.',
		...(await nearbyEvents(request, { params: url.searchParams }))
	};
};
