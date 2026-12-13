import { loadMembersOnlyEventPage } from '#lib/groups/server/event-page.js';

// A members-only event a member posted in the group's calendar, from their own repo there, as
// atmo.garden lets any member; lib/groups/server/event-page.ts reads it.
export async function load(event) {
	return loadMembersOnlyEventPage(event);
}
