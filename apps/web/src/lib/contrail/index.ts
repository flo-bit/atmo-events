import { env, waitUntil } from 'cloudflare:workers';
import { Contrail, resolveProfiles } from '@atmo-dev/contrail';
import { createHandler } from '@atmo-dev/contrail/server';
import { Client } from '@atcute/client';
import { servedConfig } from '../contrail.config';
import { groupsEnabled } from '../groups/server/enabled';
import { moderatorDids } from '../moderation/config';
import { contrailNetwork } from '../atproto/network';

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
			moderation: { moderators: moderatorDids(env.MODERATOR_DIDS), reports: false }
		});
		state = { contrail, handle: createHandler(contrail) };
		instances.set(db, state);
	}
	return state;
}

/**
 * Every request runs its own init until one has finished in this isolate. They must not wait on
 * one shared promise: a promise belongs to the request that made it, and when that request ends
 * first (its client went away, or it failed elsewhere) the promise never settles for the others.
 * Each of them then fails with "This promise was created by a request that has since ended",
 * and nothing resets the promise for the requests after them. An init against an up-to-date
 * schema is a few reads, and running it twice at once is what separate isolates do anyway.
 */
export async function ensureInit(db: D1Database): Promise<Contrail> {
	const state = instance(db);
	if (!state.ready) {
		const init = state.contrail.init(db);
		// contrail keeps this promise for its own entry points (ingest, backfill), which wait on
		// it from other requests. Let it settle even when this request is over before it does.
		waitUntil(init.catch(() => {}));
		await init;
		state.ready = true;
	}
	return state.contrail;
}

/** Anonymous public queries routed in-process, with no HTTP roundtrip. Private
 * report operations use separate session-authenticated remote functions. */
export function getServerClient(db: D1Database) {
	return new Client({
		handler: async (pathname, init) => {
			await ensureInit(db);
			return instance(db).handle(new Request(new URL(pathname, 'http://localhost'), init), db);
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
