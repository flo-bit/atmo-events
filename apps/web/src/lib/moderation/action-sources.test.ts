import { expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import {
	createIngestEvent,
	ingestRecords,
	isAccountHidden,
	MODERATION_ACTION_NSID,
	visibleRecordSql
} from '@atmo-dev/contrail';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { ensureInit } from '../contrail/index';
import { destination, reportPermissions } from './destination.server';
import { moderationConfig } from './config';
import { isModerator } from './server';
import { requireModerator } from './operations';
import { unstable_readConfig } from 'wrangler';

const personal = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const group = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
const other = 'did:plc:cccccccccccccccccccccccc';
const owner = 'did:plc:dddddddddddddddddddddddd';

it('pins the production group independently for private intake and public actions, not administration', () => {
	const { vars } = unstable_readConfig({ config: 'wrangler.jsonc' });
	Object.assign(env, vars);
	const did = 'did:plc:yk5bfk7xzezvcoyfr36wv2r3';
	expect(destination()).toMatchObject({
		origin: 'https://mod.atmo.works',
		group: did,
		recipient: '@moderation.atmo.foundation'
	});
	const rpc = 'rpc?aud=did:web:mod.atmo.works%23atmo_mod&lxm=tools.atmo.moderation.createReport';
	const intake = `space:tools.atmo.moderation.intake?authority=${did}&skey=self&collection=tools.atmo.moderation.appeal&collection=tools.atmo.moderation.report&action=create`;
	expect(destination()).toMatchObject({ scope: rpc });
	expect(reportPermissions()).toEqual({
		scope: [rpc, intake],
		replayGrantedRpc: [rpc],
		replayGrantedScopes: [intake]
	});
	expect(moderationConfig(env)).toEqual({
		moderators: ['did:plc:b63bmauox6z5rbibwrhxrdnw', did],
		reports: false
	});
	expect(isModerator('did:plc:b63bmauox6z5rbibwrhxrdnw')).toBe(true);
	expect(isModerator(did)).toBe(false);
	expect(() => requireModerator({ did })).toThrow();
	delete env.MODERATION_SOURCE_DIDS;
	expect(moderationConfig(env).moderators).not.toContain(did);
	expect(destination()).toMatchObject({ group: did });
	env.MODERATION_SOURCE_DIDS = did;
	delete env.REPORT_ORIGIN;
	delete env.REPORT_GROUP;
	delete env.REPORT_HANDLE;
	expect(destination()).toBeNull();
	expect(moderationConfig(env).moderators).toContain(did);
	expect(() => moderationConfig({ MODERATION_SOURCE_DIDS: '@not-a-did' })).toThrow(
		'MODERATION_SOURCE_DIDS'
	);
});

it('adds a group on the existing projection and enforces only trusted actions, retaining network status', async () => {
	const db = createSqliteDatabase(':memory:');
	// Each new Worker has a fresh binding and module cache over the same persisted database.
	const start = () => ensureInit({ ...db } as unknown as D1Database);
	env.MODERATOR_DIDS = personal;
	const old = await start();
	const collection = 'community.lexicon.calendar.event';
	const uri = `at://${owner}/${collection}/event`;
	const createdAt = '2026-01-01T00:00:00Z';
	let timeUs = Date.parse(createdAt) * 1000;
	await ingestRecords(
		db,
		[
			createIngestEvent({
				did: owner,
				collection,
				rkey: 'event',
				operation: 'create',
				timeUs: ++timeUs,
				cid: 'cid',
				value: { $type: collection, name: 'Fixture', startsAt: createdAt, createdAt }
			})
		],
		old.config
	);
	const visible = async () =>
		!!(await db.prepare(`SELECT uri FROM records_event r WHERE ${visibleRecordSql('r')}`).first());
	expect(await visible()).toBe(true);
	env.MODERATION_SOURCE_DIDS = group;
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	const current = await start();
	expect(warn).toHaveBeenCalledWith(expect.stringContaining('not retroactively rebuilt'));
	warn.mockRestore();
	expect(current.config.collections.moderationAction.collection).toBe(MODERATION_ACTION_NSID);
	expect(current.config.orderedSource).toEqual(old.config.orderedSource);
	const sources = async () =>
		(
			await db
				.prepare(
					'SELECT did FROM moderation_sources WHERE moderator = 1 AND enforced = 1 ORDER BY did'
				)
				.all()
		).results;
	expect(await sources()).toEqual([{ did: personal }, { did: group }]);
	expect(await visible()).toBe(true);
	async function action(
		did: string,
		subject: string,
		operation: 'create' | 'delete',
		config = current.config
	) {
		return ingestRecords(
			db,
			[
				createIngestEvent({
					did,
					collection: MODERATION_ACTION_NSID,
					rkey: 'decision',
					operation,
					timeUs: ++timeUs,
					...(operation === 'create'
						? {
								cid: 'action',
								value: { $type: MODERATION_ACTION_NSID, subject, action: '!hide', createdAt }
							}
						: {})
				})
			],
			config
		);
	}
	await action(other, uri, 'create');
	expect(await visible()).toBe(true);
	await action(group, uri, 'create');
	expect(await visible()).toBe(false);
	expect(await db.prepare('SELECT src, subject FROM moderation_actions').all()).toMatchObject({
		results: [{ src: group, subject: uri }]
	});
	await action(group, uri, 'delete');
	expect(await visible()).toBe(true);
	await action(personal, owner, 'create');
	expect(await isAccountHidden(db, owner)).toBe(true);
	// A network suspension is independent of the human decision. Recompute the same subject
	// through Contrail's action deletion with a persisted network account event.
	await db
		.prepare(
			"INSERT INTO account_state (did, active, status, source, cursor, time_us) VALUES (?, 0, 'suspended', 'jetstream', 1, 1)"
		)
		.bind(owner)
		.run();
	await action(personal, owner, 'delete');
	expect(await isAccountHidden(db, owner)).toBe(true);
	expect(await visible()).toBe(false);
	await action(group, personal, 'create');
	expect(await isAccountHidden(db, personal)).toBe(true);
	delete env.MODERATION_SOURCE_DIDS;
	const rollback = await start();
	// Trust changes affect admission, not already materialized visibility. Alert the
	// operator to this distinction rather than promising rollback removes old hides.
	expect(await isAccountHidden(db, personal)).toBe(true);
	expect(await sources()).toEqual([{ did: personal }]);
	await action(group, other, 'create', rollback.config);
	expect(await isAccountHidden(db, other)).toBe(false);
	expect(await isAccountHidden(db, owner)).toBe(true);
});
