import { isHttpError } from '@sveltejs/kit';
import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import {
	createInAppAdapter,
	type EditorAdapter,
	type EditorViewer
} from '#lib/components/editor/adapter.js';
import { saveOwnMembersOnlyEvent } from './members-only.remote';

const EVENT_COLLECTION = 'community.lexicon.calendar.event';

function nothingElse(): never {
	throw new Error("a member's own event in a group is only changed, never made or removed here");
}

/** The in-app adapter for a member changing an event they posted in the group's calendar: the
 *  save goes to the server, which writes their own record there with their own session, never as
 *  the group and never to the public repo. Nothing is made, removed or uploaded here: the event is
 *  members-only, so it takes no image, and it stays where it was posted. A refusal the server
 *  explains (a 409) goes to `onRefused`, in its words, for the page to show beside the editor. */
export function createMemberEventAdapter(
	groupDid: string,
	viewer: EditorViewer,
	onRefused: (reason: string) => void = () => {}
): EditorAdapter {
	const viewerDid = viewer.did ?? '';
	return {
		...createInAppAdapter({ viewer }),
		linkedRecords: undefined,
		features: { delete: false, recurring: false, images: false, visibility: false },
		async putRecord({ collection, rkey, record }) {
			if (collection !== EVENT_COLLECTION) nothingElse();
			try {
				const { uri } = await saveOwnMembersOnlyEvent({ groupDid, rkey, record, viewerDid });
				return { uri };
			} catch (e) {
				if (isHttpError(e, 409)) onRefused(e.body.message);
				throw e;
			}
		},
		createRecord: nothingElse,
		deleteRecord: nothingElse,
		uploadBlob: nothingElse,
		onSaved({ rkey }) {
			goto(
				resolve('/(app)/groups/[actor]/events/[author]/[rkey]', {
					actor: groupDid,
					author: viewerDid,
					rkey
				})
			);
		},
		onDeleted() {},
		// Never the index: it would publish an event kept for members.
		async notifyUpdate() {}
	};
}
