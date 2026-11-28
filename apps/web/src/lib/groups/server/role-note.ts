import { env } from 'cloudflare:workers';

// A link dropped for the person's role may be dropped by a page load the person never sees: the
// app loads a page's data when a link to it is hovered. So the drop leaves a note, and the group's
// page says why until it has been shown, which the page itself reports once it is on screen.
// Kept beside the person's links in `OAUTH_SESSIONS`, under its own prefix.

const NOTE_PREFIX = 'group:role-dropped:';
/** Long enough for the person to come back; a note never shown lapses on its own after this. */
const NOTE_TTL_SECONDS = 30 * 86_400;

// A DID holds no `/`.
const noteKey = (personDid: string, groupDid: string) => `${NOTE_PREFIX}${personDid}/${groupDid}`;

/** Notes that the person's link to the group was dropped for their role. */
export async function noteRoleDrop(groupDid: string, personDid: string): Promise<void> {
	await env.OAUTH_SESSIONS.put(noteKey(personDid, groupDid), '1', {
		expirationTtl: NOTE_TTL_SECONDS
	});
}

/** Whether the person's link to the group was dropped for their role and they haven't been told. */
export async function hasRoleDropNote(groupDid: string, personDid: string): Promise<boolean> {
	if (!env.OAUTH_SESSIONS) return false;
	return (await env.OAUTH_SESSIONS.get(noteKey(personDid, groupDid), 'text')) !== null;
}

/** Once they have been told, or approved the group again. */
export async function clearRoleDropNote(groupDid: string, personDid: string): Promise<void> {
	if (!env.OAUTH_SESSIONS) return;
	await env.OAUTH_SESSIONS.delete(noteKey(personDid, groupDid));
}
