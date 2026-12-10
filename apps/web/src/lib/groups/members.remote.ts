// A person's own membership: join, ask to join, cancel the request, leave. Each is
// @atmo-dev/groups' `PersonClient`: it goes to the group's own host as the person, by service auth
// their PDS signs for that host's checked DID and the exact method. The host decides every act.
import { error } from '@sveltejs/kit';
import { isGroupsError, isRefusal, type GroupAt, type RefusalReason } from '@atmo-dev/groups';
import { command, getRequestEvent } from '$app/server';
import * as v from 'valibot';
import { callerSession, type CallerSession } from '#lib/private-events/server/caller.js';
import { JOIN_MESSAGE_MAX } from './fields';
import {
	confirmMembership,
	forgetCancelledRequest,
	forgetJoinRequest,
	rememberJoinRequest,
	writeConfirmation
} from './server/confirmation';
import { GROUP_NOT_FOUND } from './server/context';
import { requireGroupsEnabled } from './server/enabled';
import { resolveGroup } from './server/group';
import { groups } from './server/groups';
import { isPermissionRefusal } from './server/person';
import { errorKind } from './server/xrpc';

const didSchema = v.pipe(v.string(), v.regex(/^did:[a-z]+:[a-zA-Z0-9._:%-]{1,2048}$/));

/** Why the host did not do what the person asked, each worded for them on the group's page. */
type GroupActionRefusal = Extract<
	RefusalReason,
	'join-closed' | 'group-not-found' | 'last-admin' | 'no-permission'
>;

/** What the page shows for each refusal, with its status. */
const REFUSED: Record<GroupActionRefusal, [403 | 404 | 409, string]> = {
	'join-closed': [409, 'This group takes members by invitation only.'],
	'group-not-found': [404, GROUP_NOT_FOUND],
	'last-admin': [
		409,
		"You're the group's only admin, so you can't leave it. Make someone else an admin first."
	],
	'no-permission': [
		403,
		'Your server did not vouch for you to the group host. Allow atmo to act for you in groups first.'
	]
};

async function person(): Promise<CallerSession> {
	requireGroupsEnabled();
	const caller = await callerSession(getRequestEvent().locals.session ?? null);
	if (!caller) error(401, 'Sign in first.');
	return caller;
}

/** An account whose server is no group host: it may declare itself a group, but there is no group
 *  there to join or leave. */
const NOT_A_GROUP_HOST =
	'This account is not at a group host, so it cannot be joined or left here.';

/** A refusal by the group's host that this site has no words of its own for. */
const HOST_REFUSED = "The group's host refused, so nothing changed.";

/** A refusal the page has words for, by the group's host. */
const wordedRefusal = (e: unknown): GroupActionRefusal | null =>
	isRefusal(e) &&
	e.source === 'host' &&
	(e.reason === 'join-closed' || e.reason === 'group-not-found' || e.reason === 'last-admin')
		? e.reason
		: null;

/** The person and the group at its host's origin, for an act in a group at a group host this site
 *  asks: at any other, a blocked one among them, nothing is done, their own confirmation included,
 *  and it is the same 404 as a group they may not see. */
async function personIn(groupDid: string): Promise<{ caller: CallerSession; group: GroupAt }> {
	const caller = await person();
	const resolved = await resolveGroup(groupDid);
	const origin = resolved ? groups().allowedOrigin(resolved.pds) : null;
	if (!resolved || !origin) error(404, GROUP_NOT_FOUND);
	return { caller, group: { did: resolved.did, origin } };
}

/** A refusal the host gave, in words the page shows, or in plain words for one this site does not
 *  know; a server that is no group host a 404 that says so; a failure of the
 *  person's own server or session a 502 that names it; any other failure a 502 that says nothing
 *  of what the host answered. */
async function atGroupsHost<T>(groupDid: string, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (e) {
		const worded = wordedRefusal(e);
		if (worded) error(...REFUSED[worded]);
		if (isPermissionRefusal(e)) error(...REFUSED['no-permission']);
		if (isGroupsError(e, 'not-a-group-host')) {
			console.error(`[groups] ${groupDid}: not asked as a group host`);
			error(404, NOT_A_GROUP_HOST);
		}
		// A refusal by the group's host by name, which a host may make in words of its own: not an
		// outage, and not the person's own server.
		if (isRefusal(e) && e.source === 'host') {
			console.warn(`[groups] ${groupDid}: the group's host refused: ${errorKind(e)}`);
			error(409, HOST_REFUSED);
		}
		if (isGroupsError(e) && e.source === 'own-server') {
			console.error(`[groups] ${groupDid}: a member's own server failed: ${errorKind(e)}`);
			error(502, 'Your own server did not answer for you. Try again shortly, or sign in again.');
		}
		console.error(
			`[groups] ${groupDid}: a member's call to the group host failed: ${errorKind(e)}`
		);
		error(502, 'The group host could not be reached. Try again shortly.');
	}
}

/** `joined` for a group open to all, with their confirmation written here, since joining is their
 *  act; `pending` for one whose admins decide, with the request noted here, so the first visit
 *  after they are admitted writes it. Asking again is answered with the request still waiting. */
export const joinGroup = command(
	v.object({
		groupDid: didSchema,
		message: v.optional(v.pipe(v.string(), v.maxLength(JOIN_MESSAGE_MAX)))
	}),
	async ({ groupDid, message }) => {
		const { caller, group } = await personIn(groupDid);
		const text = message?.trim();
		const { status } = await atGroupsHost(groupDid, () =>
			groups()
				.person(caller)
				.requestJoin(group, { ...(text ? { message: text } : {}), confirm: false })
		);
		const outcome = status === 'admitted' ? ('joined' as const) : ('pending' as const);
		if (outcome === 'joined') await confirmMembership(caller, group);
		else {
			await rememberJoinRequest(caller.did, groupDid).catch((e) => {
				console.warn(`[groups] ${caller.did}'s request to ${groupDid} was not noted:`, e);
			});
		}
		return { outcome };
	}
);

/** `cancelled`; or, for a request the host no longer had waiting, what became of it: `admitted`,
 *  with nothing written to their account, since their last press was to cancel: the page offers
 *  to save it; `not-waiting`, not a member, so turned down or withdrawn elsewhere, which the host does
 *  not tell apart; `unknown` when their membership could not be read. */
export const cancelJoin = command(v.object({ groupDid: didSchema }), async ({ groupDid }) => {
	const { caller, group } = await personIn(groupDid);
	const client = groups().person(caller);
	const cancelled = await atGroupsHost(groupDid, () => client.cancelJoinRequest(group));
	if (cancelled === 'not-waiting') {
		const member = await client.isMember(group).catch((e) => {
			console.warn(`[groups] ${groupDid}: ${caller.did}'s membership unread: ${errorKind(e)}`);
			return null;
		});
		await forgetCancelledRequest(caller.did, groupDid);
		if (member) return { ok: true, outcome: 'admitted' as const };
		return {
			ok: true,
			outcome: member === false ? ('not-waiting' as const) : ('unknown' as const)
		};
	}
	await forgetCancelledRequest(caller.did, groupDid);
	return { ok: true, outcome: 'cancelled' as const };
});

/** The package deletes their confirmation once the host has taken the leave, as the spec asks; one
 *  that could not be deleted confirms nothing without the membership, so the leave stands. */
export const leave = command(v.object({ groupDid: didSchema }), async ({ groupDid }) => {
	const { caller, group } = await personIn(groupDid);
	const { confirmationDeleted } = await atGroupsHost(groupDid, () =>
		groups().person(caller).leaveGroup(group)
	);
	if (!confirmationDeleted)
		console.warn(`[groups] ${caller.did}'s confirmation in ${groupDid} stays`);
	await forgetJoinRequest(caller.did, groupDid);
	return { ok: true };
});

const NOT_A_MEMBER = 'The group host does not count you a member of this group.';

/** A member's own confirmation, for one who joined some other way than here: only once the host's
 *  records say they are a member, since a write the host would not count still lands in their
 *  own repo. */
export const confirmMember = command(v.object({ groupDid: didSchema }), async ({ groupDid }) => {
	const { caller, group } = await personIn(groupDid);
	const member = await atGroupsHost(groupDid, () => groups().person(caller).isMember(group));
	if (!member) error(409, NOT_A_MEMBER);
	// Written through their own server, so a failure there is named as theirs, not the host's.
	const written = await atGroupsHost(groupDid, () => writeConfirmation(caller, group));
	if (written === 'skipped') error(...REFUSED['no-permission']);
	return { ok: true };
});
