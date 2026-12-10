import { error, isHttpError } from '@sveltejs/kit';
import { isGroupsError } from '@atmo-dev/groups';
import { command, getRequestEvent } from '$app/server';
import * as v from 'valibot';
import { EVENT_PLACEMENTS } from './event-placement';
import { GROUP_EVENT_COLLECTION } from './ids';
import { ROLE_REFUSED } from './refusals';
import type { GroupAbilities } from './scopes';
import {
	GROUP_NOT_FOUND,
	requireGroupWriter,
	requireLinkedAbilities,
	requireStoredLink
} from './server/context';
import { requireGroupsEnabled } from './server/enabled';
import {
	deleteMembersOnlyEvent,
	GroupEventRefused,
	putMembersOnlyEvent,
	refuseMembersOnlyKey,
	turnOnMembersOnly
} from './server/group-events';
import { notifyIndex } from './server/group';
import { clearRoleDropNote } from './server/role-note';
import { notePostRefused, unlinkGroup } from './server/sign-in';
import { isLinkBroken, isRoleRefused, xrpc, xrpcBlob } from './server/xrpc';

const didSchema = v.pipe(v.string(), v.regex(/^did:[a-z]+:[a-zA-Z0-9._:%-]{1,2048}$/));
const rkeySchema = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9._:~-]{1,512}$/));
/** Public unless the page says members only. */
const placementSchema = v.optional(v.picklist(EVENT_PLACEMENTS), 'everyone');

function callerDid(): string | null {
	return getRequestEvent().locals.did;
}

const RELINK =
	"Posting for this group stopped working at the group host. Approve it again from the group's page.";
const NO_TURN_ON = "Your role in this group doesn't let you turn on members-only events.";

/** A refusal from the group's host, as a 403 whose words the page shows; any other failure is
 *  `outage`, a 502, which says nothing of what the host answered. */
function refusedOr(outage: string) {
	return (e: unknown): never => {
		if (isRoleRefused(e)) error(403, ROLE_REFUSED);
		if (isLinkBroken(e)) error(403, RELINK);
		error(502, outage);
	};
}

/** As `refusedOr`, for a public post, edit or upload: refused for the role, the link stops
 *  offering public posting. It is kept while it may still post members-only events or turn them
 *  on; with nothing left it is dropped, as Unlink does, and once an admin changes the role the
 *  person approves afresh. */
function postRefusedOr(groupDid: string, outage: string) {
	return async (e: unknown): Promise<never> => {
		const personDid = callerDid();
		if (isRoleRefused(e) && personDid) {
			// A link that could not be changed now still answers as refused for the role.
			try {
				await stopPublicPosting(groupDid, personDid);
			} catch (failed) {
				console.warn(`[groups] ${groupDid}: a link refused for its role was not changed:`, failed);
			}
		}
		return refusedOr(outage)(e);
	};
}

/** A link that can no longer be used comes off; one that could not be read just now is left as it
 *  is, so an outage drops nothing that members-only posting would keep. */
async function stopPublicPosting(groupDid: string, personDid: string): Promise<void> {
	let can: GroupAbilities | null;
	try {
		({ can } = await requireLinkedAbilities(groupDid, personDid));
	} catch (e) {
		if (!isHttpError(e, 404)) throw e;
		can = null;
	}
	if (can?.membersOnly || can?.turnOnMembersOnly) await notePostRefused(groupDid, personDid);
	else await unlinkGroup(groupDid, personDid);
}

export const unlinkGroupSession = command(v.object({ groupDid: didSchema }), async (input) => {
	const did = await requireStoredLink(input.groupDid, callerDid());
	await unlinkGroup(input.groupDid, did);
	return { ok: true };
});

/** From the group's page, or the groups list, once it shows that the caller's link was dropped for
 *  their role: only the caller's own note, so later visits don't say it again. */
export const roleDropShown = command(v.object({ groupDid: didSchema }), async ({ groupDid }) => {
	requireGroupsEnabled();
	const did = callerDid();
	if (!did) error(404, GROUP_NOT_FOUND);
	await clearRoleDropNote(groupDid, did);
	return { ok: true };
});

/** A refusal of a members-only write, in its own words, as a 409; anything else as `refusedOr`. */
function membersOnlyRefusedOr(outage: string) {
	const refused = refusedOr(outage);
	return (e: unknown): never => {
		if (e instanceof GroupEventRefused) error(409, e.message);
		return refused(e);
	};
}

export const putGroupEvent = command(
	v.object({
		groupDid: didSchema,
		rkey: rkeySchema,
		record: v.record(v.string(), v.unknown()),
		placement: placementSchema
	}),
	async ({ groupDid, rkey, record, placement }) => {
		const writer = await requireGroupWriter(groupDid, callerDid());
		if (placement === 'members') {
			// Into the group's calendar space: never the public repo, and nothing to the index.
			return putMembersOnlyEvent(writer, { rkey, record }).catch(
				membersOnlyRefusedOr('Saving the event failed')
			);
		}
		// A members-only event stays members-only: no public copy under its key.
		await refuseMembersOnlyKey(writer, rkey).catch(membersOnlyRefusedOr('Saving the event failed'));
		const result = await xrpc(writer.handle, 'com.atproto.repo.putRecord', {
			body: { repo: groupDid, collection: GROUP_EVENT_COLLECTION, rkey, record }
		}).catch(postRefusedOr(groupDid, 'Saving the event failed'));
		// From what was asked, not from the host's answer: the index refreshes only this record.
		const uri = `at://${groupDid}/${GROUP_EVENT_COLLECTION}/${rkey}`;
		await notifyIndex(uri);
		return { uri, cid: String(result.cid) };
	}
);

export const deleteGroupEvent = command(
	v.object({ groupDid: didSchema, rkey: rkeySchema, placement: placementSchema }),
	async ({ groupDid, rkey, placement }) => {
		const writer = await requireGroupWriter(groupDid, callerDid());
		if (placement === 'members') {
			await deleteMembersOnlyEvent(writer, rkey).catch(refusedOr('Deleting the event failed'));
			return { ok: true };
		}
		await xrpc(writer.handle, 'com.atproto.repo.deleteRecord', {
			body: { repo: groupDid, collection: GROUP_EVENT_COLLECTION, rkey }
		}).catch(postRefusedOr(groupDid, 'Deleting the event failed'));
		await notifyIndex(`at://${groupDid}/${GROUP_EVENT_COLLECTION}/${rkey}`);
		return { ok: true };
	}
);

/** Uses the group's calendar `self` when it has one for its members, or makes it. A link approved
 *  before there was one then needs approving once more before it may post there: the host gives a
 *  link no scope for a space that was not there at its approval. Only a link whose scope may make
 *  the calendar, as the page offers the control. */
export const turnOnMembersOnlyEvents = command(
	v.object({ groupDid: didSchema }),
	async ({ groupDid }) => {
		const { writer, can } = await requireLinkedAbilities(groupDid, callerDid());
		if (!can.turnOnMembersOnly) error(403, NO_TURN_ON);
		await turnOnMembersOnly(writer).catch((e) => {
			// The host turned the calendar or its policy down as asked, by a name of its own.
			if (isGroupsError(e, 'refused') && e.status === 400) {
				error(409, "The group host didn't take the group's calendar. Nothing was turned on.");
			}
			return membersOnlyRefusedOr("Members-only events couldn't be turned on")(e);
		});
		return { ok: true };
	}
);

export const uploadGroupBlob = command(
	v.object({ groupDid: didSchema, bytes: v.array(v.number()), mimeType: v.string() }),
	async ({ groupDid, bytes, mimeType }) => {
		const writer = await requireGroupWriter(groupDid, callerDid());
		const blob = new Blob([new Uint8Array(bytes)], { type: mimeType });
		const result = await xrpcBlob(writer.handle, 'com.atproto.repo.uploadBlob', blob).catch(
			postRefusedOr(groupDid, 'Upload failed')
		);
		return result.blob as { $type: 'blob'; ref: { $link: string }; mimeType: string; size: number };
	}
);
