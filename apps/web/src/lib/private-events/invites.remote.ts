import { command, getRequestEvent } from '$app/server';
import * as v from 'valibot';
import { RSVP_STATUSES } from './ids';
import { asCaller } from './server/command';
import {
	answerInvite as answer,
	copyInviteLink as copy,
	createInviteLink as create,
	openInvite as open,
	revokeInviteLinks
} from './server/invites';

// Commands are POSTs that SvelteKit refuses from any other origin, and answers with
// `cache-control: private, no-store`; the hook adds `no-referrer` and `noindex`.

const rkeySchema = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9._:~-]{1,512}$/));
/** Shapes only: what is not a link's id or secret gets the answer an unknown link gets. */
const idSchema = v.pipe(v.string(), v.maxLength(64));
const secretSchema = v.nullable(v.pipe(v.string(), v.maxLength(128)));

/** For the host: a new link to their own event. */
export const createInviteLink = command(v.object({ rkey: rkeySchema }), ({ rkey }) =>
	asCaller((caller) => create(caller, rkey, getRequestEvent().url.origin))
);

/** Explicit host action only. Never return the fragment from a page load or query. */
export const copyInviteLink = command(v.object({ rkey: rkeySchema, id: idSchema }), (input) =>
	asCaller((caller) => copy(caller, input, getRequestEvent().url.origin))
);

/** For the host: one of their own links stops working for anyone new. */
export const revokeInviteLink = command(v.object({ rkey: rkeySchema, id: idSchema }), (input) =>
	asCaller((caller) => revokeInviteLinks(caller, input))
);

/** For anyone holding a link, signed in or not: the event it leads to. `secret` is the address's
 *  fragment, or null on the way back from a sign-in. */
export const openInvite = command(
	v.object({ id: idSchema, secret: secretSchema, presentation: v.optional(v.boolean()) }),
	(input) => open(getRequestEvent(), input)
);

/** The signed-in person's answer through a link, which also puts them on the event's list. The
 *  input names a link and an answer, never a person, a host or an event. */
export const answerInvite = command(
	v.object({
		id: idSchema,
		secret: secretSchema,
		status: v.picklist(RSVP_STATUSES),
		cid: v.nullable(v.pipe(v.string(), v.maxLength(256)))
	}),
	(input) => answer(getRequestEvent(), input)
);
