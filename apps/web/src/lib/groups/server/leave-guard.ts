import { env } from 'cloudflare:workers';
import type { GroupReadInput, GroupReadView } from '@atmo-dev/contrail-groups';
import { GroupsError } from '@atmo-dev/groups';
import { currentRequest, readsOfThisRequest } from './request-reads';

// Store the guard before asking the host. An interrupted or ambiguous leave stays
// blocked across Worker restarts. Clear only that operation, after local repair.
const ready = new WeakSet<D1Database>();
// Reads of one request that start together (one per group in Your events) share one check, not
// one each. The check is a promise, and a promise belongs to the request that made it, so only
// that request waits on it: another request runs its own, as ensureInit does.
const checking = new WeakMap<object, WeakMap<D1Database, Promise<void>>>();
const schema = `CREATE TABLE IF NOT EXISTS rsvp_group_leaves (
	group_did TEXT NOT NULL, user_did TEXT NOT NULL, operation TEXT NOT NULL,
	started INTEGER NOT NULL, PRIMARY KEY (group_did, user_did, operation)
)`;
// A database that holds Spaces tables but no writer-format marker was written by an older
// version. The index refuses it without changing it (SpacesStorageLayoutError), but only when it
// first reads, which is after this table would have been added. Look first, and add nothing.
const oldLayout = `SELECT 1 FROM sqlite_master WHERE tbl_name GLOB 'spaces_*' AND NOT EXISTS (
	SELECT 1 FROM sqlite_master WHERE type='index' AND name GLOB 'idx_isolated_writer_v4_*') LIMIT 1`;
const pending = 'SELECT 1 FROM rsvp_group_leaves WHERE group_did=? AND user_did=? LIMIT 1';

export async function ensureLeaveGuard() {
	const db = env.GROUPS_DB;
	if (!db) throw new Error('Missing group database');
	if (!ready.has(db)) {
		const request = currentRequest();
		let mine = request && checking.get(request);
		if (request && !mine) checking.set(request, (mine = new WeakMap()));
		let running = mine?.get(db);
		if (!running) {
			running = (async () => {
				if (await db.prepare(oldLayout).first())
					throw new GroupsError('unavailable', 'Group storage holds an older layout');
				await db.prepare(schema).run();
				ready.add(db);
			})();
			if (mine) {
				mine.set(db, running);
				// Everyone waiting on a failed check gets its failure; the next call checks again.
				const done = () => mine.delete(db);
				running.then(done, done);
			}
		}
		await running;
	}
	return readsOfThisRequest(db);
}

export async function leavePending(group: string, userDid: string): Promise<boolean> {
	const db = await ensureLeaveGuard();
	return !!(await db.prepare(pending).bind(group, userDid).first());
}

/** After ensureLeaveGuard(), check in the same transaction as each calendar read. */
export function leaveGate(group: string, userDid: string) {
	return {
		also: (db) => [db.prepare(pending).bind(group, userDid)],
		gate: (view: Pick<GroupReadView, 'also'>) => view.also[0]?.length === 0
	} satisfies Pick<GroupReadInput, 'also' | 'gate'>;
}

/** No leave runs this long: the host call times out in seconds, and the local repair after it
 *  takes a few more. A guard this old belongs to a request that has ended. */
const LEAVE_RUNS_AT_MOST_MS = 15 * 60_000;
const UNCONFIRMED = 'unconfirmed:';

/** Guard a leave, and return how to end the guard:
 *  - `refused` (the default): the host did not take the leave. Clear this operation only.
 *  - `unconfirmed`: the leave ended without an answer the site can trust. Keep the guard, marked
 *    as no longer running, so the person's reads stay blocked.
 *  - `settled`: the host took the leave and access here was repaired. The person is out, so a
 *    guard that an earlier, unanswered leave left behind says nothing more and is cleared too:
 *    one marked unconfirmed, or one too old to be running. A guard another leave still running
 *    holds is kept, and so is one started later. */
export async function guardLeave(group: string, userDid: string) {
	const db = await ensureLeaveGuard();
	const operation = crypto.randomUUID();
	const started = Date.now();
	await db
		.prepare(
			'INSERT INTO rsvp_group_leaves (group_did, user_did, operation, started) VALUES (?, ?, ?, ?)'
		)
		.bind(group, userDid, operation, started)
		.run();
	return async (end: 'refused' | 'unconfirmed' | 'settled' = 'refused') => {
		if (end === 'unconfirmed')
			return db
				.prepare(
					'UPDATE rsvp_group_leaves SET operation=? WHERE group_did=? AND user_did=? AND operation=?'
				)
				.bind(UNCONFIRMED + operation, group, userDid, operation)
				.run();
		if (end === 'settled')
			return db
				.prepare(
					`DELETE FROM rsvp_group_leaves WHERE group_did=? AND user_did=? AND (operation=? OR
					(started<=? AND (substr(operation, 1, ${UNCONFIRMED.length})=? OR started<=?)))`
				)
				.bind(group, userDid, operation, started, UNCONFIRMED, started - LEAVE_RUNS_AT_MOST_MS)
				.run();
		return db
			.prepare('DELETE FROM rsvp_group_leaves WHERE group_did=? AND user_did=? AND operation=?')
			.bind(group, userDid, operation)
			.run();
	};
}
