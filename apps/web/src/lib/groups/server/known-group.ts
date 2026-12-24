// Whether an account is a group this site knows, for a person's profile address that names one:
// the profile page sends it on to the group's page. Read from what is here, with no call to any other
// server, so an ordinary profile costs one look in the index, and nothing with groups off.
import { isDeclared, readCachedProfiles } from './group';
import { groupsEnabled } from './enabled';
import { hasGroupSession } from './sign-in';
import { errorKind } from './xrpc';

/** False with groups off, before anything is read. Known by its declaration in the index, or by a
 *  link to it the viewer holds here. Never throws: a profile does not fail over a group lookup. */
export async function isKnownGroup(did: string, viewerDid: string | null): Promise<boolean> {
	if (!groupsEnabled()) return false;
	try {
		if (await isDeclared(did)) return true;
	} catch (e) {
		console.warn(`[groups] the declaration could not be read for a profile: ${errorKind(e)}`);
	}
	if (!viewerDid) return false;
	return hasGroupSession(did, viewerDid).catch((e) => {
		console.warn(`[groups] the viewer's link could not be read for a profile: ${errorKind(e)}`);
		return false;
	});
}

/** A group as a page that shows one of its events knows it: `name` from the copy of its profile
 *  kept here while it is public, for a group the index lists, as its own page shows it to a
 *  visitor, and null when no copy is kept. Null for any other account, and with groups off. Never
 *  throws. */
export async function groupHost(did: string): Promise<{ name: string | null } | null> {
	if (!groupsEnabled()) return null;
	try {
		if (!(await isDeclared(did))) return null;
	} catch (e) {
		console.warn(`[groups] the declaration could not be read for an event's host: ${errorKind(e)}`);
		return null;
	}
	return { name: (await readCachedProfiles([did])).get(did)?.name ?? null };
}

/** A group's name, for a page that shows it as an event's host: see `groupHost`. */
export async function groupHostName(did: string): Promise<string | null> {
	return (await groupHost(did))?.name ?? null;
}
