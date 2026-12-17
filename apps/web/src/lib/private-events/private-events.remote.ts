import { command } from '$app/server';
import * as v from 'valibot';
import { RSVP_STATUSES, singleEvent } from './ids';
import { asCaller } from './server/command';
import { revokeInviteLinks } from './server/invites';
import { forgetReplies } from './server/guest-management';
import {
	addGuest as addGuestToEvent,
	answerPrivatePage,
	cancelPrivateEvent as cancelEvent,
	deletePrivateRsvp,
	putPrivateRsvp,
	removeGuest as removeGuestFromEvent,
	savePrivateEvent as saveEvent
} from './server/events';

const didSchema = v.pipe(v.string(), v.regex(/^did:[a-z]+:[a-zA-Z0-9._:%-]{1,2048}$/));
const rkeySchema = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9._:~-]{1,512}$/));

const ref = v.strictObject({ uri: v.string(), cid: v.string() });
export const answerInvitationPage = command(
	v.strictObject({
		host: didSchema,
		account: didSchema,
		rkey: rkeySchema,
		space: v.string(),
		uri: v.string(),
		cid: v.string(),
		page: ref,
		existing: v.boolean(),
		status: v.nullable(v.picklist(['going', 'interested']))
	}),
	({ host, ...change }) =>
		asCaller(async (caller) => (await answerPrivatePage(caller, host, change)) ?? null)
);

/** Always into the caller's own space. */
export const savePrivateEvent = command(
	v.object({
		rkey: rkeySchema,
		record: v.record(v.string(), v.unknown()),
		pageChange: v.optional(v.strictObject({ from: v.nullable(v.string()), to: v.nullable(ref) }))
	}),
	(input) => asCaller((caller) => saveEvent(caller, input))
);

/** Its links go with it. If that fails, they lead to an event that is gone, which the page says. */
export const cancelPrivateEvent = command(v.object({ rkey: rkeySchema }), ({ rkey }) =>
	asCaller(async (caller) => {
		await cancelEvent(caller, rkey);
		await revokeInviteLinks(caller, { rkey }).catch(() => {});
		await forgetReplies(caller, rkey).catch(() => {});
	})
);

export const rsvpToPrivateEvent = command(
	v.object({
		host: didSchema,
		rkey: rkeySchema,
		status: v.picklist(RSVP_STATUSES),
		cid: v.nullable(v.string())
	}),
	({ host, rkey, ...input }) =>
		asCaller((caller) => putPrivateRsvp(caller, singleEvent(host, rkey), input))
);

export const cancelPrivateRsvp = command(
	v.object({ host: didSchema, rkey: rkeySchema }),
	({ host, rkey }) => asCaller((caller) => deletePrivateRsvp(caller, singleEvent(host, rkey)))
);

export const addGuest = command(
	v.object({
		rkey: rkeySchema,
		handleOrDid: v.pipe(v.string(), v.minLength(3), v.maxLength(2048))
	}),
	(input) => asCaller((caller) => addGuestToEvent(caller, input))
);

export const removeGuest = command(v.object({ rkey: rkeySchema, did: didSchema }), (input) =>
	asCaller((caller) => removeGuestFromEvent(caller, input))
);
