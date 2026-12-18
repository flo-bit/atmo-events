// Optional host recovery. Redemption and pending proof never need this key or table.
import { env } from 'cloudflare:workers';
import { isInviteId, verifyInvite, type InviteLinkInfo } from './invite-store';

export const COPY_SCHEMA = [
	`CREATE TABLE IF NOT EXISTS invite_copies (
	link_id TEXT PRIMARY KEY REFERENCES invite_links(id) ON DELETE CASCADE,
	key_version TEXT NOT NULL,
	iv TEXT NOT NULL,
	ciphertext TEXT NOT NULL
) WITHOUT ROWID`,
	`CREATE TRIGGER IF NOT EXISTS forget_invite_copy
AFTER UPDATE OF revoked_at ON invite_links WHEN NEW.revoked_at IS NOT NULL
BEGIN
	DELETE FROM invite_copies WHERE link_id = NEW.id;
END`
] as const;

type Address = { hostDid: string; eventKey: string; id: string };
const encoder = new TextEncoder();

function encode(bytes: ArrayBuffer | Uint8Array) {
	return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

function decode(value: string) {
	return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

// First key for writes, all for reads. Derive version IDs so reordering or replacing a key
// cannot silently reuse its ID. Never pass parsing errors (which may quote the input) on.
async function keyring() {
	const raw = env.INVITE_COPY_KEYS;
	if (!raw) return [];
	const values: unknown = JSON.parse(raw);
	if (!Array.isArray(values)) return [];
	return Promise.all(
		values.map(async (value: unknown) => {
			if (typeof value !== 'string' || value.length !== 44 || value === env.COOKIE_SECRET)
				throw new Error('Invalid invite key');
			const bytes = decode(value);
			if (bytes.length !== 32 || encode(bytes) !== value) throw new Error('Invalid invite key');
			const version = 'v1:' + encode(await crypto.subtle.digest('SHA-256', bytes));
			const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, [
				'encrypt',
				'decrypt'
			]);
			return { version, key };
		})
	);
}

function parameters(
	{ hostDid, eventKey, id }: Address,
	version: string,
	iv: Uint8Array<ArrayBuffer>
) {
	const additionalData = encoder.encode(
		JSON.stringify(['atmo-invite-copy', version, hostDid, eventKey, id])
	);
	return { name: 'AES-GCM', iv, additionalData, tagLength: 128 };
}

/** Only after creation. If recovery is off or fails, still give the host the original URL once.
 * A concurrent revocation either deletes the copy or prevents this insert. Never retry creation. */
export async function retainNewInvite(
	db: D1Database,
	address: Address,
	secret: string
): Promise<'saved' | 'unavailable'> {
	try {
		const [active] = await keyring();
		if (!active) return 'unavailable';
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const ciphertext = await crypto.subtle.encrypt(
			parameters(address, active.version, iv),
			active.key,
			encoder.encode(secret)
		);
		const result = await db
			.prepare(
				`INSERT INTO invite_copies (link_id, key_version, iv, ciphertext)
			 SELECT id, ?, ?, ? FROM invite_links
			 WHERE id = ? AND host_did = ? AND event_key = ? AND revoked_at IS NULL`
			)
			.bind(
				active.version,
				encode(iv),
				encode(ciphertext),
				address.id,
				address.hostDid,
				address.eventKey
			)
			.run();
		if (result.meta.changes === 1) return 'saved';
	} catch {
		// No logging of key material, link data or exceptions.
	}
	return 'unavailable';
}

/** No decryption, IV or ciphertext in a listing. Only an explicit copy authenticates the data. */
export async function recoveryStatus(
	db: D1Database,
	links: InviteLinkInfo[]
): Promise<InviteLinkInfo[]> {
	if (!links.length) return [];
	try {
		const keys = await keyring();
		if (keys.length) {
			const { results } = await db
				.prepare(
					`SELECT link_id, key_version FROM invite_copies WHERE link_id IN (${links.map(() => '?').join(',')})`
				)
				.bind(...links.map((link) => link.id))
				.all<{ link_id: string; key_version: string }>();
			return links.map((link) => {
				const row = results.find((row) => row.link_id === link.id);
				return {
					...link,
					recovery: !row
						? 'legacy'
						: keys.some((k) => k.version === row.key_version)
							? 'saved'
							: 'unavailable'
				};
			});
		}
	} catch {
		// A missing migration or malformed keyring must not hide revocable links.
	}
	return links.map((link) => ({ ...link, recovery: 'unavailable' }));
}

/** Caller already checked host access to this event. Check the live link both before decryption
 * and against the original verifier immediately before releasing the fragment. */
export async function recoverInvite(db: D1Database, address: Address): Promise<string | null> {
	const { id, hostDid, eventKey } = address;
	if (!isInviteId(id)) return null;
	try {
		const row = await db
			.prepare(
				`SELECT key_version, iv, ciphertext FROM invite_copies JOIN invite_links ON link_id = id
			 WHERE id = ? AND host_did = ? AND event_key = ? AND revoked_at IS NULL`
			)
			.bind(id, hostDid, eventKey)
			.first<{ key_version: string; iv: string; ciphertext: string }>();
		if (!row || row.iv.length !== 16 || row.ciphertext.length !== 80) return null;
		const found = (await keyring()).find((k) => k.version === row.key_version);
		if (!found) return null;
		const plaintext = await crypto.subtle.decrypt(
			parameters(address, found.version, decode(row.iv)),
			found.key,
			decode(row.ciphertext)
		);
		const secret = new TextDecoder().decode(plaintext);
		const live = await verifyInvite(db, id, secret);
		if (live?.hostDid === hostDid && live.eventKey === eventKey) return secret;
	} catch {
		// Missing, unreadable and unverified copies all fail closed.
	}
	return null;
}
