// The groups a signed-in person posts for, which lead the groups list, for them alone: from this
// site's own record of their links, named from the database, with no call to another server but
// for a linked group the database knows nothing of.
import { readGroupLabels, resolveGroup } from './group';
import { linkedGroups } from './sign-in';

export interface BrowseEntry {
	did: string;
	name: string;
	handle: string | null;
	description: string | null;
}

/** The groups the person has linked, from this site's own record of their links, private and
 *  unlisted ones too, for that person only. Named from the database; a group it has neither a
 *  name nor a handle for, as an unlisted one may be, is worth one lookup. Null when the links
 *  could not be listed. */
export async function browseLinked(personDid: string): Promise<BrowseEntry[] | null> {
	const dids = await linkedGroups(personDid).catch((e) => {
		console.error(`[groups] ${personDid}'s linked groups could not be listed:`, e);
		return null;
	});
	if (dids === null) return null;
	if (dids.length === 0) return [];
	const labels = await readGroupLabels(dids).catch((e) => {
		console.error('[groups] the linked groups could not be named from the database:', e);
		return new Map<string, never>();
	});
	return Promise.all(
		dids.map(async (did) => {
			const label = labels.get(did);
			const handle =
				label?.handle ?? (label?.name ? null : ((await resolveGroup(did))?.handle ?? null));
			return {
				did,
				name: label?.name ?? handle ?? did,
				handle,
				description: label?.description ?? null
			};
		})
	);
}
