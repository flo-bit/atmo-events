import migration from '../../../../migrations/invites/0002_guest_responses.sql?raw';
import type { VerifiedInvite } from './invite-store';

export const GUEST_SCHEMA = migration
	.split(';')
	.map((sql) => sql.trim())
	.filter(Boolean);
export const MAX_RESPONSES = 100;

// Offers and guest operations always require the current version, even across host edits.
export async function enabledFor(
	db: D1Database,
	{ hostDid, eventKey }: VerifiedInvite,
	cid: string
) {
	return !!(await db
		.prepare('SELECT 1 FROM guest_settings WHERE host_did=? AND event_key=? AND event_cid=?')
		.bind(hostDid, eventKey, cid)
		.first());
}

export async function setEnabled(
	db: D1Database,
	{ hostDid, eventKey }: VerifiedInvite,
	cid: string | null
) {
	if (cid)
		await db
			.prepare('INSERT OR REPLACE INTO guest_settings VALUES (?, ?, ?)')
			.bind(hostDid, eventKey, cid)
			.run();
	else
		await db
			.prepare('DELETE FROM guest_settings WHERE host_did=? AND event_key=?')
			.bind(hostDid, eventKey)
			.run();
}

/** Reverting a design can reproduce an old CID exactly. Retire a mismatched opt-in
 * before writing. After success, never upsert: a disable or deletion can race the save. */
export async function prepareReplyEdit(
	db: D1Database,
	host: string,
	key: string,
	previous: string
) {
	await db
		.prepare('DELETE FROM guest_settings WHERE host_did=? AND event_key=? AND event_cid<>?')
		.bind(host, key, previous)
		.run();
	return async (cid: unknown) => {
		if (typeof cid !== 'string' || !cid || cid === previous) return;
		await db
			.prepare(
				'UPDATE guest_settings SET event_cid=? WHERE host_did=? AND event_key=? AND event_cid=?'
			)
			.bind(cid, host, key, previous)
			.run();
	};
}

/** Forget a previous generation at this address, including any receipt reservations. */
export async function forgetReplies(db: D1Database, host: string, key: string) {
	await db.batch(
		['guest_settings', 'guest_slots'].map((table) =>
			db.prepare(`DELETE FROM ${table} WHERE host_did=? AND event_key=?`).bind(host, key)
		)
	);
}

// One random browser secret. Its digest is different for each event and never leaves
// INVITES_DB. Space readers see an unrelated random record key, not a proof of ownership.
export async function receiptHash(secret: string, { hostDid, eventKey }: VerifiedInvite) {
	const data = new TextEncoder().encode(JSON.stringify(['guest-v1', hostDid, eventKey, secret]));
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
	return btoa(String.fromCharCode(...digest));
}

export async function replyKeys(db: D1Database, { hostDid, eventKey }: VerifiedInvite) {
	const rows = await db
		.prepare('SELECT rkey FROM guest_slots WHERE host_did=? AND event_key=?')
		.bind(hostDid, eventKey)
		.all<{ rkey: string }>();
	return new Set(rows.results.map((row) => row.rkey));
}

export async function slot(db: D1Database, { hostDid, eventKey }: VerifiedInvite, hash: string) {
	return (
		await db
			.prepare('SELECT rkey FROM guest_slots WHERE host_did=? AND event_key=? AND receipt_hash=?')
			.bind(hostDid, eventKey, hash)
			.first<{ rkey: string }>()
	)?.rkey;
}

// Allocate before the PDS write. Even on a lost response the same browser retries at the
// same key. A single conditional INSERT bounds concurrent first answers across all links.
export async function reserve(db: D1Database, event: VerifiedInvite, hash: string, cid: string) {
	const { hostDid, eventKey } = event;
	await db
		.prepare(
			`INSERT OR IGNORE INTO guest_slots (host_did,event_key,receipt_hash,rkey)
		SELECT host_did,event_key,?,? FROM guest_settings
		WHERE host_did=? AND event_key=? AND event_cid=? AND
		(SELECT count(*) FROM guest_slots WHERE host_did=? AND event_key=?) < ?`
		)
		.bind(hash, crypto.randomUUID(), hostDid, eventKey, cid, hostDid, eventKey, MAX_RESPONSES)
		.run();
	return slot(db, event, hash);
}

// Serialize edits and removals across isolates. Longer than the guarded session's entire
// request budget; release only our lease. Unknown keys never reach a PDS write.
export async function withSlot<T>(
	db: D1Database,
	{ hostDid, eventKey }: VerifiedInvite,
	key: string,
	remove: boolean,
	operation: () => Promise<T>
) {
	const now = Date.now();
	const until = now + 60_000;
	const locked = await db
		.prepare(
			'UPDATE guest_slots SET lease_until=? WHERE host_did=? AND event_key=? AND rkey=? AND lease_until<=?'
		)
		.bind(until, hostDid, eventKey, key, now)
		.run();
	if (locked.meta.changes !== 1) throw new Error('Guest response unavailable');
	let done = false;
	try {
		const result = await operation();
		done = true;
		return result;
	} finally {
		const release =
			done && remove ? 'DELETE FROM guest_slots' : 'UPDATE guest_slots SET lease_until=0';
		await db.prepare(`${release} WHERE rkey=? AND lease_until=?`).bind(key, until).run();
	}
}
