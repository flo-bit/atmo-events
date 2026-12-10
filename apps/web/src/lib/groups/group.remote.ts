import { error } from '@sveltejs/kit';
import { command, getRequestEvent } from '$app/server';
import * as v from 'valibot';
import { GROUP_EVENT_COLLECTION } from './ids';
import { ROLE_REFUSED } from './refusals';
import { GROUP_NOT_FOUND, requireGroupWriter, requireStoredLink } from './server/context';
import { requireGroupsEnabled } from './server/enabled';
import { notifyIndex } from './server/group';
import { clearRoleDropNote } from './server/role-note';
import { unlinkGroup } from './server/sign-in';
import { isLinkBroken, isRoleRefused, xrpc, xrpcBlob } from './server/xrpc';

const didSchema = v.pipe(v.string(), v.regex(/^did:[a-z]+:[a-zA-Z0-9._:%-]{1,2048}$/));
const rkeySchema = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9._:~-]{1,512}$/));

function callerDid(): string | null {
	return getRequestEvent().locals.did;
}

const RELINK =
	"Posting for this group stopped working at the group host. Approve it again from the group's page.";

/** A refusal from the group's host, as a 403 whose words the page shows; any other failure is
 *  `outage`, a 502, which says nothing of what the host answered. */
function refusedOr(outage: string) {
	return (e: unknown): never => {
		if (isRoleRefused(e)) error(403, ROLE_REFUSED);
		if (isLinkBroken(e)) error(403, RELINK);
		error(502, outage);
	};
}

/** As `refusedOr`, for a public post, edit or upload: refused for the role, the link can't post,
 *  so it is dropped, as Unlink does. Once an admin changes the role, the person approves afresh. */
function postRefusedOr(groupDid: string, outage: string) {
	return async (e: unknown): Promise<never> => {
		const personDid = callerDid();
		if (isRoleRefused(e) && personDid) {
			// A link that could not be removed now still answers as refused for the role.
			try {
				await unlinkGroup(groupDid, personDid);
			} catch (failed) {
				console.warn(`[groups] ${groupDid}: a link refused for its role was not removed:`, failed);
			}
		}
		return refusedOr(outage)(e);
	};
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

export const putGroupEvent = command(
	v.object({
		groupDid: didSchema,
		rkey: rkeySchema,
		record: v.record(v.string(), v.unknown())
	}),
	async ({ groupDid, rkey, record }) => {
		const writer = await requireGroupWriter(groupDid, callerDid());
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
	v.object({ groupDid: didSchema, rkey: rkeySchema }),
	async ({ groupDid, rkey }) => {
		const writer = await requireGroupWriter(groupDid, callerDid());
		await xrpc(writer.handle, 'com.atproto.repo.deleteRecord', {
			body: { repo: groupDid, collection: GROUP_EVENT_COLLECTION, rkey }
		}).catch(postRefusedOr(groupDid, 'Deleting the event failed'));
		await notifyIndex(`at://${groupDid}/${GROUP_EVENT_COLLECTION}/${rkey}`);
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
