// Whether a person just came back from asking for private event permissions, so a page can tell
// "not asked yet" from "asked, and their server did not grant them" (most servers can't yet). The
// ask comes back to the page with the person's DID in its address. Nothing is stored, so a later
// visit offers the ask again.

const ASKED_PARAM = 'asked';

/** Where an ask made by `did` comes back to: `path`, with any query it has, marked as asked. */
export function askedReturnTo(path: string, did: string): string {
	const url = new URL(path, 'https://atmo.invalid');
	url.searchParams.set(ASKED_PARAM, did);
	return url.pathname + url.search;
}

/** `ask` offers the button, `refused` says their server did not grant it. */
export type PrivateEventAccess = 'ask' | 'refused';

/** Only the person who asked is told no: an address passed on to someone else offers them the ask. */
export function privateEventAccess(url: URL, did: string): PrivateEventAccess {
	return url.searchParams.get(ASKED_PARAM) === did ? 'refused' : 'ask';
}

// The same, kept in the tab instead of the address: for a page whose address must not name the
// person, such as an invite link's, where the link's id and their DID would end up side by side
// in the sign-in's stored state, the browser's history and the server's traces.

const ASKED_KEY = 'atmo:asked-private-events';
/** Longer than an authorization flow lives (10 minutes), and no longer than needed. */
const ASKED_MAX_AGE_MS = 15 * 60_000;

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Absent where there is no browser, and when the browser refuses storage. */
function tabStorage(): Storage | undefined {
	try {
		return globalThis.sessionStorage;
	} catch {
		return undefined;
	}
}

/** Before leaving to ask: `did` asked from `path`. */
export function rememberAsked(path: string, did: string, storage = tabStorage()): void {
	try {
		storage?.setItem(ASKED_KEY, JSON.stringify({ path, did, at: Date.now() }));
	} catch {
		// Without storage the page offers the ask again, which is all a later visit does anyway.
	}
}

export function forgetAsked(storage = tabStorage()): void {
	try {
		storage?.removeItem(ASKED_KEY);
	} catch {
		// Nothing was stored either.
	}
}

/** Once, on arriving at `path` signed in as `did`: reading it removes it, so a later visit offers
 *  the ask again. Only the person who asked, on the page they asked from, is told no. */
export function takeAsked(
	path: string,
	did: string,
	now = Date.now(),
	storage = tabStorage()
): PrivateEventAccess {
	try {
		const raw = storage?.getItem(ASKED_KEY);
		storage?.removeItem(ASKED_KEY);
		const value = raw
			? (JSON.parse(raw) as { path?: unknown; did?: unknown; at?: unknown } | null)
			: null;
		const asked =
			!!value &&
			value.path === path &&
			value.did === did &&
			typeof value.at === 'number' &&
			value.at <= now &&
			now - value.at <= ASKED_MAX_AGE_MS;
		return asked ? 'refused' : 'ask';
	} catch {
		return 'ask';
	}
}
