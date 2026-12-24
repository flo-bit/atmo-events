import { isHttpError } from '@sveltejs/kit';
import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import {
	createInAppAdapter,
	type EditorAdapter,
	type EditorViewer
} from '#lib/components/editor/adapter.js';
import { postMyMembersOnlyEvent, saveOwnMembersOnlyEvent } from './members-only.remote';

const EVENT_COLLECTION = 'community.lexicon.calendar.event';

function nothingElse(): never {
	throw new Error("a member's own event in a group is only posted or changed here, never removed");
}

/** The in-app adapter for a member posting, or changing, an event of their own in the group's
 *  calendar (`mode`): the save goes to the server, which writes their own record there with their
 *  own session, never as the group and never to the public repo. Nothing is removed here, and the
 *  event stays where it was posted. A picture is uploaded to the person's own server as any is,
 *  and only the event's record in the calendar space cites it, so it is given out only to the
 *  people who may read the space (`./pictures.ts`). A refusal the server explains (a 409) goes to `onRefused`, in its words, for the page to show
 *  beside the editor. */
export function createMemberEventAdapter(
	groupDid: string,
	viewer: EditorViewer,
	onRefused: (reason: string) => void = () => {},
	mode: 'edit' | 'new' = 'edit'
): EditorAdapter {
	const viewerDid = viewer.did ?? '';
	const save = async (
		collection: string,
		rkey: string | undefined,
		record: Record<string, unknown>
	) => {
		if (collection !== EVENT_COLLECTION || !rkey) nothingElse();
		try {
			const { uri, cid } = await (
				mode === 'new' ? postMyMembersOnlyEvent : saveOwnMembersOnlyEvent
			)({
				groupDid,
				rkey: rkey!,
				record,
				viewerDid
			});
			return { uri, cid };
		} catch (e) {
			if (isHttpError(e, 409)) onRefused(e.body.message);
			throw e;
		}
	};
	return {
		...createInAppAdapter({ viewer }),
		linkedRecords: undefined,
		features: { delete: false, recurring: false, images: true, visibility: false },
		async putRecord({ collection, rkey, record }) {
			const { uri } = await save(collection, rkey, record);
			return { uri };
		},
		// The editor makes a new event with a create; nothing else is made here.
		createRecord({ collection, rkey, record }) {
			if (mode !== 'new') nothingElse();
			return save(collection, rkey, record);
		},
		deleteRecord: nothingElse,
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
