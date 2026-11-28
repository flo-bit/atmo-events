// A person's own acts at a group's host: join, cancel a request, leave, the list of their groups,
// and their own request read back. Each goes to the group's own host, the PDS its DID document
// names, as the person, by service auth their PDS signs for that host's checked DID and the exact
// method. A host this site does not ask, or whose DID is not its own, is refused before any pass is
// asked for. The host decides every act: there is no check here it does not also make.
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { fetchOtherServer } from '#lib/spaces/server/other-servers.js';
import {
	ACTOR_GROUPS_NSID,
	CANCEL_JOIN_REQUEST_NSID,
	JOIN_REQUEST_NSID,
	LEAVE_GROUP_NSID,
	REQUEST_JOIN_NSID
} from '../scopes';
import { withdrawConfirmation } from './confirmation';
import type { ResolvedGroup } from './group';
import { allowedHostOrigin, groupHostInfo, NotAGroupHost, type GroupHostInfo } from './host-api';
import { ANSWER_LIMIT_BYTES, answerError, readXrpc, XrpcError } from './xrpc';

const GET_SERVICE_AUTH = 'com.atproto.server.getServiceAuth';

/** Why the host did not do what the person asked, each worded for them on the group's page. */
export type GroupActionRefusal =
	/** The spec's: the group joins by invitation only. */
	| 'join-closed'
	/** The spec's: the host has no such group. */
	| 'group-not-found'
	/** The host's own `LastConfigurer`: the only one left who could run the group may not leave. */
	| 'last-admin'
	/** Their PDS would not vouch for them to the host: the permission is missing. */
	| 'no-permission';

export class GroupActionRefused extends Error {
	constructor(readonly reason: GroupActionRefusal) {
		super(`the group host refused: ${reason}`);
		this.name = 'GroupActionRefused';
	}
}

/** The person's own server or session failed them before the host was asked: a refresh that no
 *  longer works, or their PDS not answering, or refusing the call for another reason. */
export class OwnServerFailed extends Error {
	constructor(readonly cause: unknown) {
		super("the person's own server did not vouch for them");
		this.name = 'OwnServerFailed';
	}
}

const REFUSALS: Record<string, GroupActionRefusal> = {
	JoinClosed: 'join-closed',
	GroupNotFound: 'group-not-found',
	// The group host's own name, not in the spec's leaveGroup lexicon.
	LastConfigurer: 'last-admin'
};

type HostRequest = { body: Record<string, unknown> } | { query: Record<string, string> };

/** The group's host does not have `nsid`, one of the reference host's own methods outside the spec:
 *  a host that cannot tell, not one that failed. */
export class HostLacksMethod extends Error {
	constructor(
		readonly origin: string,
		readonly nsid: string
	) {
		super(`${origin} does not have ${nsid}`);
		this.name = 'HostLacksMethod';
	}
}

/** The reference host's own methods, which the spec does not ask every host to have. */
const OWN_METHOD_PREFIX = 'org.atgrp.internal.';
/** How long a host is taken to lack one of them, before it is asked again. */
const LACKING_TTL_MS = 60 * 60 * 1000;
/** Hosts and methods kept at most; the one noted longest ago goes first. */
const LACKING_KEPT = 256;
const lacking = new Map<string, number>();

const lackingKey = (origin: string, nsid: string) => `${origin} ${nsid}`;

/** Whether the host at `origin` was found, within the hour, to lack `nsid`. */
export function hostLacks(origin: string, nsid: string): boolean {
	const until = lacking.get(lackingKey(origin, nsid));
	if (until === undefined) return false;
	if (until > Date.now()) return true;
	lacking.delete(lackingKey(origin, nsid));
	return false;
}

function noteLacking(origin: string, nsid: string): void {
	const key = lackingKey(origin, nsid);
	lacking.delete(key);
	lacking.set(key, Date.now() + LACKING_TTL_MS);
	while (lacking.size > LACKING_KEPT) lacking.delete(lacking.keys().next().value!);
}

/** For tests. */
export function forgetLackingMethods(): void {
	lacking.clear();
}

/** How a server says it has no such method: XRPC's 501 `MethodNotImplemented` (the reference PDS's
 *  answer), or a 404 that names nothing else, bare as a router without the route sends it, or as
 *  `XRPCNotSupported`, the name the protocol's client gives a bare 404. */
function isNotImplemented(answer: { status: number; error: string | null }): boolean {
	if (answer.status === 501 || answer.error === 'MethodNotImplemented') return true;
	return answer.status === 404 && (answer.error === null || answer.error === 'XRPCNotSupported');
}

/** A group as its DID document names its host. */
export type GroupAt = Pick<ResolvedGroup, 'did' | 'pds'>;

/** The group's own host, checked: `NotAGroupHost`, with no request made, for one this site does not
 *  ask, and for one whose DID is not its own. */
async function hostOf(group: GroupAt): Promise<GroupHostInfo> {
	const origin = allowedHostOrigin(group.pds);
	if (!origin) throw new NotAGroupHost(`${group.did}'s host is not one this site asks`);
	return groupHostInfo(origin);
}

/** Calls `nsid` at the group host `host` as the person: the pass is for its checked DID, and the
 *  call goes to its origin alone. A refusal the person can act on throws `GroupActionRefused`; one
 *  of the reference host's own methods that the host lacks, `HostLacksMethod`, remembered for an
 *  hour, in which it is not asked again; any other failure an `XrpcError`. */
async function asPerson(
	caller: CallerSession,
	host: GroupHostInfo,
	nsid: string,
	request: HostRequest
): Promise<Record<string, unknown>> {
	const optional = nsid.startsWith(OWN_METHOD_PREFIX);
	if (optional && hostLacks(host.origin, nsid)) throw new HostLacksMethod(host.origin, nsid);
	const auth = await caller
		.handle(`/xrpc/${GET_SERVICE_AUTH}?${new URLSearchParams({ aud: host.did, lxm: nsid })}`, {
			method: 'GET'
		})
		.then(readXrpc)
		.catch((e) => {
			throw new OwnServerFailed(e);
		});
	if (!auth.ok) {
		console.warn(`[groups] ${caller.did}'s PDS gave no service auth for ${nsid}: ${auth.status}`);
		if (auth.status === 403 || auth.error === 'ScopeMissingError') {
			throw new GroupActionRefused('no-permission');
		}
		throw new OwnServerFailed(answerError(GET_SERVICE_AUTH, auth));
	}
	if (typeof auth.data.token !== 'string') throw new Error(`${GET_SERVICE_AUTH} returned no token`);

	const authorization = `Bearer ${auth.data.token}`;
	const res =
		'query' in request
			? await fetchOtherServer(
					new URL(`/xrpc/${nsid}?${new URLSearchParams(request.query)}`, host.origin),
					{ method: 'GET', headers: { authorization } }
				)
			: await fetchOtherServer(new URL(`/xrpc/${nsid}`, host.origin), {
					method: 'POST',
					headers: { authorization, 'content-type': 'application/json' },
					body: JSON.stringify(request.body)
				});
	const answer = await readXrpc(res, { limit: ANSWER_LIMIT_BYTES });
	if (answer.ok) return answer.data;
	if (optional && isNotImplemented(answer)) {
		console.info(`[groups] ${host.origin} does not have ${nsid}: ${answer.status}`);
		noteLacking(host.origin, nsid);
		throw new HostLacksMethod(host.origin, nsid);
	}
	const reason = answer.error ? REFUSALS[answer.error] : undefined;
	if (reason) throw new GroupActionRefused(reason);
	throw answerError(nsid, answer);
}

export type JoinOutcome = 'joined' | 'pending';

/** An open group admits at once; one that approves its members queues the request, and asking
 *  again is answered with the request still waiting. A member is answered with their membership.
 *  The confirmation is the caller's to write (../members.remote.ts). */
export async function requestJoin(
	caller: CallerSession,
	group: GroupAt,
	message: string | null
): Promise<JoinOutcome> {
	const answer = await asPerson(caller, await hostOf(group), REQUEST_JOIN_NSID, {
		body: { group: group.did, ...(message ? { message } : {}) }
	});
	if (answer.status === 'admitted') return 'joined';
	if (answer.status === 'pending') return 'pending';
	throw new Error(`${REQUEST_JOIN_NSID} answered status ${String(answer.status)}`);
}

/** `cancelled` now; `not-waiting` when the host had no request waiting (`JoinRequestNotFound`),
 *  which it answers alike for one its admins admitted, one they declined and one withdrawn
 *  elsewhere: the caller looks into which. */
export async function cancelJoinRequest(
	caller: CallerSession,
	group: GroupAt
): Promise<'cancelled' | 'not-waiting'> {
	const host = await hostOf(group);
	try {
		await asPerson(caller, host, CANCEL_JOIN_REQUEST_NSID, { body: { group: group.did } });
		return 'cancelled';
	} catch (e) {
		if (e instanceof XrpcError && e.error === 'JoinRequestNotFound') return 'not-waiting';
		throw e;
	}
}

/** Whether the person's own request to join still waits, by the host's own
 *  `org.atgrp.internal.getJoinRequest`. The host answers with none once its admins decided it,
 *  either way, or it was withdrawn, and never says which. `HostLacksMethod` at a host without it. */
export async function ownJoinRequest(caller: CallerSession, group: GroupAt): Promise<boolean> {
	const answer = await asPerson(caller, await hostOf(group), JOIN_REQUEST_NSID, {
		query: { group: group.did }
	});
	return answer.request !== undefined && answer.request !== null;
}

/** The spec asks a member who leaves to delete their confirmation too, in no order. It goes only
 *  once the host has taken the leave, so a leave it refuses, such as the last admin's, or one that
 *  fails, leaves them a member who is still confirmed. Not a member already (the host's own
 *  `NotAMember`) is what they asked for, and their confirmation goes as well. */
export async function leaveGroup(caller: CallerSession, group: GroupAt): Promise<void> {
	const host = await hostOf(group);
	try {
		await asPerson(caller, host, LEAVE_GROUP_NSID, { body: { group: group.did } });
	} catch (e) {
		if (!(e instanceof XrpcError && e.error === 'NotAMember')) throw e;
	}
	await withdrawConfirmation(caller, group.did);
}

export interface ActorGroup {
	did: string;
	handle: string;
	/** Only when the person may read the group's meta space. */
	displayName: string | null;
}

const ACTOR_GROUPS_LIMIT = 100;
const MAX_ACTOR_GROUP_PAGES = 5;

export interface ActorGroups {
	groups: ActorGroup[];
	/** The host had more pages when listing stopped, or offered more that could not be read, so a
	 *  group missing from `groups` may still be one the person is in. */
	cutOff: boolean;
}

/** The groups the person is in at the group host at `origin`. The spec has no way to list them, so
 *  this is the host's own `org.atgrp.internal.getActorGroups`, and the one place that calls it.
 *  `HostLacksMethod` at a host without it. */
export async function actorGroups(caller: CallerSession, origin: string): Promise<ActorGroups> {
	const host = await groupHostInfo(origin);
	const groups: ActorGroup[] = [];
	let cursor: string | undefined;
	let cutOff = false;
	for (let page = 0; page < MAX_ACTOR_GROUP_PAGES; page++) {
		const answer = await asPerson(caller, host, ACTOR_GROUPS_NSID, {
			query: { actor: caller.did, limit: String(ACTOR_GROUPS_LIMIT), ...(cursor ? { cursor } : {}) }
		});
		const listed = Array.isArray(answer.groups) ? answer.groups : [];
		for (const entry of listed) {
			const { did, handle, displayName } = (entry ?? {}) as Record<string, unknown>;
			if (typeof did !== 'string' || !did.startsWith('did:') || typeof handle !== 'string') {
				continue;
			}
			const name = typeof displayName === 'string' ? displayName.trim() : '';
			groups.push({ did, handle, displayName: name || null });
		}
		const next = typeof answer.cursor === 'string' && answer.cursor ? answer.cursor : undefined;
		if (!next) break;
		// A cursor that repeats, or one given with an empty page, leads nowhere, though the host
		// still says there is more.
		if (next === cursor || listed.length === 0) {
			cutOff = true;
			break;
		}
		cursor = next;
		cutOff = page === MAX_ACTOR_GROUP_PAGES - 1;
	}
	return { groups, cutOff };
}
