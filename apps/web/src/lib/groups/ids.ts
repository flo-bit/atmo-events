// The names groups go by. Those the Atmosphere Groups spec gives (collections, space types, URIs)
// are @atmo-dev/groups', from its entry that holds values only, so the contrail config and the
// pages can import them. The rest are this site's own.
export {
	ATMOSPHERE_GROUPS_URL,
	CONFIRMATION_COLLECTION,
	DECLARATION_COLLECTION,
	declarationUri,
	MEMBERS_SPACE_TYPE,
	META_SPACE_TYPE,
	metaSpaceUri,
	SELF_KEY
} from '@atmo-dev/groups/ids';
export type { JoinPolicy as GroupJoinPolicy } from '@atmo-dev/groups';

/** A group's public events are ordinary events in its public repo. */
export const GROUP_EVENT_COLLECTION = 'community.lexicon.calendar.event';

/** Where this site serves a public group's picture: the blob its about record names, by its CID. */
export function groupPicturePath(groupDid: string, cid: string): string {
	return `/groups/${groupDid}/picture/${cid}`;
}
