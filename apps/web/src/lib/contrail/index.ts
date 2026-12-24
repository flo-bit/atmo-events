import { env, waitUntil } from 'cloudflare:workers';
import { Contrail, resolveProfiles } from '@atmo-dev/contrail';
import { createHandler } from '@atmo-dev/contrail/server';
import { Client } from '@atcute/client';
import { servedConfig } from '../contrail.config';
import { groupsEnabled } from '../groups/server/enabled';
import { moderationConfig } from '../moderation/config';
import { contrailNetwork } from '../atproto/network';
import { currentRequest, readsOfThisRequest } from '../groups/server/request-reads';

// Bind lazily: runtime bindings are unavailable during build/prerender. Cache by
// database rather than a global boolean.
const instances = new WeakMap<
	D1Database,
	{
		contrail: Contrail;
		handle: ReturnType<typeof createHandler>;
		/** Set once an init has finished. Never a promise: see ensureInit. */
		ready?: true;
	}
>();

function instance(db: D1Database) {
	let state = instances.get(db);
	if (!state) {
		const contrail = new Contrail({
			...servedConfig(groupsEnabled()),
			...contrailNetwork(),
			moderation: moderationConfig(env)
		});
		state = { contrail, handle: createHandler(contrail) };
		instances.set(db, state);
	}
	return state;
}

/** The init a request has started, per database: what the request's other callers wait on. */
const startedByRequest = new WeakMap<object, WeakMap<D1Database, Promise<Contrail>>>();

/**
 * Every request runs its own init until one has finished in this isolate. They must not wait on
 * one shared promise: a promise belongs to the request that made it, and when that request ends
 * first (its client went away, or it failed elsewhere) the promise never settles for the others.
 * Each of them then fails with "This promise was created by a request that has since ended",
 * and nothing resets the promise for the requests after them. An init against an up-to-date
 * schema is a few reads, and running it twice at once is what separate isolates do anyway.
 *
 * Within one request there is no such risk, and a page that makes several reads at once on a
 * new isolate (a group page makes four) would run the init that many times, each a few queries
 * of the 50 a Worker may make on the free plan. So the callers of one request share its init.
 */
export async function ensureInit(db: D1Database): Promise<Contrail> {
	const state = instance(db);
	if (state.ready) return state.contrail;
	const request = currentRequest();
	const started = request ? startedByRequest.get(request)?.get(db) : undefined;
	if (started) return started;
	const running = (async () => {
		const init = state.contrail.init(db);
		// contrail keeps this promise for its own entry points (ingest, backfill), which wait on
		// it from other requests. Let it settle even when this request is over before it does.
		waitUntil(init.catch(() => {}));
		await init;
		state.ready = true;
		return state.contrail;
	})();
	if (request) {
		let mine = startedByRequest.get(request);
		if (!mine) startedByRequest.set(request, (mine = new WeakMap()));
		const own = mine;
		own.set(db, running);
		// A failed init is not kept: the next caller of this request asks again.
		running.catch(() => {
			if (own.get(db) === running) own.delete(db);
		});
	}
	return running;
}

/** Anonymous public queries routed in-process, with no HTTP roundtrip. Private
 * report operations use separate session-authenticated remote functions.
 *
 * With `shareReads`, the reads this request's queries start in the same turn go to D1 as one
 * batch, which counts as one query of the 50 a Worker may make on the free plan (see coalesce.ts).
 * For a page that asks several queries at once, whose steps are alike: a group page's three event
 * lists make the same three reads, in the same turns. Never shared with another request. */
export function getServerClient(db: D1Database, options: { shareReads?: boolean } = {}) {
	return new Client({
		handler: async (pathname, init) => {
			await ensureInit(db);
			return instance(db).handle(
				new Request(new URL(pathname, 'http://localhost'), init),
				options.shareReads ? readsOfThisRequest(db) : db
			);
		}
	});
}

export async function handleContrailRequest(request: Request, db: D1Database): Promise<Response> {
	await ensureInit(db);
	return instance(db).handle(request, db);
}

/** Public profiles for several people in one pass over the index, the way a list's authors get
 *  theirs: hidden accounts are left out, and a profile it hasn't seen is fetched once from the
 *  person's server, with its absence remembered for a while. */
export async function profilesOf(
	db: D1Database,
	dids: string[],
	options: { indexedOnly?: boolean } = {}
) {
	const contrail = await ensureInit(db);
	return resolveProfiles(db, contrail.config, dids, options);
}
