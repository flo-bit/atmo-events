import { env, waitUntil } from 'cloudflare:workers';
import { PUBLIC_PLC_URL } from '$app/env/public';
import {
	createGroupsIndex,
	type GroupRead,
	type GroupReadList,
	type GroupsRuntime
} from '@atmo-dev/contrail-groups';
import { type GroupAt, GroupsError, isGroupsError, metaOf } from '@atmo-dev/groups';
import {
	ABOUT_COLLECTION,
	CONFIG_COLLECTION,
	metaSpaceUri,
	membersSpaceUri
} from '@atmo-dev/groups/ids';
import { createSpacesWorker } from '@atmo-dev/contrail-spaces/worker';
import { getDelegationToken, PdsRequestError } from '@atmo-dev/contrail-spaces/consumer';
import { atprotoNetwork } from '#lib/atproto/network.js';
import { calendarLexicons } from '#lib/private-events/server/calendar-lexicons.js';
import { eventForProjection } from '#lib/private-events/server/projection-record.js';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import {
	EVENT_COLLECTION,
	RSVP_COLLECTION,
	PRIVATE_CALENDAR_TYPE
} from '#lib/private-events/ids.js';
import { readsOfThisRequest } from './request-reads';
import { ensureLeaveGuard, leaveGate, leavePending } from './leave-guard';
import { groups } from './groups';
import { errorKind } from './xrpc';

/** How old the synced roster may be before a visitor's access is checked with their group host
 *  again, which is also how long a member who was removed can still read what is stored here. The
 *  library's default is an hour. A minute costs a host exchange and a delegation from the
 *  visitor's own server for each visitor who arrives after it, until one of them has refreshed the
 *  roster, which is stored and shared; those who come after read locally. */
export const ROSTER_MAX_AGE_MS = 60_000;

// Group calendars and invitation calendars share a Space type but have different
// policy authorities. Keep their databases, credentials and access hooks separate.
function makeIndex(host: string) {
	const database = 'GROUPS_DB';
	const index = createGroupsIndex({ hosts: [host], database, rosterMaxAgeMs: ROSTER_MAX_AGE_MS });
	const spaces = createSpacesWorker(
		index.extend({
			projection: {
				namespace: 'rsvp.atmo.groups',
				profiles: [],
				constellation: false,
				collections: {
					event: { collection: EVENT_COLLECTION, validate: true },
					rsvp: { collection: RSVP_COLLECTION, validate: true }
				},
				validation: { verifyCid: true, strict: true }
			},
			lexicons: calendarLexicons,
			prepareRecord: { [EVENT_COLLECTION]: eventForProjection },
			bindings: { database },
			spaceTypes: {
				[PRIVATE_CALENDAR_TYPE]: index.contentType([EVENT_COLLECTION, RSVP_COLLECTION])
			},
			protocol: {
				...(PUBLIC_PLC_URL ? { plcUrl: PUBLIC_PLC_URL } : {}),
				fetch: (input, init) => {
					const { fetch: send } = atprotoNetwork();
					return send(input, init);
				}
			},
			notificationRegistration: 'disabled'
		})
	);
	index.attach(spaces);
	return index;
}
let cached: { host: string; index: ReturnType<typeof makeIndex> } | undefined;
const background = {
	waitUntil(task: Promise<unknown>) {
		waitUntil(task.catch(() => {}));
	},
	passThroughOnException() {}
} as unknown as ExecutionContext;

// Callers resolve the group's host before opening its pinned index.
export function groupIndex(origin: string): GroupsRuntime {
	if (groups().allowedOrigin(origin) !== origin)
		throw new GroupsError('not-a-group-host', 'Blocked group host');
	if (
		!env.GROUPS_DB ||
		env.GROUPS_DB === env.DB ||
		env.GROUPS_DB === env.INVITES_DB ||
		env.GROUPS_DB === env.REPORTS_DB ||
		env.GROUPS_DB === env.OAUTH_DB ||
		env.GROUPS_DB === env.SPACES_DB ||
		!env.SPACES_CREDENTIAL_ENCRYPTION_KEY
	)
		throw new GroupsError('unavailable', 'Groups needs a dedicated database and credential key');
	if (cached?.host !== origin) cached = { host: origin, index: makeIndex(origin) };
	// Reads this request starts in the same turn (one per group in Your events) share one D1 query.
	// Only this request's: a batch is run by the request that began it, so no request joins another's.
	const database = Object.create(env, { GROUPS_DB: { value: readsOfThisRequest(env.GROUPS_DB) } });
	return cached.index.integrated(database as never, background);
}

/** Tells the index of a change its host or the person's own server already took, which stands
 *  whatever happens here. A failure is logged by its kind and not thrown: the next read past the
 *  roster window asks the host again, so nobody reads longer than `ROSTER_MAX_AGE_MS` on a copy
 *  that missed it. `what` says what was taken, for the log. Whether the index was told. */
export async function afterAccepted(
	what: string,
	update: () => Promise<unknown>
): Promise<boolean> {
	try {
		await update();
		return true;
	} catch (e) {
		console.error(`[groups] ${what}, but the index was not told: ${errorKind(e)}`);
		return false;
	}
}

/** The caller's delegations for the index, and whether their own server last refused to sign one
 *  by saying the space is not there. It says so for a space it will not sign for, and also when it
 *  could not reach the group's host: the index counts any refusal there as one to sign in again
 *  for, which would tell someone who is merely not let in to allow atmo again. */
function delegationFor(caller: CallerSession) {
	let concealed = false;
	return {
		delegation: async (space: string) => {
			concealed = false;
			try {
				return await getDelegationToken(caller, space);
			} catch (e) {
				concealed = e instanceof PdsRequestError && e.code === 'SpaceNotFound';
				throw e;
			}
		},
		get concealed() {
			return concealed;
		}
	};
}

/** The person's own delegations, for the index to read back a write of theirs that their server
 *  already took when it holds no credential to sync the space with. */
export function ownDelegation(caller: CallerSession): (space: string) => Promise<string> {
	return delegationFor(caller).delegation;
}

async function openFor(index: GroupsRuntime, space: string, caller?: CallerSession) {
	const minted = caller ? delegationFor(caller) : null;
	const opened = await index.open({
		space,
		...(caller && minted ? { userDid: caller.did, delegation: minted.delegation } : {})
	});
	if (opened.read) return opened;
	if (opened.reason === 'refused') return null;
	// Only a missing grant is one to ask for again.
	if (opened.reason === 'reauthorize' && minted?.concealed) return null;
	if (opened.reason === 'reauthorize')
		throw new GroupsError('reauthorize', 'New grant needed', { reason: 'no-permission' });
	throw new GroupsError('unavailable', 'Group access could not be checked');
}

// Metadata and standing lack the calendar's transactional gate. Check both
// before opening a Space and after the last asynchronous index operation.
async function checkLeave(group: string, caller?: CallerSession, seen?: Seen) {
	const pending = seen?.pending ?? (caller ? await leavePending(group, caller.did) : false);
	if (pending) throw new GroupsError('unavailable', 'Group access is being cleared');
}

/** Whether a leave was pending, as asked in the same turn as a read that could not admit: the two
 *  share a database round trip, and the longer path that follows need not ask again. */
interface Seen {
	pending?: boolean;
}

/** What `index.read` admits the person to in one transaction with the leave guard, or null when it
 *  cannot say yes now: not provable from what is stored here, a leave in progress, a database that
 *  cannot take the read. Null sends the caller down the longer path that asks the host, which
 *  decides the same thing from the same stored facts but costs about thirty database calls to a
 *  read's one, and decides every refusal. A person never reads a group's own account as themself. */
async function admitted(
	index: GroupsRuntime,
	caller: CallerSession,
	group: string,
	space: string,
	lists: GroupReadList[] = [],
	seen?: Seen
) {
	if (caller.did === group) return null;
	try {
		await ensureLeaveGuard();
		const [snapshot, pending] = await Promise.all([
			index.read({
				...leaveGate(group, caller.did),
				userDid: caller.did,
				group,
				space,
				lists
			}),
			seen ? leavePending(group, caller.did).catch(() => undefined) : undefined
		]);
		if (seen) seen.pending = pending;
		return snapshot.read ? snapshot : null;
	} catch {
		return null;
	}
}

const metaLists = (group: string): GroupReadList[] => [
	{ collection: ABOUT_COLLECTION, did: group, limit: 5 },
	{ collection: CONFIG_COLLECTION, did: group, limit: 5 }
];

/** The group's profile from what `admitted` read: its own `self` records and its published policy. */
function metaFrom(group: string, found: NonNullable<Awaited<ReturnType<typeof admitted>>>) {
	const own = (list: { records: { rkey: string; did: string; value: unknown }[] }) =>
		list.records.find((record) => record.rkey === 'self' && record.did === group)?.value;
	const [about, config] = found.lists;
	return metaOf(
		group,
		own(about) as never,
		own(config) as never,
		found.view.target.published as never
	);
}

export async function indexedMeta(index: GroupsRuntime, group: string, caller?: CallerSession) {
	const space = metaSpaceUri(group);
	const seen: Seen = {};
	if (caller) {
		const found = await admitted(index, caller, group, space, metaLists(group), seen);
		if (found) return metaFrom(group, found);
	}
	await checkLeave(group, caller, seen);
	let opened;
	try {
		opened = await openFor(index, space, caller);
	} catch (e) {
		// Opening a space for a person first proves their standing in the roster, which someone who is
		// not a member cannot do, so a public group's meta space came back as unavailable for exactly the
		// visitors who need to read it to ask to join. Read it as anyone instead; only ever a success
		// replaces the first answer, so an outage or a refusal is still reported as it was.
		if (!caller || !isGroupsError(e, 'unavailable')) throw e;
		const publicly = await openFor(index, space).catch(() => null);
		if (!publicly) throw e;
		opened = publicly;
	}
	if (!opened) return null;
	// Opened as the person, the grant is stored now: read again in one snapshot, as a warm visit does.
	if (caller && opened.as === caller.did) {
		const found = await admitted(index, caller, group, space, metaLists(group));
		if (found) return metaFrom(group, found);
	}
	const info = await index.info({ group, userDid: opened.as });
	await checkLeave(group, caller);
	return info;
}

export async function indexedRoles(index: GroupsRuntime, group: GroupAt, caller: CallerSession) {
	const members = membersSpaceUri(group.did);
	const rolesFrom = (found: NonNullable<Awaited<ReturnType<typeof admitted>>>) => {
		const { standing } = found.view;
		if (!standing.fresh) throw new GroupsError('unavailable', 'Membership is stale');
		return standing.member ? standing.roles : null;
	};
	const seen: Seen = {};
	const found = await admitted(index, caller, group.did, members, [], seen);
	if (found) return rolesFrom(found);
	await checkLeave(group.did, caller, seen);
	const opened = await openFor(index, members, caller);
	if (!opened)
		throw new GroupsError('refused', 'Members unavailable', { reason: 'space-not-found' });
	// Opened as the person, the grant is stored now: read again in one snapshot, as a warm visit does.
	const again = await admitted(index, caller, group.did, members);
	if (again) return rolesFrom(again);
	const standing = await index.standing({ group: group.did, userDid: caller.did });
	await checkLeave(group.did, caller);
	if (!standing?.fresh) throw new GroupsError('unavailable', 'Membership is stale');
	return standing.member ? standing.roles : null;
}

/** A cold calendar was not opened because the request had used its share of opens. Nothing was
 *  decided about the person: the calendar is simply not read this time. */
export class OpenDeferred extends Error {
	constructor() {
		super('Too many calendars to open in one request');
	}
}

/** Cold visits prove this visitor's access to both Spaces, then read a new
 * snapshot. A failed decision never releases the initial snapshot. `opens` is the request's
 * share of cold opens (each asks the group's host and writes several rows): a calendar that needs
 * one when none is left throws `OpenDeferred`, and the next visit finds the others warm. */
export async function readIndexedCalendar(
	index: GroupsRuntime,
	caller: CallerSession,
	group: string,
	space: string,
	lists: GroupReadList[],
	opens?: { left: number }
) {
	await ensureLeaveGuard();
	const request = {
		...leaveGate(group, caller.did),
		userDid: caller.did,
		group,
		space,
		takedowns: true,
		lists
	};
	// The leave check shares the read's round trip, and is only used if the read is closed.
	const pending = leavePending(group, caller.did).catch(() => undefined);
	let snapshot = await index.read(request);
	if (!snapshot.read && snapshot.reason === 'closed') {
		if ((await pending) ?? (await leavePending(group, caller.did))) return null;
		if (opens && opens.left-- <= 0) throw new OpenDeferred();
		if (!(await openFor(index, space, caller))) return null;
		snapshot = await index.read(request);
	}
	if (snapshot.read) return snapshot;
	if (snapshot.reason === 'closed') return null;
	throw new GroupsError('unavailable', 'The group calendar could not be read');
}

/** Where a read stands after something was awaited: `same` when the person may still read what
 *  `snapshot` was read from and nothing it was decided on has changed; `changed` when they may
 *  still read it but the calendar moved on (any write there counts), so what was read is out of
 *  date; `gone` when the index says it is closed to them; `unknown` when it could not say
 *  (unavailable or unsupported), so nothing is decided. */
export async function readSince(
	index: GroupsRuntime,
	snapshot: Extract<GroupRead, { read: true }>
): Promise<'same' | 'changed' | 'gone' | 'unknown'> {
	const { userDid, group, space } = snapshot.view;
	await ensureLeaveGuard();
	const now = await index.read({ userDid, group, space, ...leaveGate(group, userDid) });
	if (!now.read) return now.reason === 'closed' ? 'gone' : 'unknown';
	return now.revision === snapshot.revision ? 'same' : 'changed';
}

/** Whether the person may still read what `snapshot` was read from, and nothing it was decided on
 *  has changed since. Ask after anything awaited between the read and the reply: a read that no
 *  longer holds, or holds on other evidence, releases nothing. */
export async function unchangedSince(
	index: GroupsRuntime,
	snapshot: Extract<GroupRead, { read: true }>
): Promise<boolean> {
	return (await readSince(index, snapshot)) === 'same';
}
