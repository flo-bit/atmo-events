// The groups list's reads, against contrail's own tables and indexes as it makes them, so the
// query plans checked here are the ones the Worker's database would use.
import { describe, expect, it } from 'vitest';
import { Contrail, queryRecords, resolveConfig, type Database } from '@atmo-dev/contrail';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { servedConfig } from '../contrail.config';
import {
	cachedProfiles,
	cacheProfile,
	DECLARED_PAGE,
	ensureGroupSchema,
	groupLabels
} from '../groups/server/declared';

const DECLARATION = 'org.atgrp.declaration';

async function setup(): Promise<Database> {
	const db = createSqliteDatabase(':memory:');
	await new Contrail(servedConfig(true)).init(db);
	await ensureGroupSchema(db);
	return db;
}

const run = (db: Database, sql: string, ...values: unknown[]) =>
	db
		.prepare(sql)
		.bind(...values)
		.run();

/** Rows `db` has written since it was opened. */
const totalChanges = async (db: Database) =>
	(await db.prepare('SELECT total_changes() AS n').first<{ n: number }>())!.n;

/** A declared group at `pds` (null: not resolved yet), with its declaration indexed at `time`. */
async function declare(
	db: Database,
	did: string,
	{
		pds = 'https://a.example',
		handle = null,
		time = 1,
		rkey = 'self'
	}: { pds?: string | null; handle?: string | null; time?: number; rkey?: string } = {}
) {
	await run(
		db,
		`INSERT INTO records_declaration (uri, did, rkey, cid, record, time_us, indexed_at)
		VALUES (?, ?, ?, 'cid', '{}', ?, 1)`,
		`at://${did}/${DECLARATION}/${rkey}`,
		did,
		rkey,
		time
	);
	if (pds) {
		await run(
			db,
			'INSERT OR IGNORE INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, 1)',
			did,
			handle,
			pds
		);
	}
}

const hide = (db: Database, subject: string) =>
	run(db, "INSERT INTO moderation_hidden (subject, kind) VALUES (?, 'takedown')", subject);

/** The statements `db` runs, with the plan SQLite makes for each. */
function planned(db: Database) {
	const plans: string[][] = [];
	const spy: Database = {
		...db,
		prepare(sql: string) {
			const statement = (values: unknown[]) => ({
				bind: (...next: unknown[]) => statement(next),
				all: async <T>() => {
					const plan = await db
						.prepare(`EXPLAIN QUERY PLAN ${sql}`)
						.bind(...values)
						.all<{ detail: string }>();
					plans.push((plan.results ?? []).map((row) => row.detail));
					return db
						.prepare(sql)
						.bind(...values)
						.all<T>();
				},
				first: <T>() =>
					db
						.prepare(sql)
						.bind(...values)
						.first<T>(),
				run: async () => {
					const plan = await db
						.prepare(`EXPLAIN QUERY PLAN ${sql}`)
						.bind(...values)
						.all<{ detail: string }>();
					plans.push((plan.results ?? []).map((row) => row.detail));
					return db
						.prepare(sql)
						.bind(...values)
						.run();
				}
			});
			return statement([]) as ReturnType<Database['prepare']>;
		}
	};
	return { spy, plans };
}

/** One page of rsvp.atmo.declaration.listDeclared, as contrail serves it. */
async function listDeclared(db: Database, query: Record<string, string> = {}, cursor?: string) {
	const served = servedConfig(true);
	const resolved = resolveConfig(served);
	const source = await served.collections.declaration.pipelineQueries!.listDeclared(
		db,
		new URLSearchParams(query),
		resolved
	);
	return queryRecords(db, resolved, {
		collection: 'declaration',
		source,
		limit: DECLARED_PAGE,
		cursor
	});
}

const dids = (page: { records: { did: string }[] }) => page.records.map((record) => record.did);

describe('rsvp.atmo.declaration.listDeclared', () => {
	it('lists only the declaration at rkey self, so an account counts once, newest first', async () => {
		const db = await setup();
		await declare(db, 'did:plc:old', { time: 100 });
		await declare(db, 'did:plc:flood', { time: 200 });
		await declare(db, 'did:plc:flood', { time: 300, rkey: 'extra' });
		await declare(db, 'did:plc:other', { time: 500, rkey: 'not-self' });
		expect(dids(await listDeclared(db))).toEqual(['did:plc:flood', 'did:plc:old']);
	});

	it(`lists every group at one server, ${DECLARED_PAGE} a page, with or without an event coming`, async () => {
		const db = await setup();
		for (let i = 0; i < 60; i++) {
			await declare(db, `did:plc:f${String(i).padStart(3, '0')}`, {
				pds: 'https://flood.example',
				time: 1000 - i
			});
		}
		await declare(db, 'did:plc:elsewhere', { pds: 'https://small.example', time: 5000 });
		const first = await listDeclared(db, { server: 'https://flood.example' });
		expect(first.records).toHaveLength(DECLARED_PAGE);
		const second = await listDeclared(db, { server: 'https://flood.example' }, first.cursor);
		expect(dids(second)).toHaveLength(10);
		expect(second.cursor).toBeUndefined();
		expect(new Set([...dids(first), ...dids(second)]).has('did:plc:elsewhere')).toBe(false);
		// Only an exact origin names a server.
		const loose = await listDeclared(db, { server: 'https://flood.example/' });
		expect(dids(loose)).toContain('did:plc:elsewhere');
	});

	it("lists one server's groups without reading every account contrail knows", async () => {
		const db = await setup();
		await declare(db, 'did:plc:a', { pds: 'https://a.example' });
		const { spy, plans } = planned(db);
		expect(dids(await listDeclared(spy, { server: 'https://a.example' }))).toEqual(['did:plc:a']);
		const steps = plans.flat();
		expect(steps.filter((step) => /^SCAN i\b/.test(step))).toEqual([]);
		expect(steps.some((step) => /^SEARCH i (EXISTS )?USING .*\(did=\?\)/.test(step))).toBe(true);
	});

	it('finds groups by handle or by cached name, in any case, at one server or all', async () => {
		const db = await setup();
		await declare(db, 'did:plc:knit', { handle: 'knitters.groups.example', time: 3 });
		await declare(db, 'did:plc:named', { handle: 'g1.groups.example', time: 2 });
		await cacheProfile(db, 'did:plc:named', {
			name: 'Night Knit',
			description: null,
			handle: null
		});
		await declare(db, 'did:plc:far', {
			pds: 'https://far.example',
			handle: 'knit.far.example',
			time: 1
		});
		await declare(db, 'did:plc:other', { handle: 'riders.groups.example' });
		await declare(db, 'did:plc:invalid', { handle: 'handle.invalid' });

		expect(dids(await listDeclared(db, { q: 'KNIT' }))).toEqual([
			'did:plc:knit',
			'did:plc:named',
			'did:plc:far'
		]);
		expect(dids(await listDeclared(db, { q: '@night' }))).toEqual(['did:plc:named']);
		expect(dids(await listDeclared(db, { q: 'knit', server: 'https://a.example' }))).toEqual([
			'did:plc:knit',
			'did:plc:named'
		]);
		expect(dids(await listDeclared(db, { q: 'invalid' }))).toEqual([]);
		// LIKE's wildcards are only themselves.
		expect(dids(await listDeclared(db, { q: '%' }))).toEqual([]);
		expect(dids(await listDeclared(db, { q: 'g_.groups' }))).toEqual([]);
	});

	it('finds no group that is hidden or not declared, whatever its cached name', async () => {
		const db = await setup();
		await declare(db, 'did:plc:hidden', { handle: 'knit-hidden.example' });
		await hide(db, 'did:plc:hidden');
		// A cached profile of a group whose declaration is gone: unlisted, or private now.
		await cacheProfile(db, 'did:plc:unlisted', {
			name: 'Knitters',
			description: null,
			handle: null
		});
		await run(
			db,
			"INSERT INTO identities (did, handle, pds, resolved_at) VALUES ('did:plc:unlisted', 'knit.example', 'https://a.example', 1)"
		);
		expect(dids(await listDeclared(db, { q: 'knit' }))).toEqual([]);
	});
});

describe('what a list shows of a group', () => {
	it('names it by its cached profile, with the handle contrail holds, or the cached one', async () => {
		const db = await setup();
		await declare(db, 'did:plc:a', { handle: 'a.example' });
		await cacheProfile(db, 'did:plc:a', {
			name: 'A',
			description: 'About A',
			handle: 'old.example'
		});
		await declare(db, 'did:plc:invalid', { handle: 'handle.invalid' });
		await cacheProfile(db, 'did:plc:invalid', {
			name: 'I',
			description: null,
			handle: 'i.example'
		});
		await declare(db, 'did:plc:bare', { handle: null });
		expect(await groupLabels(db, ['did:plc:a', 'did:plc:invalid', 'did:plc:bare'])).toEqual(
			new Map([
				['did:plc:a', { handle: 'a.example', name: 'A', description: 'About A' }],
				['did:plc:invalid', { handle: 'i.example', name: 'I', description: null }],
				['did:plc:bare', { handle: null, name: null, description: null }]
			])
		);
	});

	it('keeps a cached profile, writes nothing for the same one again, and removes it', async () => {
		const db = await setup();
		const knitters = { name: 'Knitters', description: 'Yarn', handle: 'knit.example' };
		await cacheProfile(db, 'did:plc:g', knitters);
		const written = await totalChanges(db);
		await cacheProfile(db, 'did:plc:g', { ...knitters });
		expect(await totalChanges(db)).toBe(written);
		await cacheProfile(db, 'did:plc:g', { ...knitters, name: 'Purl' });
		expect((await cachedProfiles(db, ['did:plc:g', 'did:plc:none'])).get('did:plc:g')).toEqual({
			...knitters,
			name: 'Purl'
		});
		await cacheProfile(db, 'did:plc:g', null);
		expect(await cachedProfiles(db, ['did:plc:g'])).toEqual(new Map());
	});

	it("keeps a cached profile's website", async () => {
		const db = createSqliteDatabase(':memory:');
		await new Contrail(servedConfig(true)).init(db);
		await ensureGroupSchema(db);
		const knitters = { name: 'Knitters', description: null, handle: null };
		await cacheProfile(db, 'did:plc:g', { ...knitters, website: 'https://knit.example/' });
		expect((await cachedProfiles(db, ['did:plc:g'])).get('did:plc:g')).toEqual({
			...knitters,
			website: 'https://knit.example/'
		});
		// Its website taken away is a change too.
		await cacheProfile(db, 'did:plc:g', knitters);
		expect((await cachedProfiles(db, ['did:plc:g'])).get('did:plc:g')).toEqual(knitters);
	});
});
