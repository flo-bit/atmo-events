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

function nothingElse(): never {
	throw new Error('a members-only event page writes only RSVPs');
}

/** For a members-only event's page, as private events' RSVP adapter is for theirs: the RSVP the view
 *  writes goes to the server, which puts it in the member's repo in the group's calendar space. A
 *  refusal throws, so the view never shows an RSVP that was not saved, and fetches the page again:
 *  an event that changed since it loaded refuses the version this page holds until the page has the
 *  new one. No key is sent: the server finds their answer to the event by what it answers, whichever
 *  app made it, and gives a new one a key of its own. `author` is who posted it: the group, or a
 *  member, whose event is answered here and edited only in atmo.garden. Each names `viewer`, whom
 *  the page was loaded for, so the server refuses one sent after another tab signed in as someone
 *  else, and the page is fetched again for them. */
export function createMembersOnlyRsvpAdapter(
	groupDid: string,
	rkey: string,
	viewer: EditorViewer,
	author = groupDid
): EditorAdapter {
	const own = author === groupDid;
	const theirs = own ? {} : { author };
	const viewerDid = viewer.did ?? '';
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
			edit: () =>
				own ? resolve('/(app)/groups/[actor]/events/[rkey]/edit', { actor: groupDid, rkey }) : null
		},
		linkedRecords: undefined,
		features: { delete: false, recurring: false, images: false, visibility: false },
		async putRecord({ collection, record }) {
			if (collection !== RSVP_COLLECTION) nothingElse();
			const status = String(record.status).split('#')[1] as RsvpStatus;
			if (!RSVP_STATUSES.includes(status)) throw new Error(`unknown RSVP ${record.status}`);
			const subject = record.subject as { uri?: unknown; cid?: unknown } | undefined;
			const cid = typeof subject?.cid === 'string' ? subject.cid : null;
			const { saved } = await rsvpToMembersOnlyEvent({
				groupDid,
				rkey,
				...theirs,
				status,
				cid,
				viewerDid
			}).catch(async (e) => {
				if (isRefusal(e)) await invalidateAll();
				throw e;
			});
			// Under the key the server chose, in the group's calendar space.
			return {
				uri: spaceRecordUri(calendarSpaceUri(groupDid), viewer.did ?? '', collection, saved)
			};
		},
		async deleteRecord({ collection }) {
			if (collection !== RSVP_COLLECTION) nothingElse();
			// Refused, the page is fetched again, so it shows the event as it is for them now: not
			// there, once the group keeps them out of its calendar.
			await cancelMembersOnlyRsvp({ groupDid, rkey, ...theirs, viewerDid }).catch(async (e) => {
				if (isRefusal(e)) await invalidateAll();
				throw e;
			});
		},
		createRecord: nothingElse,
		uploadBlob: nothingElse,
		onSaved() {},
		// Never the index: it would publish who is going.
		async notifyUpdate() {}
	};
}
