// The catch-up against contrail's own tables, with a relay that lists accounts a page at a time.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Contrail, type Database } from '@atmo-dev/contrail';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { servedConfig } from '../../contrail.config';
import { declarationUri } from '../ids';
import { CATCHUP_EVERY_MS, CATCHUP_PAGE, catchUpDeclarations } from './declaration-catchup';
import { ensureGroupSchema } from './declared';

const RELAY = 'https://relay.example';
const NOW = Date.parse('2030-06-01T12:00:00.000Z');
const did = (n: number) => `did:plc:group${n}`;

/** The accounts the relay lists, which it hands out `limit` at a time, its cursor the place
 *  to go on from. */
let listed: string[];
let relayStatus: number;
let asked: URL[];

beforeEach(() => {
	listed = [];
	relayStatus = 200;
	asked = [];
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
		const url = new URL(String(input));
		asked.push(url);
		if (relayStatus !== 200) return new Response('no', { status: relayStatus });
		const from = Number(url.searchParams.get('cursor') ?? 0);
		const limit = Number(url.searchParams.get('limit'));
		const next = from + limit;
		return Response.json({
			repos: listed.slice(from, next).map((did) => ({ did })),
			...(next < listed.length ? { cursor: String(next) } : {})
		});
	});
});
afterEach(() => {
	vi.restoreAllMocks();
});

async function setup() {
	const db = createSqliteDatabase(':memory:');
	await new Contrail(servedConfig(true)).init(db);
	await ensureGroupSchema(db);
	/** Contrail's `notify`, which here indexes each record as read. */
	const notify = vi.fn(
		async (
			uris: string | string[],
			target?: Database
		): Promise<{ indexed: number; deleted: number; errors?: string[] }> => {
			for (const uri of [uris].flat()) await index(target!, uri);
			return { indexed: [uris].flat().length, deleted: 0 };
		}
	);
	return { db, contrail: { config: { relays: [RELAY] }, notify } };
}

async function index(db: Database, uri: string) {
	const [, owner] = /^at:\/\/([^/]+)\//.exec(uri)!;
	await db
		.prepare(
			`INSERT INTO records_declaration (uri, did, rkey, cid, record, time_us, indexed_at)
			VALUES (?, ?, 'self', 'cid', '{}', 1, 1)`
		)
		.bind(uri, owner)
		.run();
}

const place = (db: Database) =>
	db
		.prepare('SELECT cursor, done_at FROM group_declaration_catchup WHERE relay = ?')
		.bind(RELAY)
		.first<{ cursor: string | null; done_at: number | null }>();

describe('catchUpDeclarations', () => {
	it('takes a bounded slice a tick, and goes on from where the last stopped', async () => {
		listed = Array.from({ length: CATCHUP_PAGE * 2 + 1 }, (_, n) => did(n));
		const { db, contrail } = await setup();

		await catchUpDeclarations(contrail, db, NOW);
		expect(contrail.notify).toHaveBeenCalledTimes(1);
		expect(contrail.notify.mock.calls[0][0]).toEqual(
			listed.slice(0, CATCHUP_PAGE).map(declarationUri)
		);
		expect(asked[0].searchParams.get('collection')).toBe('org.atgrp.declaration');
		expect(asked[0].searchParams.get('limit')).toBe(String(CATCHUP_PAGE));
		expect(await place(db)).toEqual({ cursor: String(CATCHUP_PAGE), done_at: null });

		await catchUpDeclarations(contrail, db, NOW + 60_000);
		expect(contrail.notify.mock.calls[1][0]).toEqual(
			listed.slice(CATCHUP_PAGE, CATCHUP_PAGE * 2).map(declarationUri)
		);
		expect(asked[1].searchParams.get('cursor')).toBe(String(CATCHUP_PAGE));

		await catchUpDeclarations(contrail, db, NOW + 120_000);
		expect(contrail.notify.mock.calls[2][0]).toEqual([declarationUri(did(CATCHUP_PAGE * 2))]);
		expect(await place(db)).toEqual({ cursor: null, done_at: NOW + 120_000 });
		const held = await db
			.prepare('SELECT COUNT(*) AS n FROM records_declaration')
			.first<{ n: number }>();
		expect(held!.n).toBe(listed.length);
	});

	it('leaves out the accounts the index already holds', async () => {
		listed = [did(1), did(2), did(3)];
		const { db, contrail } = await setup();
		await index(db, declarationUri(did(2)));

		await catchUpDeclarations(contrail, db, NOW);
		expect(contrail.notify).toHaveBeenCalledExactlyOnceWith(
			[declarationUri(did(1)), declarationUri(did(3))],
			db
		);

		// A page the index holds whole needs no notice, and still moves on.
		listed = Array.from({ length: CATCHUP_PAGE + 1 }, (_, n) => did(10 + n));
		await db.prepare(`DELETE FROM group_declaration_catchup`).run();
		for (const group of listed.slice(0, CATCHUP_PAGE)) await index(db, declarationUri(group));
		contrail.notify.mockClear();
		await catchUpDeclarations(contrail, db, NOW);
		expect(contrail.notify).not.toHaveBeenCalled();
		expect(await place(db)).toEqual({ cursor: String(CATCHUP_PAGE), done_at: null });
	});

	it('does nothing after the end of the list until a day later, then walks it again', async () => {
		listed = [did(1)];
		const { db, contrail } = await setup();
		await catchUpDeclarations(contrail, db, NOW);
		expect(asked).toHaveLength(1);

		await catchUpDeclarations(contrail, db, NOW + CATCHUP_EVERY_MS - 1);
		expect(asked).toHaveLength(1);

		// A group the relay learned of since.
		listed = [did(1), did(2)];
		contrail.notify.mockClear();
		await catchUpDeclarations(contrail, db, NOW + CATCHUP_EVERY_MS);
		expect(asked).toHaveLength(2);
		expect(asked[1].searchParams.has('cursor')).toBe(false);
		expect(contrail.notify).toHaveBeenCalledExactlyOnceWith([declarationUri(did(2))], db);
	});

	it('keeps its place when the relay does not answer, or the index cannot take the records', async () => {
		listed = [did(1)];
		const { db, contrail } = await setup();
		relayStatus = 503;
		await expect(catchUpDeclarations(contrail, db, NOW)).rejects.toThrow('503');
		expect(await place(db)).toBeNull();

		relayStatus = 200;
		contrail.notify.mockRejectedValueOnce(new Error('database down'));
		await expect(catchUpDeclarations(contrail, db, NOW)).rejects.toThrow('database down');
		expect(await place(db)).toBeNull();

		// Records the index could not read are logged and left for the next walk.
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		contrail.notify.mockResolvedValueOnce({ indexed: 0, deleted: 0, errors: ['gone'] });
		await catchUpDeclarations(contrail, db, NOW);
		expect(warn).toHaveBeenCalledOnce();
		expect(await place(db)).toEqual({ cursor: null, done_at: NOW });
	});

	it('starts the walk again when the relay refuses the place it kept, and keeps it for any other failure', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		listed = Array.from({ length: CATCHUP_PAGE * 2 }, (_, n) => did(n));
		const { db, contrail } = await setup();
		await catchUpDeclarations(contrail, db, NOW);
		expect(await place(db)).toEqual({ cursor: String(CATCHUP_PAGE), done_at: null });

		// Down, busy, or not reached: the place is kept for the next tick.
		relayStatus = 503;
		await expect(catchUpDeclarations(contrail, db, NOW)).rejects.toThrow('503');
		relayStatus = 429;
		await expect(catchUpDeclarations(contrail, db, NOW)).rejects.toThrow('429');
		vi.mocked(fetch).mockRejectedValueOnce(new TypeError('network'));
		await expect(catchUpDeclarations(contrail, db, NOW)).rejects.toThrow('network');
		expect(await place(db)).toEqual({ cursor: String(CATCHUP_PAGE), done_at: null });

		// Refused: the place is dropped, with nothing else done that tick, and the next walk
		// begins at the first account.
		for (const status of [400, 404]) {
			await db.prepare(`UPDATE group_declaration_catchup SET cursor = ?`).bind('stale').run();
			relayStatus = status;
			contrail.notify.mockClear();
			await expect(catchUpDeclarations(contrail, db, NOW)).resolves.toBeUndefined();
			expect(await place(db)).toEqual({ cursor: null, done_at: null });
			expect(contrail.notify).not.toHaveBeenCalled();
		}
		relayStatus = 200;
		asked.length = 0;
		await catchUpDeclarations(contrail, db, NOW + 60_000);
		expect(asked[0].searchParams.has('cursor')).toBe(false);
		// The first page is already held, so it needs no notice, and the walk moves on from it.
		expect(await place(db)).toEqual({ cursor: String(CATCHUP_PAGE), done_at: null });

		// With no place kept there is nothing to drop, and a refusal is an error as before.
		await db.prepare(`DELETE FROM group_declaration_catchup`).run();
		relayStatus = 400;
		await expect(catchUpDeclarations(contrail, db, NOW)).rejects.toThrow('400');
	});

	it('takes only well-formed DIDs from the relay, and nothing when it names no relay', async () => {
		listed = [did(1), 'not-a-did', 'did:plc:' + 'x'.repeat(600)];
		const { db, contrail } = await setup();
		await catchUpDeclarations(contrail, db, NOW);
		expect(contrail.notify).toHaveBeenCalledExactlyOnceWith([declarationUri(did(1))], db);

		asked.length = 0;
		await catchUpDeclarations({ ...contrail, config: { relays: [] } }, db, NOW);
		expect(asked).toHaveLength(0);
	});
});
