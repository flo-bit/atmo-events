import { env } from 'cloudflare:workers';
import { dev } from '$app/env';
import { INVITE_SCHEMA } from './invite-store';
import { COPY_SCHEMA } from './invite-copies';
import { GUEST_SCHEMA } from './guest-store';
import { guestResponsesEnabled } from '../guest-responses';

let created: Promise<unknown> | undefined;

/** The invite links' own database. Deployed, its table comes from migrations/invites and the Worker
 *  never creates or alters it; a missing table fails every use of a link rather than being made on
 *  the fly. Under `pnpm dev` and in the e2e run the table is created in the local database on first
 *  use, as the OAuth library does for its own. */
export async function invitesDb(): Promise<D1Database> {
	const db = env.INVITES_DB;
	if (!db) throw new Error('INVITES_DB is not bound');
	if (dev) {
		const schema = [
			...INVITE_SCHEMA,
			...COPY_SCHEMA,
			...(guestResponsesEnabled() ? GUEST_SCHEMA : [])
		];
		created ??= db.batch(schema.map((sql) => db.prepare(sql))).catch((e) => {
			created = undefined;
			throw e;
		});
		await created;
	}
	return db;
}
