import { command, getRequestEvent } from '$app/server';
import * as v from 'valibot';
import { RSVP_STATUSES } from './ids';
import { asCaller } from './server/command';
import { manageReplies } from './server/guest-management';
import { guestResponse } from './server/invites';

// Same-origin, private no-store POST commands, like the signed-in invite flow.
const rkey = v.pipe(
	v.string(),
	v.regex(/^[a-zA-Z0-9._:~-]{1,512}$/),
	v.notValue('.'),
	v.notValue('..')
);
export const manageGuestReplies = command(
	v.variant('action', [
		v.strictObject({ rkey, action: v.picklist(['list', 'enable', 'disable']) }),
		v.strictObject({ rkey, action: v.literal('remove'), key: v.pipe(v.string(), v.uuid()) })
	]),
	(input) => asCaller((caller) => manageReplies(caller, input))
);

export const respondAsGuest = command(
	v.strictObject({
		id: v.pipe(v.string(), v.maxLength(64)),
		secret: v.nullable(v.pipe(v.string(), v.maxLength(128))),
		cid: v.pipe(v.string(), v.maxLength(256)),
		reply: v.variant('action', [
			v.strictObject({ action: v.picklist(['read', 'cancel']) }),
			v.strictObject({
				action: v.literal('save'),
				status: v.picklist(RSVP_STATUSES),
				name: v.pipe(
					v.string(),
					v.trim(),
					v.minLength(1),
					v.maxLength(80),
					v.regex(/^[^\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]+$/u)
				)
			})
		])
	}),
	(input) => guestResponse(getRequestEvent(), input)
);
