import { invalidateAll } from '$app/navigation';
import { resolve } from '$app/paths';
import {
	createInAppAdapter,
	type EditorAdapter,
	type EditorViewer
} from '#lib/components/editor/adapter.js';
import { RSVP_COLLECTION, RSVP_STATUSES, type RsvpStatus } from '#lib/private-events/ids.js';
import { spaceRecordUri } from '#lib/spaces/uri.js';
import { calendarSpaceUri } from './calendar';
import { cancelMembersOnlyRsvp, rsvpToMembersOnlyEvent } from './members-only.remote';

const isRefusal = (e: unknown) => (e as { status?: unknown } | null)?.status === 409;
const saidIn = (e: unknown) => {
	const message = (e as { body?: { message?: unknown } } | null)?.body?.message;
	return typeof message === 'string' ? message : "That didn't go through.";
};

function nothingElse(): never {
	throw new Error('a members-only event page writes only RSVPs');
}

/** For a members-only event's page, as private events' RSVP adapter is for theirs: the RSVP the view
 *  writes goes to the server, which puts it in the member's repo in the group's calendar space. A
 *  refusal throws, so the view never shows an RSVP that was not saved, and reloads the page's data;
 *  `onRefusal` lets the page rebuild the view, which would else keep what it showed. No key is
 *  sent: the server finds their answer. `author` is who posted it: the group, or a member, whose
 *  event is answered here, and edited here by its author alone. */
export function createMembersOnlyRsvpAdapter(
	groupDid: string,
	rkey: string,
	viewer: EditorViewer,
	author = groupDid,
	/** Told a refusal's words once the page has reloaded, and null as each request starts. */
	onRefusal?: (message: string | null) => void
): EditorAdapter {
	const own = author === groupDid;
	const theirs = own ? {} : { author };
	const viewerDid = viewer.did ?? '';
	const reload = async (e: unknown): Promise<never> => {
		if (isRefusal(e)) {
			await invalidateAll();
			onRefusal?.(saidIn(e));
		}
		throw e;
	};
	return {
		...createInAppAdapter({ viewer }),
		// The kit links the event to its public page unless told otherwise, which has none. Its
		// address is under the group, whatever the kit names as its host.
		urls: {
			event: () =>
				own
					? resolve('/(app)/groups/[actor]/events/[rkey]', { actor: groupDid, rkey })
					: resolve('/(app)/groups/[actor]/events/[author]/[rkey]', {
							actor: groupDid,
							author,
							rkey
						}),
			// A member's event is edited by its author alone, who is the only one who can write it.
			edit: () =>
				own
					? resolve('/(app)/groups/[actor]/events/[rkey]/edit', { actor: groupDid, rkey })
					: viewerDid === author
						? resolve('/(app)/groups/[actor]/events/[author]/[rkey]/edit', {
								actor: groupDid,
								author,
								rkey
							})
						: null
		},
		linkedRecords: undefined,
		features: { delete: false, recurring: false, images: false, visibility: false },
		async putRecord({ collection, record }) {
			if (collection !== RSVP_COLLECTION) nothingElse();
			const status = String(record.status).split('#')[1] as RsvpStatus;
			if (!RSVP_STATUSES.includes(status)) throw new Error(`unknown RSVP ${record.status}`);
			const subject = record.subject as { uri?: unknown; cid?: unknown } | undefined;
			const cid = typeof subject?.cid === 'string' ? subject.cid : null;
			onRefusal?.(null);
			const { saved } = await rsvpToMembersOnlyEvent({
				groupDid,
				rkey,
				...theirs,
				status,
				cid,
				viewerDid
			}).catch(reload);
			// Under the key the server chose, in the group's calendar space.
			return {
				uri: spaceRecordUri(calendarSpaceUri(groupDid), viewer.did ?? '', collection, saved)
			};
		},
		async deleteRecord({ collection }) {
			if (collection !== RSVP_COLLECTION) nothingElse();
			onRefusal?.(null);
			await cancelMembersOnlyRsvp({ groupDid, rkey, ...theirs, viewerDid }).catch(reload);
		},
		createRecord: nothingElse,
		uploadBlob: nothingElse,
		onSaved() {},
		// Never the index: it would publish who is going.
		async notifyUpdate() {}
	};
}
