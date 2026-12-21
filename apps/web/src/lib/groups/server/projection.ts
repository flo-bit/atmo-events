import { env, waitUntil } from 'cloudflare:workers';
import { PUBLIC_PLC_URL } from '$app/env/public';
import {
	createGroupsIndex,
	type GroupReadList,
	type GroupsRuntime
} from '@atmo-dev/contrail-groups';
import { type GroupAt, GroupsError, metaOf } from '@atmo-dev/groups';
import {
	ABOUT_COLLECTION,
	CONFIG_COLLECTION,
	metaSpaceUri,
	membersSpaceUri,
	spaceRecordUri
} from '@atmo-dev/groups/ids';
import { createSpacesWorker } from '@atmo-dev/contrail-spaces/worker';
import { getDelegationToken } from '@atmo-dev/contrail-spaces/consumer';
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
import { directoryEnabled } from './enabled';
import { errorKind } from './xrpc';

/** How old the synced roster may be before a visitor's access is checked with their group host
 *  again, which is also how long a member who was removed can still read what is stored here. The
 *  library's default is an hour. A minute costs a host exchange and a delegation from the
 *  visitor's own server for each visitor who arrives after it, until one of them has refreshed the
 *  roster, which is stored and shared; those who come after read locally. */
export const ROSTER_MAX_AGE_MS = 60_000;

// Group calendars and invitation calendars share a Space type but have different
// policy authorities. Keep their databases, credentials and access hooks separate.
function makeIndex(hosts: string[], directory: boolean) {
	const database = 'GROUPS_DB';
	const index = createGroupsIndex({
		hosts,
		directory,
		database,
		rosterMaxAgeMs: ROSTER_MAX_AGE_MS
	});
	const spaces = createSpacesWorker(
		index.extend({
			projection: {
				namespace: 'rsvp.atmo.groups',
				profiles: [],
				constellation: false,
				collections: {
					event: { collection: EVENT_COLLECTION, validate: true },
					rsvp: { collection: RSVP_COLLECTION, validate: true, queryable: { 'subject.uri': {} } }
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
let cached: { key: string; index: ReturnType<typeof makeIndex> } | undefined;
const background = {
	waitUntil(task: Promise<unknown>) {
		waitUntil(task.catch(() => {}));
	},
	passThroughOnException() {}
} as unknown as ExecutionContext;

// Callers resolve the group's host before opening its pinned index.
export function groupIndex(origin: string): GroupsRuntime {
	return runtime([origin], directoryEnabled());
}

// Only the public directory may span hosts. Keep personal reads pinned to one.
export function directoryIndex(
	hosts: string[]
): Pick<GroupsRuntime, 'refreshPublic' | 'listPublic' | 'unlistPublic'> {
	if (!directoryEnabled()) throw new Error('Public group directory disabled');
	return runtime(hosts, true);
}

function runtime(hosts: string[], directory: boolean): GroupsRuntime {
	if (hosts.some((origin) => groups().allowedOrigin(origin) !== origin))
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
	const key = JSON.stringify([hosts, directory]);
	if (cached?.key !== key) cached = { key, index: makeIndex(hosts, directory) };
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

/** The person's own delegations, for the index to read back a write of theirs that their server
 *  already took when it holds no credential to sync the space with. */
export function ownDelegation(caller: CallerSession): (space: string) => Promise<string> {
	return (space) => getDelegationToken(caller, space);
}

async function openFor(
	index: GroupsRuntime,
	space: string,
	caller?: CallerSession,
	publicMeta = false
) {
	const opened = await index.open({
		space,
		...(caller ? { userDid: caller.did, delegation: ownDelegation(caller) } : {})
	});
	if (opened.read) return opened;
	if (opened.reason === 'refused') return null;
	if (opened.reason === 'unavailable') {
		// A PDS can conceal a host outage. This proves neither refusal nor missing consent.
		if (opened.delegation === 'concealed')
			throw new GroupsError('unavailable', 'Delegation unavailable');
		// A nonmember may lack roster evidence for an independently public profile.
		if (publicMeta && caller) {
			const anonymous = await index.open({ space }).catch(() => null);
			if (anonymous?.read) return anonymous;
		}
	}
	if (opened.reason === 'reauthorize')
		throw new GroupsError('reauthorize', 'New grant needed', { reason: 'no-permission' });
	throw new GroupsError('unavailable', 'Group access could not be checked');
}

// Also fence reads outside the transactional snapshot (info and standing).
async function checkLeave(index: GroupsRuntime, group: string, caller?: CallerSession) {
	if (caller && (await leavePending(index, group, caller.did)))
		throw new GroupsError('unavailable', 'Group access is being cleared');
}

/** Only missing evidence permits recovery. A veto or failed read stops here. */
async function admitted(
	index: GroupsRuntime,
	caller: CallerSession,
	group: string,
	space: string,
	lists: GroupReadList[] = []
) {
	if (caller.did === group) {
		await checkLeave(index, group, caller);
		return null;
	}
	await ensureLeaveGuard(index);
	// Missing evidence can short-circuit the gate. Batch an independent
	// leave check with admission before taking the recovery path.
	const [snapshot, pending] = await Promise.all([
		index.read({ ...leaveGate(group, caller.did), userDid: caller.did, group, space, lists }),
		leavePending(index, group, caller.did)
	]);
	if (pending) throw new GroupsError('unavailable', 'Group access is being cleared');
	if (snapshot.read) return snapshot;
	if (snapshot.reason !== 'closed' || snapshot.gateRejected)
		throw new GroupsError('unavailable', 'Group access could not be checked');
	return null;
}

const metaLists = (group: string): GroupReadList[] =>
	[ABOUT_COLLECTION, CONFIG_COLLECTION].map((collection) => ({
		collection,
		filterIn: { values: [spaceRecordUri(metaSpaceUri(group), group, collection, 'self')] },
		limit: 1
	}));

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
	if (caller) {
		const found = await admitted(index, caller, group, space, metaLists(group));
		if (found) return metaFrom(group, found);
	}
	const opened = await openFor(index, space, caller, true);
	if (!opened) return null;
	// Opened as the person, the grant is stored now: read again in one snapshot, as a warm visit does.
	if (caller && opened.as === caller.did) {
		const found = await admitted(index, caller, group, space, metaLists(group));
		if (found) return metaFrom(group, found);
	}
	const info = await index.info({ group, userDid: opened.as });
	await checkLeave(index, group, caller);
	return info;
}

export async function indexedRoles(index: GroupsRuntime, group: GroupAt, caller: CallerSession) {
	const members = membersSpaceUri(group.did);
	const rolesFrom = (found: NonNullable<Awaited<ReturnType<typeof admitted>>>) => {
		const { standing } = found.view;
		if (!standing.fresh) throw new GroupsError('unavailable', 'Membership is stale');
		return standing.member ? standing.roles : null;
	};
	const found = await admitted(index, caller, group.did, members);
	if (found) return rolesFrom(found);
	const opened = await openFor(index, members, caller);
	if (!opened)
		throw new GroupsError('refused', 'Members unavailable', { reason: 'space-not-found' });
	// Opened as the person, the grant is stored now: read again in one snapshot, as a warm visit does.
	const again = await admitted(index, caller, group.did, members);
	if (again) return rolesFrom(again);
	const standing = await index.standing({ group: group.did, userDid: caller.did });
	await checkLeave(index, group.did, caller);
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
	await ensureLeaveGuard(index);
	const request = {
		...leaveGate(group, caller.did),
		userDid: caller.did,
		group,
		space,
		takedowns: true,
		lists
	};
	// Even on missing evidence (before the gate), a pending leave prevents recovery.
	const [initial, pending] = await Promise.all([
		index.read(request),
		leavePending(index, group, caller.did)
	]);
	if (pending) return null;
	let snapshot = initial;
	if (!snapshot.read && snapshot.reason === 'closed') {
		if (snapshot.gateRejected) return null;
		if (opens && opens.left-- <= 0) throw new OpenDeferred();
		if (!(await openFor(index, space, caller))) return null;
		snapshot = await index.read(request);
	}
	if (snapshot.read) return snapshot;
	if (snapshot.reason === 'closed') return null;
	throw new GroupsError('unavailable', 'The group calendar could not be read');
}
