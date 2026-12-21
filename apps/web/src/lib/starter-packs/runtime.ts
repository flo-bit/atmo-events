import { getBotHandle } from '#lib/bot/session.js';
import { getServerClient } from '#lib/contrail/index.js';
import { StarterPackService } from './service';
import { loadPackSource } from './source';
import { waitForPackIndex } from './indexed';
import { PackTimeout, withDeadline } from './deadline';
import { reportFailure, RepositoryRejection, type Stage } from './failure';

function service(bot: NonNullable<Awaited<ReturnType<typeof getBotHandle>>>, db: D1Database) {
	return new StarterPackService(bot.client, bot.did, (uri, signal) =>
		loadPackSource(getServerClient(db), bot.client, uri, signal)
	);
}

export async function getEventStarterPack(env: Cloudflare.Env, uri: string): Promise<string> {
	const bot = await getBotHandle(env);
	if (!bot) throw new Error('Starter packs are unavailable');
	try {
		const url = await service(bot, env.DB).getOrCreate(uri);
		await waitForPackIndex(bot.client, url);
		return url;
	} finally {
		await bot.flush();
	}
}

const REFRESH_INTERVAL_MS = 5 * 60_000;
const MAX_PACKS_PER_RUN = 5;
const WORK_MS = 30_000 - 3_000; // leave room for KV and credential flush
const MIN_START_MS = 5_000;
type Schedule = Record<string, { attempted: number; synced: number }>;
const time = (iso?: string) => Date.parse(iso ?? '') || 0;

// PasswordSession.login throws a ClientResponseError rather than returning an XRPC
// response. Only inspect the transport fields, never its message or description.
function loginFailure(error: unknown) {
	if (
		error instanceof Error &&
		'status' in error &&
		typeof error.status === 'number' &&
		'headers' in error &&
		error.headers instanceof Headers
	) {
		return new RepositoryRejection('login', {
			status: error.status,
			headers: error.headers,
			data: 'error' in error && typeof error.error === 'string' ? { error: error.error } : undefined
		});
	}
	return error;
}

async function extendCooldown(kv: KVNamespace, circuit: string, retryMs: number) {
	const delay = Math.max(REFRESH_INTERVAL_MS, retryMs);
	const until = Date.now() + delay;
	// Another run may have opened a longer cooldown since admission. Preserve
	// its deadline and TTL when visible. KV is eventually consistent, not CAS.
	if (((await kv.get<number>(circuit, 'json')) ?? 0) >= until) return;
	await kv.put(circuit, JSON.stringify(until), { expirationTtl: Math.ceil(delay / 1000) + 60 });
}

/** The PDS remains authoritative. KV holds only scheduling hints by deterministic mapping
 * key, not membership. Stale reads can cause duplicate checks, never bypass commit CAS.
 * Keep the circuit separate so a successful overlapping run cannot clear a rejection. */
export async function syncEventStarterPacks(env: Cloudflare.Env, db: D1Database): Promise<void> {
	if (!env.BOT_IDENTIFIER || !env.BOT_APP_PASSWORD) return;
	const stopAt = Date.now() + WORK_MS;
	const kv = env.BOT_SESSIONS;
	const key = `packs:v1:${env.BOT_IDENTIFIER}`;
	const circuit = `${key}:until`;
	const stats = {
		due: null as number | null,
		attempted: 0,
		synced: 0,
		failed: 0,
		deferred: 0,
		oldestAgeMs: 0,
		neverSynced: 0,
		stop: 'complete'
	};
	let stage: Stage = 'scheduler';
	let bot: Awaited<ReturnType<typeof getBotHandle>> = null;
	let pressure: StarterPackService['pressure'] | undefined;
	let failed = false;
	try {
		if (((await kv.get<number>(circuit, 'json')) ?? 0) > Date.now()) {
			stats.stop = 'cooldown';
			return;
		}
		const previous = (await kv.get<Schedule>(key, 'json')) ?? {};
		const next: Schedule = {};
		stage = 'login';
		try {
			bot = await getBotHandle(env);
			if (!bot) return;
			const packs = service(bot, db);
			pressure = packs.pressure;
			stage = 'mappings';
			if (Date.now() >= stopAt) throw new PackTimeout('run');
			await withDeadline('run', stopAt - Date.now(), undefined, async (signal) => {
				const mappings = await packs.mappings(signal);
				const now = Date.now();
				for (const mapping of mappings) {
					const prior = previous[mapping.key];
					const synced = Math.max(prior?.synced ?? 0, time(mapping.lastSyncedAt));
					if (!synced) stats.neverSynced++;
					stats.oldestAgeMs = Math.max(
						stats.oldestAgeMs,
						now - (synced || time(mapping.createdAt) || now)
					);
					next[mapping.key] = {
						synced,
						attempted: Math.max(prior?.attempted ?? 0, time(mapping.lastAttemptAt))
					};
				}
				const due = mappings
					.filter((m) => next[m.key].attempted <= now - REFRESH_INTERVAL_MS)
					.sort((a, b) => next[a.key].attempted - next[b.key].attempted);
				stats.due = due.length;
				let previousServerFailure: string | undefined;
				for (const mapping of due.slice(0, MAX_PACKS_PER_RUN)) {
					signal.throwIfAborted();
					if (stopAt - Date.now() < MIN_START_MS) {
						stats.stop = 'budget';
						if (!stats.attempted) failed = true;
						break;
					}
					stats.attempted++;
					const hint = next[mapping.key];
					try {
						await packs.reconcile(mapping.event, signal);
						previousServerFailure = undefined;
						hint.synced = Date.now();
						stats.synced++;
					} catch (error) {
						stats.failed++;
						stage = packs.stage;
						// A bare 5xx for one record or write may be deterministic for that
						// pack. Stop after two consecutive distinct failures, or immediately
						// for repository-wide requests, denial or explicit backpressure.
						if (error instanceof RepositoryRejection && error.shared) {
							if (
								error.category !== 'server' ||
								error.retryMs > 0 ||
								!['mapping', 'metadata', 'write'].includes(error.stage) ||
								(previousServerFailure !== undefined && previousServerFailure !== mapping.key)
							) {
								throw error;
							}
							previousServerFailure = mapping.key;
						} else previousServerFailure = undefined;
						signal.throwIfAborted();
						reportFailure(stage, error);
					} finally {
						hint.attempted = Date.now();
					}
				}
				if (stats.stop === 'complete' && stats.due > MAX_PACKS_PER_RUN) stats.stop = 'limit';
			});
		} catch (cause) {
			failed = true;
			const error = stage === 'login' ? loginFailure(cause) : cause;
			reportFailure(stage, error);
			stats.stop = 'failed';
			if (error instanceof RepositoryRejection && error.shared) {
				stats.stop = 'rejected';
				stage = 'scheduler';
				await extendCooldown(kv, circuit, error.retryMs);
			}
		} finally {
			if (stats.attempted) {
				stage = 'scheduler';
				await kv.put(key, JSON.stringify(next));
				stats.deferred = stats.failed;
			}
		}
	} catch (error) {
		failed = true;
		stats.stop = 'failed';
		reportFailure(stage, error);
	} finally {
		try {
			await bot?.flush();
		} catch (error) {
			failed = true;
			reportFailure('flush', error);
		}
		console.info({
			message: 'packs.run',
			...stats,
			...pressure,
			unstarted: stats.due === null ? null : stats.due - stats.attempted,
			oldestAgeMs: stats.due === null ? null : stats.oldestAgeMs,
			neverSynced: stats.due === null ? null : stats.neverSynced
		});
	}
	if (failed || stats.failed) throw new Error('Starter-pack refresh failed');
}
