import { env, waitUntil } from 'cloudflare:workers';
import { getServingSourcePosition } from '@atmo-dev/contrail';
import { ensureInit } from '#lib/contrail/index.js';
import { classifyCronFailure } from '#lib/contrail/ingest-failure.js';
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
import { catchUpDeclarations } from '#lib/groups/server/declaration-catchup.js';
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

/**
 * A checkpoint this old means ingestion has made no progress for half an hour, whatever the
 * phases report: a drain that receives nothing succeeds and saves nothing. See
 * docs/ingest-monitoring.md.
 */
const CHECKPOINT_STALE_MS = 30 * 60_000;

type Timing = { startMs: number; elapsedMs: number; status: 'ok' | 'failed' };
/** `missing`: no checkpoint has been saved yet. `unknown`: it could not be read this tick. */
type CheckpointState = 'fresh' | 'stale' | 'missing' | 'unknown';

export const POST: RequestHandler = async ({ request }) => {
	if (!env.CRON_SECRET || request.headers.get('X-Cron-Secret') !== env.CRON_SECRET) {
		return new Response('Unauthorized', { status: 401 });
	}
	const db = env.DB;
	const startedAtMs = Date.now();
	const phases: Record<string, Timing> = {};
	// One small summary per tick. Time the actual awaited work, not the configured budget.
	// A phase returning normally includes no-ops (e.g. another worker holds its lease).
	async function run<T>(phase: string, work: () => Promise<T>): Promise<T | undefined> {
		const start = Date.now();
		let status: Timing['status'] = 'ok';
		try {
			return await work();
		} catch (error) {
			status = 'failed';
			// Provider errors can contain identifiers and payloads. Keep only a fixed category, and
			// for a refused stream its HTTP status. Reading the error never throws.
			const detail = classifyCronFailure(phase, error);
			console.error({ message: 'cron.failed', startedAtMs, phase, ...detail });
		} finally {
			phases[phase] = { startMs: start - startedAtMs, elapsedMs: Date.now() - start, status };
		}
	}

	// Never cut off a mention under way. Report its actual finish separately if we stop waiting.
	const bot = run('bot', () => processBotMentions(env, db));
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<'late'>((resolve) => {
		timer = setTimeout(() => resolve('late'), BOT_WAIT_MS);
	});
	const botDeferred = (await Promise.race([bot, late])) === 'late';
	clearTimeout(timer);
	if (botDeferred) {
		waitUntil(
			bot.then(() => console.info({ message: 'cron.bot-finished', startedAtMs, ...phases.bot }))
		);
	}

	const contrail = await run('init', () => ensureInit(db));
	let checkpointWriteAgeMs: number | null = null;
	let checkpointState: CheckpointState = 'unknown';
	if (contrail) {
		// Contrail bounds the drain and commits projection/checkpoints transactionally. No uncancelled race.
		await run('ingest', () =>
			contrail.ingest({ maxDrainMs: 20_000, maxCandidates: INGEST_MAX_CANDIDATES }, db)
		);
		// A sequence cursor isn't a timestamp. Measure the age of the persisted write, not source lag.
		const position = await run('checkpoint', () => getServingSourcePosition(db));
		if (position === null) checkpointState = 'missing';
		else if (position && Number.isFinite(position.updatedAt)) {
			checkpointWriteAgeMs = Math.max(0, Date.now() - position.updatedAt);
			checkpointState = checkpointWriteAgeMs >= CHECKPOINT_STALE_MS ? 'stale' : 'fresh';
		}
		await run('indexes', () => ensureEventIndexes(db));
		await run('backfill', () => contrail.retryBackfill({ maxAccounts: 5 }, db));
		if (groupsEnabled()) {
			await run('groups', () => storeNextEvents(db, new Date().toISOString()));
		}
	}
	// Collapse copies before the counts and snapshots that leave them out.
	await run('duplicates', () => refreshEventDuplicates(db));
	await run('packs', () => syncEventStarterPacks(env, db));
	await run('topics', () => refreshTopicCounts(db));
	await run('cities', () => refreshCitySnapshot(db));
	await run('prune', () => pruneOAuthSessions(env.OAUTH_DB, new Date(startedAtMs)));
	// Last, so the jobs above keep their share of the 50 database queries and 50 requests a tick
	// may make: this one takes what is left, and a few accounts a tick is enough. Groups made
	// before groups were on, which Jetstream never carried to the index.
	if (contrail && groupsEnabled())
		await run('declarations', () => catchUpDeclarations(contrail, db));
	if (contrail && groupsEnabled() && env.GROUP_DIRECTORY === 'true')
		await run('directory', async () =>
			(await import('#lib/groups/server/directory.js')).refreshDirectory(db)
		);
	console.info({
		message: 'cron.tick',
		startedAtMs,
		elapsedMs: Date.now() - startedAtMs,
		botDeferred,
		checkpointWriteAgeMs,
		checkpointState,
		phases
	});
	return new Response('OK');
};
