import { error } from '@sveltejs/kit';
import { privatePresentation } from '#lib/event-pages/private.js';
import { getActor } from '#lib/actor.js';
import { getProfileBlobUrl } from '#lib/contrail.js';
import { parseEventDescription } from '#lib/server/event-description.js';
import { timeLimitedNetwork } from '#lib/spaces/server/other-servers.js';
import { errorKind } from '#lib/spaces/server/xrpc.js';
import { privateEventAccess } from '../permissions-asked';
import { holdsGuestGrant, holdsHostGrant, holdsResponseGrant } from '../scopes';
import { guestResponsesAllowed, type GuestReply } from '../guest-responses';
import { singleEvent } from '../ids';
import { memberReplies } from './guest-records';
import { isSpaceAccessDenied } from '#lib/spaces/server/space-read.js';
import { callerSession, type CallerSession } from './caller';
import { spacesServer } from './spaces-server';
import { readPrivateEventForEdit, readPrivateEventPage, type PrivateEventPage } from './events';
import { inviteLinksOf } from './invites';

interface EventPageRequest {
	params: { actor: string; rkey: string };
	locals: App.Locals;
	url: URL;
	setHeaders: (headers: Record<string, string>) => void;
}

const NOT_EDITABLE = "This event isn't available.";

/** A private event's page. `read` gives the event as the caller may see it, or null;
 *  `notAvailable` is what the page says then, byte for byte the same for an event that isn't
 *  there, so someone kept out can't tell the two apart. Each step before the read is the same at
 *  any address, so it says nothing about whether this event exists. */
export async function eventAccess(
	{ params, locals, url, setHeaders }: EventPageRequest,
	notAvailable: string
) {
	setHeaders({ 'cache-control': 'no-store' });
	const host = await getActor(params.actor, timeLimitedNetwork());
	if (!host) error(404, notAvailable);

	const caller = await callerSession(locals.session ?? null);
	const base = { pageTitle: 'Private event' };
	if (!caller) return { ...base, view: 'signed-out' as const };

	const isHost = caller.did === host;
	const granted = isHost ? holdsHostGrant(caller.scope, caller.did) : holdsGuestGrant(caller.scope);
	if (!granted) {
		return {
			...base,
			view: 'grant' as const,
			isHost,
			did: caller.did,
			access: privateEventAccess(url, caller.did),
			spacesServer: spacesServer()
		};
	}
	return { view: 'authorized' as const, caller, host, isHost };
}

async function hasCustomInvitation({ event }: PrivateEventPage, host: string, rkey: string) {
	return (
		!!privatePresentation(event, host, rkey) &&
		Reflect.get(await import('@atmo-dev/kit/tiles'), 'TILE_TRUSTED_EVENT_VERSION') === 1
	);
}

export async function loadGuestsPage(request: EventPageRequest) {
	const access = await eventAccess(request, NOT_EDITABLE);
	if (access.view !== 'authorized' || !access.isHost) error(404, NOT_EDITABLE);
	const { caller, host } = access;
	const { rkey } = request.params;
	const found = await readPrivateEventPage(caller, singleEvent(host, rkey)).catch(() => {
		error(503, 'The guest list could not be read. Try again shortly.');
	});
	if (!found?.guests) error(404, NOT_EDITABLE);
	return {
		pageTitle: 'Guests',
		actorDid: host,
		rkey,
		eventName: found.event.name,
		guests: found.guests,
		guestsCapped: found.guestsCapped,
		answersUnread: found.answersUnread,
		customInvitation: await hasCustomInvitation(found, host, rkey),
		inviteLinks: await inviteLinksOf(caller, rkey)
	};
}

export async function loadEventPage(
	request: EventPageRequest,
	notAvailable: string,
	read: (caller: CallerSession, host: string) => Promise<PrivateEventPage | null>
) {
	const access = await eventAccess(request, notAvailable);
	if (access.view !== 'authorized') return access;
	const { caller, host, isHost } = access;
	const { params } = request;
	const found = await read(caller, host).catch((e) => {
		console.error(`[private-events] event unread for its page: ${errorKind(e)}`);
		error(503, 'This event could not be read right now. Try again shortly.');
	});
	if (!found) error(404, notAvailable);
	let named: GuestReply[] = [];
	const allowNames = guestResponsesAllowed(host);
	const needsReplyGrant = allowNames && isHost && !holdsResponseGrant(caller.scope, host);
	let answersUnread = found.answersUnread || needsReplyGrant;
	if (allowNames && !needsReplyGrant) {
		try {
			named = await memberReplies(caller, host, params.rkey);
		} catch (e) {
			if (isSpaceAccessDenied(e)) error(404, notAvailable);
			answersUnread = true;
		}
	}

	const { event, host: hostPerson, viewerStatus } = found;
	return {
		view: 'event' as const,
		pageTitle: event.name,
		customInvitation: await hasCustomInvitation(found, host, params.rkey),
		eventData: event,
		description: parseEventDescription(event),
		actorDid: host,
		rkey: params.rkey,
		hostProfile: {
			did: host,
			handle: hostPerson.handle,
			displayName: hostPerson.value?.displayName,
			avatar: getProfileBlobUrl(host, hostPerson.value?.avatar)
		},
		viewerRsvpStatus: viewerStatus,
		viewerRsvpRkey: viewerStatus ? params.rkey : null,
		loggedIn: true,
		isHost,
		viewerDid: caller.did,
		attendees: found.attendees,
		needsReplyGrant,
		named,
		answersUnread
	};
}

/** A host's own event for its edit page. Anyone else is told what a made-up address tells them. */
export async function loadEditPage({ params, locals, setHeaders }: Omit<EventPageRequest, 'url'>) {
	setHeaders({ 'cache-control': 'no-store' });
	const host = await getActor(params.actor, timeLimitedNetwork());
	const caller = await callerSession(locals.session ?? null);
	if (!host || caller?.did !== host || !holdsHostGrant(caller.scope, caller.did)) {
		error(404, NOT_EDITABLE);
	}
	const eventData = await readPrivateEventForEdit(caller, params.rkey).catch((e) => {
		console.error(`[private-events] event unread for its edit page: ${errorKind(e)}`);
		error(503, 'This event could not be read right now. Try again shortly.');
	});
	if (!eventData) error(404, NOT_EDITABLE);
	return {
		pageTitle: 'Edit private event',
		eventData,
		actorDid: host,
		rkey: params.rkey
	};
}
