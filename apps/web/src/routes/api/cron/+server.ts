import { env } from 'cloudflare:workers';
import { ensureInit } from '#lib/contrail/index.js';
import { processBotMentions } from '#lib/bot/process-mentions.js';
import { refreshTopicCounts } from '#lib/server/topic-counts.js';
import { refreshCitySnapshot } from '#lib/server/cities.js';
import { syncEventStarterPacks } from '#lib/starter-packs/runtime.js';
import { groupsEnabled } from '#lib/groups/server/enabled.js';
import { storeNextEvents } from '#lib/groups/server/declared.js';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
	if (!env.CRON_SECRET || request.headers.get('X-Cron-Secret') !== env.CRON_SECRET) {
		return new Response('Unauthorized', { status: 401 });
	}
	const db = env.DB;
	try {
		await processBotMentions(env, db);
	} catch (error) {
		console.error('[bot] processBotMentions failed:', error);
	}

	let contrail: Awaited<ReturnType<typeof ensureInit>> | undefined;
	try {
		contrail = await ensureInit(db);
		// Contrail bounds retained records, identity updates, bytes and drain time,
		// and commits projection/checkpoints transactionally. No uncancelled race.
		await contrail.ingest({ maxDrainMs: 20_000, maxCandidates: 250 }, db);
	} catch (error) {
		console.error('[cron] ingest cycle failed:', error);
	}
	if (contrail) {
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
	return new Response('OK');
};
