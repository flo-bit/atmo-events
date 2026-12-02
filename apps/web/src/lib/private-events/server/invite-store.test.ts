import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
	constantTimeEqual,
	createInvite,
	INVITE_SCHEMA,
	isVerifiedInvite,
	listInvites,
	MAX_ACTIVE_LINKS,
	PENDING_MAX_AGE_SECONDS,
	pendingToken,
	revokeInvites,
	TooManyInviteLinks,
	verifyInvite,
	verifyPendingInvite
} from './invite-store';
import { inviteTestDb } from './invite-test-db';

const HOST = 'did:plc:hosthosthosthosthosthost';
const OTHER = 'did:plc:otherotherotherotherothe';
const EVENT = { hostDid: HOST, eventKey: '3lzzzzzzzzzzz' };
const KEY = 'k'.repeat(64);

describe('an invite link, as stored', () => {
	it('is the table the migration creates in the deployed database', () => {
		const migration = readFileSync(
			new URL('../../../../migrations/invites/0001_invite_links.sql', import.meta.url),
			'utf8'
		);
		const statements = migration
			.split('\n')
			.filter((line) => !line.startsWith('--'))
			.join('\n')
			.split(';')
			.map((sql) => sql.trim())
			.filter(Boolean);
		expect(statements).toEqual([...INVITE_SCHEMA]);
	});

	it('gets 128 random bits of id and 256 of secret, and keeps only a verifier', async () => {
		const { db, sqlite } = inviteTestDb();
		const made = await createInvite(db, EVENT, 1000);
		expect(made.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
		expect(made.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
		const other = await createInvite(db, EVENT, 1000);
		expect(other.id).not.toBe(made.id);
		expect(other.secret).not.toBe(made.secret);

		const rows = sqlite.prepare('SELECT * FROM invite_links ORDER BY id').all();
		expect(rows).toHaveLength(2);
		expect(JSON.stringify(rows)).not.toContain(made.secret);
		const row = sqlite.prepare('SELECT * FROM invite_links WHERE id = ?').get(made.id);
		expect(row).toEqual({
			id: made.id,
			verifier: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
			host_did: HOST,
			event_key: EVENT.eventKey,
			created_at: 1000,
			revoked_at: null
		});
		// SHA-256 over the id and the secret.
		const digest = await crypto.subtle.digest(
			'SHA-256',
			new TextEncoder().encode(`atmo-invite:${made.id}:${made.secret}`)
		);
		expect(Buffer.from(String(row!.verifier), 'base64url')).toEqual(Buffer.from(digest));
	});

	it('is found by its id and proven by its secret', async () => {
		const { db } = inviteTestDb();
		const made = await createInvite(db, EVENT);
		const invite = await verifyInvite(db, made.id, made.secret);
		expect(invite).toEqual(EVENT);
		expect(isVerifiedInvite(invite)).toBe(true);
		expect(Object.isFrozen(invite)).toBe(true);
	});

	it('answers null alike for a wrong, unknown, malformed and revoked link', async () => {
		const { db } = inviteTestDb();
		const made = await createInvite(db, EVENT);
		const second = await createInvite(db, EVENT);
		const flipped = made.secret.slice(0, -1) + (made.secret.endsWith('A') ? 'B' : 'A');
		expect(await verifyInvite(db, made.id, flipped)).toBeNull();
		// Another link's secret is not this one's.
		expect(await verifyInvite(db, made.id, second.secret)).toBeNull();
		expect(await verifyInvite(db, 'A'.repeat(22), made.secret)).toBeNull();
		for (const [id, secret] of [
			[made.id, ''],
			[made.id, made.secret + 'A'],
			[made.id, null],
			[made.id, { toString: () => made.secret }],
			['', made.secret],
			[`${made.id}'--`, made.secret],
			[undefined, made.secret]
		]) {
			expect(await verifyInvite(db, id, secret)).toBeNull();
		}
		await revokeInvites(db, { ...EVENT, id: made.id });
		expect(await verifyInvite(db, made.id, made.secret)).toBeNull();
		expect(await verifyInvite(db, second.id, second.secret)).toEqual(EVENT);
	});

	it('asks the database nothing for what is not an id and a secret', async () => {
		const { db, queries } = inviteTestDb();
		await verifyInvite(db, 'short', 'A'.repeat(43));
		await verifyInvite(db, 'A'.repeat(22), 'short');
		expect(queries).toEqual([]);
	});

	it('does not pass an object that only looks verified', () => {
		expect(isVerifiedInvite({ ...EVENT })).toBe(false);
		expect(isVerifiedInvite(null)).toBe(false);
	});

	it('compares every byte, whatever differs', () => {
		const a = Uint8Array.from([1, 2, 3, 4]);
		expect(constantTimeEqual(a, Uint8Array.from([1, 2, 3, 4]))).toBe(true);
		expect(constantTimeEqual(a, Uint8Array.from([9, 2, 3, 4]))).toBe(false);
		expect(constantTimeEqual(a, Uint8Array.from([1, 2, 3, 9]))).toBe(false);
		expect(constantTimeEqual(a, Uint8Array.from([1, 2, 3]))).toBe(false);
		expect(constantTimeEqual(a, Uint8Array.from([1, 2, 3, 4, 0]))).toBe(false);
		expect(constantTimeEqual(new Uint8Array(), new Uint8Array())).toBe(true);
	});

	it('lists a host’s working links to one event, newest first, without verifiers', async () => {
		const { db } = inviteTestDb();
		const first = await createInvite(db, EVENT, 1000);
		const second = await createInvite(db, EVENT, 2000);
		await createInvite(db, { hostDid: OTHER, eventKey: EVENT.eventKey }, 3000);
		await createInvite(db, { hostDid: HOST, eventKey: 'another' }, 3000);
		expect(await listInvites(db, EVENT)).toEqual([
			{ id: second.id, createdAt: 2000 },
			{ id: first.id, createdAt: 1000 }
		]);
		await revokeInvites(db, { ...EVENT, id: second.id }, 5000);
		expect(await listInvites(db, EVENT)).toEqual([{ id: first.id, createdAt: 1000 }]);
	});

	it('is revoked only by its own host, for its own event', async () => {
		const { db, sqlite } = inviteTestDb();
		const made = await createInvite(db, EVENT);
		await revokeInvites(db, { hostDid: OTHER, eventKey: EVENT.eventKey, id: made.id });
		await revokeInvites(db, { hostDid: HOST, eventKey: 'another', id: made.id });
		expect(await verifyInvite(db, made.id, made.secret)).toEqual(EVENT);
		await revokeInvites(db, { ...EVENT, id: made.id }, 7000);
		expect(await verifyInvite(db, made.id, made.secret)).toBeNull();
		// The first time stands.
		await revokeInvites(db, { ...EVENT, id: made.id }, 9000);
		expect(sqlite.prepare('SELECT revoked_at FROM invite_links').get()).toEqual({
			revoked_at: 7000
		});
	});

	it('is revoked with every other link to the event when none is named', async () => {
		const { db } = inviteTestDb();
		const a = await createInvite(db, EVENT);
		const b = await createInvite(db, EVENT);
		const elsewhere = await createInvite(db, { hostDid: HOST, eventKey: 'another' });
		await revokeInvites(db, EVENT);
		expect(await verifyInvite(db, a.id, a.secret)).toBeNull();
		expect(await verifyInvite(db, b.id, b.secret)).toBeNull();
		expect(await verifyInvite(db, elsewhere.id, elsewhere.secret)).not.toBeNull();
	});

	it('counts and inserts in one statement, so two at once cannot both take the last place', async () => {
		const { db, queries } = inviteTestDb();
		await createInvite(db, EVENT);
		expect(queries).toHaveLength(1);
		expect(queries[0]).toMatch(/^INSERT INTO invite_links[\s\S]*SELECT COUNT\(\*\)/);
	});

	it('is refused past the limit of working links to one event', async () => {
		const { db } = inviteTestDb();
		const made = [];
		for (let i = 0; i < MAX_ACTIVE_LINKS; i++) made.push(await createInvite(db, EVENT));
		await expect(createInvite(db, EVENT)).rejects.toBeInstanceOf(TooManyInviteLinks);
		await revokeInvites(db, { ...EVENT, id: made[0].id });
		await expect(createInvite(db, EVENT)).resolves.toBeDefined();
	});
});

describe('a pending invitation, kept through a sign-in', () => {
	async function pending() {
		const made = inviteTestDb();
		const link = await createInvite(made.db, EVENT);
		const invite = (await verifyInvite(made.db, link.id, link.secret))!;
		return { ...made, link, invite, token: await pendingToken(invite, KEY, 1000) };
	}

	it('opens its own link for a while, without the secret, and holds none', async () => {
		const { db, link, token } = await pending();
		expect(token).not.toContain(link.secret);
		const invite = await verifyPendingInvite(db, link.id, token, KEY, 2000);
		expect(invite).toEqual(EVENT);
		expect(isVerifiedInvite(invite)).toBe(true);
	});

	it('ends after half an hour', async () => {
		const { db, link, token } = await pending();
		const end = 1000 + PENDING_MAX_AGE_SECONDS * 1000;
		expect(await verifyPendingInvite(db, link.id, token, KEY, end - 1)).not.toBeNull();
		expect(await verifyPendingInvite(db, link.id, token, KEY, end)).toBeNull();
		// A later expiry written into it is not the one that was signed.
		const stretched = token.replace(/^\d+/, String(end * 2));
		expect(await verifyPendingInvite(db, link.id, stretched, KEY, end)).toBeNull();
	});

	it('opens no other link, and nothing under another key', async () => {
		const { db, link, token } = await pending();
		const other = await createInvite(db, EVENT);
		expect(await verifyPendingInvite(db, other.id, token, KEY, 2000)).toBeNull();
		expect(await verifyPendingInvite(db, link.id, token, 'x'.repeat(64), 2000)).toBeNull();
		expect(await verifyPendingInvite(db, 'A'.repeat(22), token, KEY, 2000)).toBeNull();
		for (const bad of ['', 'nonsense', `${token}A`, null, undefined, 12]) {
			expect(await verifyPendingInvite(db, link.id, bad, KEY, 2000)).toBeNull();
		}
	});

	it('stops with its link', async () => {
		const { db, link, token } = await pending();
		await revokeInvites(db, { ...EVENT, id: link.id });
		expect(await verifyPendingInvite(db, link.id, token, KEY, 2000)).toBeNull();
	});

	it('cannot be made by someone who only reads the database', async () => {
		const { db, sqlite, link } = await pending();
		const row = sqlite.prepare('SELECT verifier FROM invite_links').get() as { verifier: string };
		const forged = `${Date.now() + 60_000}.${row.verifier}`;
		expect(await verifyPendingInvite(db, link.id, forged, KEY)).toBeNull();
	});

	it('is made only for a verified link, and only with a real key', async () => {
		const { invite } = await pending();
		await expect(pendingToken({ ...EVENT }, KEY)).rejects.toBeInstanceOf(TypeError);
		await expect(pendingToken(invite, undefined)).rejects.toThrow();
		await expect(pendingToken(invite, 'short')).rejects.toThrow();
	});
});
