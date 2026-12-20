// Which of the accounts that wrote a page of events are groups, and what each is called, so an
// event card can say its group. A group's public events are ordinary events in its own repo, so
// the account that wrote the event is the group. Named by the directory of groups (directory.ts):
// a group it does not list, or an outage, leaves the event as it was.
import { directoryGroupsByDid } from './directory-list';
import { groupsEnabled } from './enabled';

/** Group names by DID, for those of `events`' authors that are groups the directory lists. */
export async function groupNames(events: { did: string }[]): Promise<Record<string, string>> {
	if (!groupsEnabled() || events.length === 0) return {};
	const found = await directoryGroupsByDid(events.map((event) => event.did));
	return Object.fromEntries([...found].map(([did, group]) => [did, group.name]));
}
