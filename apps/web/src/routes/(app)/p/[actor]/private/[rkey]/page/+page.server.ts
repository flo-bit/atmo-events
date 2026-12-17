import { redirect } from '@sveltejs/kit';
import { privateEventPath, singleEvent } from '#lib/private-events/ids.js';
import { eventAccess } from '#lib/private-events/server/event-page.js';
import { readMemberPresentation } from '#lib/private-events/server/events.js';

export async function load(event) {
	const { actor, rkey } = event.params;
	const native = privateEventPath(actor, rkey);
	if (event.url.searchParams.has('native')) redirect(303, native);
	const access = await eventAccess(event, "This event isn't available.");
	if (access.view !== 'authorized') return access;
	const page = await readMemberPresentation(access.caller, singleEvent(access.host, rkey)).catch(
		() => null
	);
	if (!page) redirect(303, native);
	return {
		view: 'presentation' as const,
		pageTitle: 'Private event',
		eventViewport: true,
		native,
		...page
	};
}
