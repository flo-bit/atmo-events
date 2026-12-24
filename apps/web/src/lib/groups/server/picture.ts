// One picture of a members-only group event, for a member reading it with their own access: the
// bytes are kept in the group's calendar space, which no public CDN can read, so atmo reads them
// with the person's own credential and passes them on. Only a picture the event, as the member
// reads it now, cites in a way atmo serves, and never the blob of a record that is not that event.
import { isGroupsError } from '@atmo-dev/groups';
import { citedPicture, MAX_PICTURE_BYTES } from '#lib/private-events/pictures.js';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { calendarSpaceUri, membersOnlyEventUri } from '../calendar';
import { GROUP_EVENT_COLLECTION } from '../ids';
import { indexedEvent } from './calendar-read';
import { groupReader } from './group-reader';
import { pinnedGroup } from './member-rsvp';
import { groupIndex, readIndexedCalendar } from './projection';

/** The picture `cid` of the event `rkey` by `author` in `groupDid`'s calendar, read as the caller;
 *  null for an event that isn't there for them, a CID it doesn't cite and a blob that isn't there
 *  alike. `type` is the record's, from the allowed image types, never what a server sends. */
export async function readMembersOnlyEventPicture(
	caller: CallerSession,
	groupDid: string,
	author: string,
	rkey: string,
	cid: string
): Promise<{ bytes: Uint8Array<ArrayBuffer>; type: string } | null> {
	const group = await pinnedGroup(groupDid);
	if (!group) return null;
	const space = calendarSpaceUri(groupDid);
	const index = groupIndex(group.origin);
	// The same read an event's page makes of the event, so a member sees a picture exactly when they
	// see the event: the host's decision, and a leave not yet at the host, stand in the way alike.
	const snapshot = await readIndexedCalendar(index, caller, groupDid, space, [
		{
			collection: GROUP_EVENT_COLLECTION,
			filterIn: { values: [membersOnlyEventUri(groupDid, rkey, space, author)] },
			limit: 1
		}
	]);
	if (!snapshot) return null;
	const [events] = snapshot.lists;
	const record = events.records.find((row) => row.did === author && row.rkey === rkey);
	const event = record && indexedEvent(groupDid, record, true);
	const picture = event && citedPicture(event.media, cid);
	if (!picture) return null;
	const bytes = await groupReader(caller, group)
		.blob({ space, repo: author, cid }, MAX_PICTURE_BYTES)
		.catch((e) => {
			// One past the limit is not served, as one that is not there.
			if (isGroupsError(e, 'too-large')) return null;
			throw e;
		});
	// A leave or removal that landed while the bytes came releases nothing.
	if (!bytes || (await index.recheck(snapshot)) !== 'same') return null;
	return { bytes, type: picture.content.mimeType };
}
