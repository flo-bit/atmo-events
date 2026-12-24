// Bringing the declaration index up to date with the groups that already exist. The index learns
// of a declaration from Jetstream, from when the scheduled job starts reading it, and indexes none
// while groups are off. So every group made before they were turned on is missing, and shows as
// "Group not found" until the index is told of it. The relay lists the accounts that hold a
// declaration, and this walks that list a few accounts a tick, asking the index for each
// declaration it lacks, then starts again a day later for anything Jetstream missed.
import { recordsTableName, type Contrail, type Database } from '@atmo-dev/contrail';
import { DECLARATION_COLLECTION, declarationUri } from '../ids';
import { CATCHUP, ensureGroupSchema } from './declared';

/** Accounts one tick takes from the relay. Each one the index lacks costs a lookup of its DID
 *  document and a read of its record, two requests and two database queries or so, and the tick
 *  has the 50 requests and 50 queries a Worker on the free plan may make, with the other jobs in
 *  it. Five a tick is about 12 requests and 20 queries, and a few hundred groups take an hour. */
export const CATCHUP_PAGE = 5;
/** How long after a walk reached the end the next one starts. */
export const CATCHUP_EVERY_MS = 24 * 60 * 60 * 1000;
const RELAY_WAIT_MS = 5000;
/** What is taken as a DID from a relay: the syntax, and no longer than this. */
const DID = /^did:[a-z]+:[a-zA-Z0-9._:%-]*[a-zA-Z0-9._-]$/;
const DID_MAX = 512;

const DECLARATIONS = recordsTableName('declaration');

/** The relay answered, and not with a list. */
class RelayRefused extends Error {
	constructor(readonly status: number) {
		super(`the relay answered ${status}`);
	}
}

/** An answer that repeating the same ask will not change: the relay refuses what was asked, as it
 *  does for a cursor it no longer knows. Not a busy relay (429) or one that is down (5xx). */
const refusesAsk = (e: unknown) =>
	e instanceof RelayRefused && e.status >= 400 && e.status < 500 && e.status !== 429;

interface RelayPage {
	dids: string[];
	cursor: string | null;
}

/** One page of the accounts the relay lists with a declaration. Throws when it does not answer. */
async function relayPage(relay: string, cursor: string | null): Promise<RelayPage> {
	const url = new URL('/xrpc/com.atproto.sync.listReposByCollection', relay);
	url.searchParams.set('collection', DECLARATION_COLLECTION);
	url.searchParams.set('limit', String(CATCHUP_PAGE));
	if (cursor) url.searchParams.set('cursor', cursor);
	const res = await fetch(url, { signal: AbortSignal.timeout(RELAY_WAIT_MS) });
	if (!res.ok) throw new RelayRefused(res.status);
	const body = (await res.json()) as { repos?: { did?: unknown }[]; cursor?: unknown };
	if (!Array.isArray(body.repos)) throw new Error('the relay answered with no list of accounts');
	return {
		dids: body.repos
			.map((repo) => repo?.did)
			.filter(
				(did): did is string => typeof did === 'string' && did.length <= DID_MAX && DID.test(did)
			),
		cursor: typeof body.cursor === 'string' && body.cursor ? body.cursor : null
	};
}

/** One tick of the catch-up, with groups on: the next few accounts the relay lists, whose
 *  declaration the index is asked for unless it already holds it. The place is kept, so a tick
 *  that fails or is cut short repeats nothing already done, and past the end of the list nothing
 *  runs until a day after it was reached. An account whose record could not be read is not
 *  retried at once; the next walk asks again. Throws when the relay or the database cannot say. */
export async function catchUpDeclarations(
	contrail: Pick<Contrail, 'notify'> & { config: Pick<Contrail['config'], 'relays'> },
	db: Database,
	now = Date.now()
): Promise<void> {
	// The relay contrail itself discovers from, so a test network names its own.
	const relay = contrail.config.relays?.[0];
	if (!relay) return;
	await ensureGroupSchema(db);
	const state = await db
		.prepare(`SELECT cursor, done_at FROM ${CATCHUP} WHERE relay = ?`)
		.bind(relay)
		.first<{ cursor: string | null; done_at: number | null }>();
	let cursor = state?.cursor ?? null;
	if (state?.done_at != null) {
		if (now - state.done_at < CATCHUP_EVERY_MS) return;
		cursor = null;
	}

	let page: RelayPage;
	try {
		page = await relayPage(relay, cursor);
	} catch (e) {
		// A cursor the relay no longer takes would be asked for every tick for ever, so the walk
		// starts again from the first account. Any other failure keeps the place for the next tick.
		if (cursor === null || !refusesAsk(e)) throw e;
		console.warn(
			`[groups] the relay refused the place in the walk (${(e as RelayRefused).status})`
		);
		await db
			.prepare(`UPDATE ${CATCHUP} SET cursor = NULL, done_at = NULL WHERE relay = ?`)
			.bind(relay)
			.run();
		return;
	}
	if (page.dids.length > 0) {
		const uris = page.dids.map(declarationUri);
		const held = await db
			.prepare(`SELECT uri FROM ${DECLARATIONS} WHERE uri IN (${uris.map(() => '?').join(', ')})`)
			.bind(...uris)
			.all<{ uri: string }>();
		const have = new Set((held.results ?? []).map((row) => row.uri));
		const missing = uris.filter((uri) => !have.has(uri));
		if (missing.length > 0) {
			const result = await contrail.notify(missing, db);
			if (result.errors?.length) {
				console.warn(
					`[groups] the index could not take ${result.errors.length} of ${missing.length} declarations`
				);
			}
		}
	}
	await db
		.prepare(
			`INSERT INTO ${CATCHUP} (relay, cursor, done_at) VALUES (?, ?, ?)
			ON CONFLICT (relay) DO UPDATE SET cursor = excluded.cursor, done_at = excluded.done_at`
		)
		.bind(relay, page.cursor, page.cursor ? null : now)
		.run();
}
