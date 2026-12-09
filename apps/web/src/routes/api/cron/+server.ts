import { env, waitUntil } from 'cloudflare:workers';
import { ensureInit } from '#lib/contrail/index.js';
import { BOT_WAIT_MS } from '#lib/bot/config.js';
import { processBotMentions } from '#lib/bot/process-mentions.js';
import { refreshTopicCounts } from '#lib/server/topic-counts.js';
import { refreshCitySnapshot } from '#lib/server/cities.js';
import { refreshEventDuplicates } from '#lib/server/event-duplicates.js';
import { ensureEventIndexes } from '#lib/server/event-indexes.js';
import { syncEventStarterPacks } from '#lib/starter-packs/runtime.js';
import { pruneOAuthSessions } from '#lib/atproto/server/prune.js';
import { groupsEnabled } from '#lib/groups/server/enabled.js';
import { storeNextEvents } from '#lib/groups/server/declared.js';
import type { RequestHandler } from './$types';

/**
 * Records one tick may take from Jetstream. A publisher can put tens of thousands of records on
 * the stream within minutes (21,800 in four on 2026-12-04), and everyone else's records wait
 * behind them: at 250 a tick that burst took 87 minutes to clear, at 2,000 it takes 11.
 *
 * Measured in production at 250 a tick: about 0.7 ms of CPU and 18 row writes a record, committed
 * in batches of 50. So a full tick costs about 2 s of CPU (the limit is 30 s) and 36,000 row
 * writes. 2,000 is also what contrail's byte budget (4 MiB of record JSON a drain) admits at the
 * 1.4 KB an event averages, so a higher number would change nothing without raising that too.
 */
const INGEST_MAX_CANDIDATES = 2000;

export const POST: RequestHandler = async ({ request }) => {
	if (!env.CRON_SECRET || request.headers.get('X-Cron-Secret') !== env.CRON_SECRET) {
		return new Response('Unauthorized', { status: 401 });
	}
	const db = env.DB;
	// The other jobs can outlast the minute this tick belongs to.
	const startedAt = new Date();
	// The bot goes to servers other people chose, so the jobs after it wait for it only so long.
	// Past that it is left to finish beside them, kept alive until it does: a mention under way is
	// never cut off.
	const bot = processBotMentions(env, db).catch((error) => {
		console.error('[bot] processBotMentions failed:', error);
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<'late'>((resolve) => {
		timer = setTimeout(() => resolve('late'), BOT_WAIT_MS);
	});
	if ((await Promise.race([bot, late])) === 'late') {
		console.warn('[cron] the bot is taking long; going on without waiting for it');
		waitUntil(bot);
	}
	clearTimeout(timer);

	let contrail: Awaited<ReturnType<typeof ensureInit>> | undefined;
	try {
		contrail = await ensureInit(db);
		// Contrail bounds retained records, identity updates, bytes and drain time,
		// and commits projection/checkpoints transactionally. No uncancelled race.
		await contrail.ingest({ maxDrainMs: 20_000, maxCandidates: INGEST_MAX_CANDIDATES }, db);
	} catch (error) {
		console.error('[cron] ingest cycle failed:', error);
	}
	if (contrail) {
		// After contrail made its tables; a no-op once the indexes exist.
		try {
			await ensureEventIndexes(db);
		} catch (error) {
			console.error('[cron] ensureEventIndexes failed:', error);
		}
		try {
			await contrail.retryBackfill({ maxAccounts: 5 }, db);
		} catch (error) {
			console.error('[cron] backfill retries failed:', error);
		}
		if (groupsEnabled()) {
			// Each group's next event, for the groups list to read instead of finding it on every
			// view.
			try {
				await storeNextEvents(db, new Date().toISOString());
			} catch (error) {
				console.error("[cron] the groups' next events were not stored:", error);
			}
		}
	}
	// Which copies of an event the shared lists leave out, for what this tick indexed. Before the
	// topic counts and the city snapshot, which count and list only the copies kept.
	try {
		await refreshEventDuplicates(db);
	} catch (error) {
		console.error('[cron] refreshEventDuplicates failed:', error);
	}
	// Public bot-owned packs reconcile after ingestion, independently of other jobs.
	try {
		await syncEventStarterPacks(env, db);
	} catch (error) {
		console.error('[starter-packs] sync failed:', error);
	}
	try {
		await refreshTopicCounts(db);
	} catch (error) {
		console.error('[cron] refreshTopicCounts failed:', error);
	}

	// Periodic global city membership/catalog; failures preserve the previous version.
	try {
		await refreshCitySnapshot(db);
	} catch (e) {
		console.error('[cron] refreshCitySnapshot failed:', e);
	}
	// Once a day: sessions nobody used for 400 days, and rows of logins that never finished.
	try {
		await pruneOAuthSessions(env.OAUTH_DB, startedAt);
	} catch (e) {
		console.error('[cron] pruneOAuthSessions failed:', e instanceof Error ? e.name : typeof e);
	}
	return new Response('OK');
};
