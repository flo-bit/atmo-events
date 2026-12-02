import { pruneD1Sessions } from '@svelte-atproto/oauth/server/stores/cloudflare';

/** The cron runs every minute; pruning scans the whole table, so it runs in one minute a day.
 *  A missed tick skips a day, which a 400-day retention does not notice. */
export function pruneDue(now: Date): boolean {
	return now.getUTCHours() === 3 && now.getUTCMinutes() === 17;
}

/** Deletes sessions idle for 400 days and rows left by unfinished logins. Resolves to the number
 *  deleted, or null when it was not time. */
export async function pruneOAuthSessions(db: D1Database, now = new Date()): Promise<number | null> {
	if (!pruneDue(now)) return null;
	const deleted = await pruneD1Sessions(db);
	if (deleted) console.log(`[cron] pruned ${deleted} idle OAuth sessions`);
	return deleted;
}
