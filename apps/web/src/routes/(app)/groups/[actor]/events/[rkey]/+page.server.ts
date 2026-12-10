import { loadMembersOnlyEventPage } from '#lib/groups/server/event-page.js';

// A group's own members-only event; lib/groups/server/event-page.ts reads it.
export async function load(event) {
	return loadMembersOnlyEventPage(event);
}
