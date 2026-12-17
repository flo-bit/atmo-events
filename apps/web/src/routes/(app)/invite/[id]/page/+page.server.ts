import { load as invite } from '../+page.server';
import { pagesEnabled } from '#lib/event-pages/creators.js';

export function load(event) {
	return {
		...invite(event),
		eventViewport: import.meta.env.VITE_PRIVATE_EVENT_TILES === '1' && pagesEnabled()
	};
}
