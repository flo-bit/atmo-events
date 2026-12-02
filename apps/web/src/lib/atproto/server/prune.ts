import { pruneD1Sessions } from '@svelte-atproto/oauth/server/stores/cloudflare';

/** The cron runs every minute; pruning scans the whole table, so it runs in one minute a day.
 *  A missed tick skips a day, which a 400-day retention does not notice. */
export function pruneDue(now: Date): boolean {
	return now.getUTCHours() === 3 && now.getUTCMinutes() === 17;
}

/** One call deletes at most 1000 rows; a few more calls cover a backlog without an open end. */
const MAX_BATCHES = 5;
const BATCH = 1000;

/** Deletes sessions idle for 400 days and rows left by unfinished logins. Resolves to the number
 *  deleted, or null when it was not time. */
export async function pruneOAuthSessions(db: D1Database, now = new Date()): Promise<number | null> {
	if (!pruneDue(now)) return null;
	let deleted = 0;
	for (let batch = 0; batch < MAX_BATCHES; batch++) {
		const count = await pruneD1Sessions(db, { limit: BATCH });
		deleted += count;
		if (count < BATCH) break;
	}
	if (deleted) console.log(`[cron] pruned ${deleted} idle OAuth sessions`);
	return deleted;
}
