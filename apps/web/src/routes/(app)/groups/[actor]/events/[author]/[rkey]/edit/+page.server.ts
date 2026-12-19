import { error, redirect } from '@sveltejs/kit';
import { groupAccess } from '#lib/groups/permissions-asked.js';
import { storedMembersOnlyEvent, isUngranted } from '#lib/groups/server/calendar-read.js';
import { groupView } from '#lib/groups/server/context.js';
import { requireGroupsEnabled } from '#lib/groups/server/enabled.js';
import { EVENT_NOT_FOUND } from '#lib/groups/server/event-page.js';
import { readOwnMembersOnlyEvent } from '#lib/groups/server/member-event.js';
import { errorKind } from '#lib/groups/server/xrpc.js';
import { holdsMemberEventGrant } from '#lib/groups/scopes.js';
import { callerSession } from '#lib/private-events/server/caller.js';
import { spacesServer } from '#lib/private-events/server/spaces-server.js';
import { holdsGuestGrant } from '#lib/private-events/scopes.js';

// A members-only event a member posted in the group's calendar, from their own repo there, to edit
// by its author alone: only they can write it, so no one else is offered the form. Read with the
// author's own access, as its page is, and saved the same way (lib/groups/server/member-event.ts).
// Every refusal is the same 404 as the page's, so the form says nothing of an event that is not
// theirs.
export async function load({ params, locals, url, setHeaders }) {
	requireGroupsEnabled();
	setHeaders({ 'cache-control': 'no-store' });
	const person = locals.did ? await callerSession(locals.session ?? null) : null;
	const group = await groupView(params.actor, locals.did, person);
	// The group's own event has one address, and its edit form needs a link, not the author's access.
	if (params.author === group.did) {
		redirect(308, `/groups/${params.actor}/events/${encodeURIComponent(params.rkey)}/edit`);
	}
	if (!person || person.did !== params.author) error(404, EVENT_NOT_FOUND);

	const base = {
		pageTitle: `Edit event - ${group.name}`,
		group: { did: group.did, handle: group.handle, name: group.name }
	};
	// What the page asks of their own sign-in to read it, as the event's page does.
	const needsReadAccess = {
		...base,
		view: 'grant' as const,
		did: person.did,
		access: groupAccess(url, person.did),
		spacesServer: spacesServer()
	};
	if (!(group.member === true && holdsGuestGrant(person.scope))) {
		if (group.member === true || group.askAccess) return needsReadAccess;
		error(404, EVENT_NOT_FOUND);
	}

	let stored;
	try {
		stored = await readOwnMembersOnlyEvent(person, group.did, params.rkey);
	} catch (e) {
		if (isUngranted(e)) return needsReadAccess;
		console.error(`[groups] a member's own event unread for its edit page: ${errorKind(e)}`);
		error(503, 'This event could not be read right now. Try again shortly.');
	}
	const eventData = stored && storedMembersOnlyEvent(group.did, stored, person.did);
	if (!eventData) error(404, EVENT_NOT_FOUND);

	// The permission to write their own events there is asked for on its own, once they set out to
	// edit one: members who only read and answer never need it.
	if (!holdsMemberEventGrant(person.scope, group.did, person.did)) {
		return {
			...base,
			view: 'allow-editing' as const,
			did: person.did,
			access: groupAccess(url, person.did),
			spacesServer: spacesServer()
		};
	}
	return {
		...base,
		view: 'edit' as const,
		eventData,
		author: person.did,
		rkey: params.rkey
	};
}
