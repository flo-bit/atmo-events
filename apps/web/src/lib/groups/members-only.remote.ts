// A member's RSVP to one of a group's members-only events, written with their own session into
// their repo in the group's calendar space (./server/member-rsvp.ts). An event is named by its key
// and, for one a member posted there, its author; the server checks both. `viewerDid` is who the
// page was loaded for. A member's own event there is changed the same way (./server/member-event.ts).
import { error } from '@sveltejs/kit';
import { command, getRequestEvent } from '$app/server';
import * as v from 'valibot';
import { RSVP_STATUSES } from '#lib/private-events/ids.js';
import { callerSession, type CallerSession } from '#lib/private-events/server/caller.js';
import { requireGroupsEnabled } from './server/enabled';
import {
	OwnEventRefused,
	postOwnMembersOnlyEvent,
	putOwnMembersOnlyEvent
} from './server/member-event';
import {
	deleteMembersOnlyRsvp,
	forTheViewer,
	putMembersOnlyRsvp,
	RsvpRefused
} from './server/member-rsvp';

const didSchema = v.pipe(v.string(), v.regex(/^did:[a-z]+:[a-zA-Z0-9._:%-]{1,2048}$/));
const rkeySchema = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9._:~-]{1,512}$/));

async function member(): Promise<CallerSession> {
	requireGroupsEnabled();
	const caller = await callerSession(getRequestEvent().locals.session ?? null);
	if (!caller) error(401, 'Sign in first.');
	return caller;
}

/** A refusal as a 409 in its own words, for the page to show; it never reads as saved. */
async function rsvp<T>(run: () => Promise<T>): Promise<{ ok: true; saved: T }> {
	try {
		return { ok: true, saved: await run() };
	} catch (e) {
		if (e instanceof RsvpRefused) error(409, e.message);
		throw e;
	}
}

export const rsvpToMembersOnlyEvent = command(
	v.object({
		groupDid: didSchema,
		rkey: rkeySchema,
		/** Who posted it, for an event a member posted; the group's own otherwise. */
		author: v.optional(didSchema),
		status: v.picklist(RSVP_STATUSES),
		cid: v.nullable(v.string()),
		viewerDid: didSchema
	}),
	async ({ groupDid, viewerDid, ...input }) => {
		const caller = await member();
		return rsvp(() => {
			forTheViewer(caller, viewerDid);
			return putMembersOnlyRsvp(caller, groupDid, input);
		});
	}
);

export const cancelMembersOnlyRsvp = command(
	v.object({
		groupDid: didSchema,
		rkey: rkeySchema,
		author: v.optional(didSchema),
		viewerDid: didSchema
	}),
	async ({ groupDid, rkey, author, viewerDid }) => {
		const caller = await member();
		return rsvp(() => {
			forTheViewer(caller, viewerDid);
			return deleteMembersOnlyRsvp(caller, groupDid, rkey, author);
		});
	}
);

/** Over the member's own event in the group's calendar, under its key: never as the group, and
 *  never an event that is not already there. A refusal is a 409 in its own words. */
export const saveOwnMembersOnlyEvent = command(
	v.object({
		groupDid: didSchema,
		rkey: rkeySchema,
		record: v.record(v.string(), v.unknown()),
		viewerDid: didSchema
	}),
	async ({ groupDid, rkey, record, viewerDid }) => {
		const caller = await member();
		try {
			forTheViewer(caller, viewerDid);
			return await putOwnMembersOnlyEvent(caller, groupDid, { rkey, record });
		} catch (e) {
			if (e instanceof OwnEventRefused || e instanceof RsvpRefused) error(409, e.message);
			throw e;
		}
	}
);

/** A new event of the member's own in the group's calendar, under a key the page chose: in their
 *  own repo there, never as the group. A refusal is a 409 in its own words. */
export const postMyMembersOnlyEvent = command(
	v.object({
		groupDid: didSchema,
		rkey: rkeySchema,
		record: v.record(v.string(), v.unknown()),
		viewerDid: didSchema
	}),
	async ({ groupDid, rkey, record, viewerDid }) => {
		const caller = await member();
		try {
			forTheViewer(caller, viewerDid);
			return await postOwnMembersOnlyEvent(caller, groupDid, { rkey, record });
		} catch (e) {
			if (e instanceof OwnEventRefused || e instanceof RsvpRefused) error(409, e.message);
			throw e;
		}
	}
);
