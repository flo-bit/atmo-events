// Invite links to private events, as atmo keeps them: in a D1 database of their own (INVITES_DB),
// one row per link. A link is `/invite/{id}#{secret}`. The secret is 256 random bits, made here and
// verified only by SHA-256. Optional encrypted copies for the host live separately in invite-copies.ts.
// Nothing here logs an id, a secret or a verifier.

/** The table, as migrations/invites creates it in the deployed database (a test keeps the two the
 *  same). The Worker creates it itself only in local development (./invites-db.ts). */
export const INVITE_SCHEMA = [
	`CREATE TABLE IF NOT EXISTS invite_links (
	id TEXT PRIMARY KEY,
	verifier TEXT NOT NULL,
	host_did TEXT NOT NULL,
	event_key TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	revoked_at INTEGER
) WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS invite_links_event ON invite_links (host_did, event_key, revoked_at)`
] as const;

/** A link's id, in its address: 128 random bits. It selects a link and proves nothing. */
const ID = /^[A-Za-z0-9_-]{22}$/;
/** A link's secret, in the address's fragment: 256 random bits. */
const SECRET = /^[A-Za-z0-9_-]{43}$/;

export function isInviteId(value: unknown): value is string {
	return typeof value === 'string' && ID.test(value);
}

export function isInviteSecret(value: unknown): value is string {
	return typeof value === 'string' && SECRET.test(value);
}

/** More links than this on one event are refused, so a host's list stays one they can read. */
export const MAX_ACTIVE_LINKS = 10;

function base64url(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function random(bytes: number): string {
	return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** SHA-256 over the link's id and its secret, so a verifier stands for that one link only. The
 *  secret has 256 bits of its own, so no slow hash or salt is needed against guessing. */
async function verifierBytes(id: string, secret: string): Promise<Uint8Array> {
	const data = new TextEncoder().encode(`atmo-invite:${id}:${secret}`);
	return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

/** Every byte is compared, whatever differs, so the time taken says nothing about where. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
	let diff = a.length ^ b.length;
	const length = Math.max(a.length, b.length);
	for (let i = 0; i < length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
	return diff === 0;
}

function fromBase64url(value: string): Uint8Array {
	try {
		const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
		return Uint8Array.from(binary, (char) => char.charCodeAt(0));
	} catch {
		return new Uint8Array();
	}
}

/** A link whose secret was proven in this request. The only thing the host's session is ever used
 *  for on someone else's behalf is named by one of these (./invite-host.ts), and only `verifyInvite`
 *  makes them. */
export interface VerifiedInvite {
	readonly hostDid: string;
	readonly eventKey: string;
}

/** Each verified link's id and stored verifier, kept beside it and never handed out. */
const verified = new WeakMap<VerifiedInvite, { id: string; verifier: string }>();

export function isVerifiedInvite(value: unknown): value is VerifiedInvite {
	return typeof value === 'object' && value !== null && verified.has(value as VerifiedInvite);
}

interface InviteRow {
	verifier: string;
	host_did: string;
	event_key: string;
	revoked_at: number | null;
}

function readRow(db: D1Database, id: string): Promise<InviteRow | null> {
	return db
		.prepare('SELECT verifier, host_did, event_key, revoked_at FROM invite_links WHERE id = ?')
		.bind(id)
		.first<InviteRow>();
}

function verifiedInvite(id: string, row: InviteRow): VerifiedInvite {
	const invite: VerifiedInvite = Object.freeze({ hostDid: row.host_did, eventKey: row.event_key });
	verified.set(invite, { id, verifier: row.verifier });
	return invite;
}

/** Compared against when no link has the id, so an unknown id costs the same work as a wrong
 *  secret. Nothing hashes to it. */
const NO_VERIFIER = new Uint8Array(32);

/** The link with this id, if `secret` is its secret and it was not revoked. Null for an id or a
 *  secret that is malformed, unknown, wrong or revoked alike: a caller cannot tell which, and must
 *  not say. Throws only when the database could not be read. */
export async function verifyInvite(
	db: D1Database,
	id: unknown,
	secret: unknown
): Promise<VerifiedInvite | null> {
	if (!isInviteId(id) || !isInviteSecret(secret)) return null;
	const row = await readRow(db, id);
	const given = await verifierBytes(id, secret);
	const matches = constantTimeEqual(given, row ? fromBase64url(row.verifier) : NO_VERIFIER);
	if (!row || !matches || row.revoked_at !== null) return null;
	return verifiedInvite(id, row);
}

// A pending invitation: proof, kept in the browser that opened a link, that it showed the link's
// secret a short while ago. The address's fragment does not survive a sign-in, and the secret must
// not travel in any address, so the page that comes back from one shows this instead. It is a MAC
// under the app's cookie secret over the link's id, an expiry and the link's stored verifier: it
// holds no secret, works for that one link only, stops with the link, and cannot be made by
// someone who reads the database.

/** Long enough to sign in or make an account, and to be asked for a permission after that. */
export const PENDING_MAX_AGE_SECONDS = 30 * 60;

const PENDING = /^(\d{1,16})\.([A-Za-z0-9_-]{43})$/;

async function pendingMac(key: string, id: string, expires: number, verifier: string) {
	const hmac = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(key),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);
	const data = new TextEncoder().encode(`atmo-invite-pending\n${id}\n${expires}\n${verifier}`);
	return new Uint8Array(await crypto.subtle.sign('HMAC', hmac, data));
}

function requireKey(key: string | undefined): string {
	if (!key || key.length < 32) throw new Error('no cookie secret to sign a pending invitation');
	return key;
}

/** For a link verified in this request. */
export async function pendingToken(
	invite: VerifiedInvite,
	key: string | undefined,
	now = Date.now()
): Promise<string> {
	const row = verified.get(invite);
	if (!row) throw new TypeError('not a verified invite');
	const expires = now + PENDING_MAX_AGE_SECONDS * 1000;
	return `${expires}.${base64url(await pendingMac(requireKey(key), row.id, expires, row.verifier))}`;
}

/** As `verifyInvite`, with a pending invitation in place of the secret. Null alike for one that is
 *  malformed, expired, for another link or forged, and for a link that is unknown or revoked. */
export async function verifyPendingInvite(
	db: D1Database,
	id: unknown,
	token: unknown,
	key: string | undefined,
	now = Date.now()
): Promise<VerifiedInvite | null> {
	const match = typeof token === 'string' ? PENDING.exec(token) : null;
	if (!isInviteId(id) || !match) return null;
	const expires = Number(match[1]);
	const row = await readRow(db, id);
	const expected = await pendingMac(requireKey(key), id, expires, row?.verifier ?? '');
	const matches = constantTimeEqual(fromBase64url(match[2]), expected);
	if (!row || !matches || row.revoked_at !== null || expires <= now) return null;
	return verifiedInvite(id, row);
}

export class TooManyInviteLinks extends Error {
	constructor() {
		super('too many invite links');
		this.name = 'TooManyInviteLinks';
	}
}

/** A new link to the host's event. Only its verifier is kept in this table. The caller has
 *  decided that `hostDid` is the person asking and that the event is theirs. */
export async function createInvite(
	db: D1Database,
	input: { hostDid: string; eventKey: string },
	now = Date.now()
): Promise<{ id: string; secret: string; createdAt: number }> {
	const id = random(16);
	const secret = random(32);
	// One statement, so two requests at once cannot both take the last place.
	const inserted = await db
		.prepare(
			`INSERT INTO invite_links (id, verifier, host_did, event_key, created_at)
			 SELECT ?, ?, ?, ?, ?
			 WHERE (SELECT COUNT(*) FROM invite_links
			        WHERE host_did = ? AND event_key = ? AND revoked_at IS NULL) < ?`
		)
		.bind(
			id,
			base64url(await verifierBytes(id, secret)),
			input.hostDid,
			input.eventKey,
			now,
			input.hostDid,
			input.eventKey,
			MAX_ACTIVE_LINKS
		)
		.run();
	if (inserted.meta.changes === 0) throw new TooManyInviteLinks();
	return { id, secret, createdAt: now };
}

export interface InviteLinkInfo {
	id: string;
	createdAt: number;
	recovery?: 'saved' | 'legacy' | 'unavailable';
}

/** The links to one of the host's events that still work, newest first. For the host alone. */
export async function listInvites(
	db: D1Database,
	input: { hostDid: string; eventKey: string }
): Promise<InviteLinkInfo[]> {
	const { results } = await db
		.prepare(
			`SELECT id, created_at FROM invite_links
			 WHERE host_did = ? AND event_key = ? AND revoked_at IS NULL
			 ORDER BY created_at DESC, id LIMIT ?`
		)
		.bind(input.hostDid, input.eventKey, MAX_ACTIVE_LINKS)
		.all<{ id: string; created_at: number }>();
	return results.map((row) => ({ id: row.id, createdAt: row.created_at }));
}

/** Stops a link of the host's own from working for anyone new; with no `id`, every link to the
 *  event. Someone else's link, an unknown one and one already revoked are left as they are. */
export async function revokeInvites(
	db: D1Database,
	input: { hostDid: string; eventKey: string; id?: string },
	now = Date.now()
): Promise<void> {
	const one = input.id === undefined ? '' : ' AND id = ?';
	await db
		.prepare(
			`UPDATE invite_links SET revoked_at = ?
			 WHERE host_did = ? AND event_key = ? AND revoked_at IS NULL${one}`
		)
		.bind(now, input.hostDid, input.eventKey, ...(input.id === undefined ? [] : [input.id]))
		.run();
}
