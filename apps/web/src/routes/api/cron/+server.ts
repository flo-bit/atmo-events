import { env } from 'cloudflare:workers';
import { ensureInit } from '#lib/contrail/index.js';
import { processBotMentions } from '#lib/bot/process-mentions.js';
import { refreshTopicCounts } from '#lib/server/topic-counts.js';
import { refreshCitySnapshot } from '#lib/server/cities.js';
import { syncEventStarterPacks } from '#lib/starter-packs/runtime.js';
import { pruneOAuthSessions } from '#lib/atproto/server/prune.js';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
	if (!env.CRON_SECRET || request.headers.get('X-Cron-Secret') !== env.CRON_SECRET) {
		return new Response('Unauthorized', { status: 401 });
	}
	const db = env.DB;
	// The other jobs can outlast the minute this tick belongs to.
	const startedAt = new Date();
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
