// Browser-test helpers for the event editor's local drafts on RSVP's pages.

/** Who the tests are signed in as, read as `user` is, so a switch of account is seen at once. */
export const signedIn = $state({
	isLoggedIn: true,
	did: '' as string | null,
	canPostToBluesky: false,
	profile: { handle: '' } as { handle: string } | null
});

export function signInAs(did: string | null, handle = 'host.example.com') {
	signedIn.isLoggedIn = did !== null;
	signedIn.did = did;
	signedIn.profile = did ? { handle } : null;
}

/** Where Kit keeps a draft for a `draftKey`. */
export const DRAFT_PREFIX = 'atmo-kit:event-draft:';
export const draftStorageKey = (draftKey: string) => DRAFT_PREFIX + draftKey;

/** The draft keys stored, without Kit's prefix. */
export function storedDraftKeys() {
	return Object.keys(localStorage)
		.filter((key) => key.startsWith(DRAFT_PREFIX))
		.map((key) => key.slice(DRAFT_PREFIX.length))
		.sort();
}

export function storedDraft(draftKey: string) {
	const raw = localStorage.getItem(draftStorageKey(draftKey));
	return raw ? JSON.parse(raw) : null;
}
