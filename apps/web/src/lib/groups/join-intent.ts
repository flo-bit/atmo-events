// A press of a join button that needs a trip first, to sign in or to the person's own server for
// the group permissions, kept in this tab so the group's page can go on with it when they come
// back. Only for the group it was pressed for, only for the account that pressed it, and only for a
// short while: an old press is never acted on. Kept in the browser alone; the message never reaches
// any server before it is sent.
import type { GroupJoinPolicy } from './ids';

const KEY = 'atmo:group-join';
/** Long enough to sign in and approve at their server. */
export const JOIN_INTENT_MAX_AGE_MS = 30 * 60 * 1000;

export interface JoinIntent {
	group: string;
	/** The account logged in when they pressed, and on return only that account goes on with it;
	 *  null for a press made logged out, which lasts only through the log-in it opened
	 *  (LoginModal.svelte), so it goes on for whoever that log-in let in. */
	did: string | null;
	/** How the group took members when they pressed, as they read it, and on return only the same
	 *  is acted on; null for the join offered before atmo may read the group for them, which on
	 *  return joins only a group open to all, and otherwise shows what the group takes. */
	policy: GroupJoinPolicy | null;
	message: string;
	at: number;
}

export function keepJoinIntent(intent: Omit<JoinIntent, 'at'>, now = Date.now()): void {
	try {
		sessionStorage.setItem(KEY, JSON.stringify({ ...intent, at: now }));
	} catch {
		// Without storage they press again on return.
	}
}

/** The press kept for `group`, while it is recent. */
export function readJoinIntent(group: string, now = Date.now()): JoinIntent | null {
	try {
		const kept = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as JoinIntent | null;
		if (!kept || kept.group !== group || typeof kept.at !== 'number') return null;
		if (now - kept.at > JOIN_INTENT_MAX_AGE_MS || kept.at > now) {
			dropJoinIntent();
			return null;
		}
		return { ...kept, message: typeof kept.message === 'string' ? kept.message : '' };
	} catch {
		return null;
	}
}

export function dropJoinIntent(): void {
	try {
		sessionStorage.removeItem(KEY);
	} catch {
		// Nothing kept, then.
	}
}
