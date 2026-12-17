import { externalRsvpOnly, guestResponsesAllowed, type HostReplies } from '../guest-responses';
import { holdsResponseGrant } from '../scopes';
import type { CallerSession } from './caller';
import { ownPrivateSpace, PrivateEventRefused, readPrivateEventForEdit } from './events';
import { acceptingReplies } from './invite-host';
import { enabledFor, setEnabled, withSlot } from './guest-store';
import { listReplies, oneReply } from './guest-records';
import { invitesDb } from './invites-db';

type Management = { rkey: string } & (
	{ action: 'list' | 'enable' | 'disable' } | { action: 'remove'; key: string }
);

// Only the signed-in host, with their own current grant. No guest names in page data,
// projections, invitation previews, or settings. Disabling never deletes previous replies.
export async function manageReplies(
	caller: CallerSession,
	input: Management
): Promise<HostReplies> {
	if (!guestResponsesAllowed(caller.did)) throw new PrivateEventRefused('refused');
	const event = { hostDid: caller.did, eventKey: input.rkey };
	try {
		const db = await invitesDb();
		if (input.action === 'disable') await setEnabled(db, event, null);
		const current = await readPrivateEventForEdit(caller, input.rkey);
		if (!current?.cid) throw new PrivateEventRefused('no-event');
		await ownPrivateSpace(caller, input.rkey, 'no-event');
		const granted = holdsResponseGrant(caller.scope, caller.did);
		let enabled = await enabledFor(db, event, current.cid);
		if (!granted) {
			if (input.action === 'enable' || input.action === 'remove')
				throw new PrivateEventRefused('no-grant');
			return { enabled, granted, replies: [] };
		}
		if (input.action === 'remove') {
			const cid = current.cid;
			await withSlot(db, event, input.key, true, () =>
				oneReply(caller.handle, event, cid, input.key, { action: 'cancel' }, async () => {})
			);
		}
		const rows = await db
			.prepare('SELECT rkey FROM guest_slots WHERE host_did=? AND event_key=?')
			.bind(caller.did, input.rkey)
			.all<{ rkey: string }>();
		const replies = await listReplies(
			caller.handle,
			event,
			new Set(rows.results.map((row) => row.rkey))
		);
		if (input.action === 'enable') {
			if (!acceptingReplies(current) || externalRsvpOnly(current))
				throw new PrivateEventRefused('refused');
			await setEnabled(db, event, current.cid);
			enabled = true;
		}
		return { enabled, granted, replies };
	} catch (e) {
		if (e instanceof PrivateEventRefused) throw e;
		throw new PrivateEventRefused('unchecked');
	}
}

/** Only after the host deleted the entire Space. Revoking a link alone keeps replies. */
export async function forgetReplies(caller: CallerSession, rkey: string) {
	if (!guestResponsesAllowed(caller.did)) return;
	const db = await invitesDb();
	await db.batch(
		['guest_settings', 'guest_slots'].map((table) =>
			db.prepare(`DELETE FROM ${table} WHERE host_did=? AND event_key=?`).bind(caller.did, rkey)
		)
	);
}
