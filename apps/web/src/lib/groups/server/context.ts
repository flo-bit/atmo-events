// The one way into a group page, so no route makes a lookup of its own that could reveal
// a group. A visitor sees a group only through its declaration; a person the group host lets
// read its meta space sees it with their own access; someone who linked it sees it as the
// group does. Every refusal is the same 404.
import { hasConfirmation } from './confirmation';
import { groupIndex, indexedRoles } from './projection';
import { waitUntil } from 'cloudflare:workers';
import { error } from '@sveltejs/kit';
import type { OAuthSession } from '@atcute/oauth-node-client';
import { isRefusal, type GroupAt } from '@atmo-dev/groups';
import { ADMIN_ROLE } from '@atmo-dev/groups/ids';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import {
	ACTOR_GROUPS_NSID,
	groupAbilities,
	holdsConfirmationGrant,
	holdsMetaRead,
	holdsParticipate,
	holdsRpc,
	JOIN_REQUEST_NSID,
	type GroupAbilities
} from '../scopes';
import {
	isDeclared,
	linkHost,
	linkStillAtHost,
	notifyIndex,
	readCachedProfiles,
	readLinkedMeta,
	readPublicMeta,
	repoHasDeclaration,
	resolveGroup,
	storeCachedProfile,
	syncDeclarationIndex,
	type CachedGroupProfile,
	type GroupMeta,
	type GroupProfile,
	type LinkedMeta,
	type ResolvedGroup
} from './group';
import { PROFILE_FRESH_MS } from './declared';
import { declarationUri, groupPicturePath } from '../ids';
import { requireGroupsEnabled } from './enabled';
import { ACTOR_GROUPS_MAX, groups } from './groups';
import { groupHostCheck } from './host-api';
import { within } from './limits';
import {
	isAmbiguousDenial,
	isPermissionRefusal,
	readMetaAsPerson,
	type PersonalMeta
} from './person';
import { groupHandle, groupSession, groupSignInAvailable, hasGroupSession } from './sign-in';
import {
	errorKind,
	hostLacksMethod,
	isLinkBroken,
	isRoleRefused,
	isSpaceRefused,
	type XrpcHandle
} from './xrpc';

/** Byte for byte, so the causes cannot be told apart. */
export const GROUP_NOT_FOUND = 'Group not found';

/** When the host could not say whether the person may see a group they are in. */
export const GROUP_UNCHECKED = 'This group could not be checked right now. Try again shortly.';

/** To someone who linked the group, whose role does not let the link post as it. */
export const NO_POSTING = "Your role in this group doesn't let you post its events.";

export interface GroupView {
	did: string;
	handle: string | null;
	name: string;
	description: string | null;
	/** Its website, as its about record gives it: only an http(s) URL. */
	website: string | null;
	/** Where this site serves its picture, for a public group whose about record names one. */
	avatar: string | null;
	/** The group's own address, from its verified handle: see `groupHome`. */
	home: string | null;
	/** Its group host's own site: the origin of the PDS its DID document names. */
	hostSite: GroupHostSite | null;
	/** Whether this site acts at its group host at all, any host it asks (`allowedOrigin`) that
	 *  passed the check of a group host (`groupHostCheck`): joining it, reading it with the caller's
	 *  own access, and posting for it through a link. */
	canAct: boolean;
	/** The caller's link works: present while the group's host takes it and it may post. */
	linked: LinkedGroup | null;
	/** The caller's link needs approving again: the session no longer restores or the host no
	 *  longer takes it, or it was approved at a host that is no longer the group's. Approving again
	 *  replaces it. */
	relink: boolean;
	/** The caller's link cannot post: the host refuses it for their role, or it was approved without
	 *  posting. Kept, so it works again once an admin changes the role. */
	cannotPost: boolean;
	/** The caller has a link stored here, in any of those states or none that could be read just
	 *  now, so they can unlink it. A link that could not be read shows what a visitor sees. */
	hasLink: boolean;
	/** Present when the group host let the caller read the group with their own access. */
	personal: PersonalMeta | null;
	/** The caller's own read of the group could not be made just now: its host down, slow or
	 *  answering an error, or unclear about a group they are in. Never for a refusal, nor for anyone
	 *  it was not tried for. The page says so, and offers nothing. */
	unchecked: boolean;
	/** Whether the host's records count the caller a member; null when they could not be read. */
	member: boolean | null;
	/** Whether the roles they hold there include the admin one. */
	admin: boolean;
	/** For a member whose sign-in may write it: whether their own confirmation is there. Null for
	 *  anyone else, and when it could not be read. */
	confirmed: boolean | null;
	/** Not a member, with a request to join waiting at the host, as its own getJoinRequest says. */
	requested: boolean;
	/** Signed in, at a group whose host this site acts at, without the group permissions their own sign-in
	 *  needs to join it or see it as a member, or with them refused by their server or the host. */
	askAccess: boolean;
}

export interface LinkedGroup {
	meta: LinkedMeta;
	listed: boolean;
	/** What the session's granted scope lets it do; the host still checks the roles at each write. */
	can: GroupAbilities;
}

export interface GroupWriter {
	did: string;
	handle: XrpcHandle;
	/** The origin of the host the link was approved at, which is still the group's host: where the
	 *  group's spaces are read through the link, never one its DID document names since. */
	origin: string;
}

/** The longest a page waits on the reads through a link, every call in them together: each call
 *  has its own limit, and a host that is down would otherwise cost the sum of them. */
export const LINKED_READ_LIMIT_MS = 10_000;

/** `refused`: the host no longer takes the session. `no-role`: the link can't post, public or
 *  members-only events, nor turn members-only events on, as approved or for the person's role now.
 *  `unread`: the host did not answer in time, failed, or refused the read for another reason, such
 *  as a group it no longer shows this site: the page shows what a visitor sees, never an error, so
 *  the person can still see its events and unlink it. */
type LinkedRead = LinkedGroup | 'refused' | 'no-role' | 'unread';

async function linkedRead(session: OAuthSession, groupDid: string): Promise<LinkedRead> {
	return within(readLinked(session, groupDid), LINKED_READ_LIMIT_MS, () => {
		console.warn("[groups] a link's read had no answer in time");
		return 'unread' as const;
	});
}

async function readLinked(session: OAuthSession, groupDid: string): Promise<LinkedRead> {
	const handle = groupHandle(session);
	try {
		// Read at the host the link was approved at, whatever the group's DID document says now, so
		// a document changed since the link cannot send the link's reads elsewhere.
		const origin = await linkHost(session);
		if (!origin) throw new Error('the link was approved at a host this site does not ask');
		const [meta, listed, token] = await Promise.all([
			readLinkedMeta(handle, groupDid, origin),
			repoHasDeclaration(handle, groupDid),
			// As granted at the approval; a refresh would not change it.
			session.getTokenInfo(false)
		]);
		const can = groupAbilities(token.scope, groupDid);
		// Members-only events count: posting them, or turning them on, which a link may do first.
		if (!can.post && !can.membersOnly && !can.turnOnMembersOnly) {
			console.info('[groups] a link was approved without posting');
			return 'no-role';
		}
		return { meta, listed, can };
	} catch (e) {
		if (isLinkBroken(e)) return 'refused';
		// Their role was lowered or taken away, so the session's scope or its credential for the
		// meta space was refused.
		if (isRoleRefused(e)) {
			console.info(`[groups] the host refused a link: ${errorKind(e)}`);
			return 'no-role';
		}
		// The space is gone, or not shown to this site: the link stays, since it may read again once
		// the host does.
		if (isSpaceRefused(e)) {
			console.info(`[groups] the host did not let a link read the group: ${errorKind(e)}`);
		} else {
			console.error(`[groups] a link could not read the group: ${errorKind(e)}`);
		}
		return 'unread';
	}
}

/** Whether the person's groups at the group's own host include it, by that host's own list
 *  (`org.atgrp.internal.getActorGroups`); null when their sign-in can't ask for it, the host did
 *  not answer, or the list was cut off without it; `no-list` when the host has no such list, which
 *  is not the spec's. */
async function hostListsGroup(
	caller: CallerSession,
	groupDid: string,
	hostOrigin: string
): Promise<boolean | null | 'no-list'> {
	if (!holdsRpc(caller.scope, ACTOR_GROUPS_NSID)) return null;
	try {
		const { groups: listed, cutOff } = await groups()
			.person(caller)
			.getGroups(hostOrigin, { max: ACTOR_GROUPS_MAX });
		if (listed.some((group) => group.did === groupDid)) return true;
		return cutOff ? null : false;
	} catch (e) {
		if (hostLacksMethod(e)) return 'no-list';
		console.warn(`[groups] a person's groups could not be listed: ${errorKind(e)}`);
		return null;
	}
}

/** Listed, or a list their sign-in may ask for that did not come: only the host's answer that
 *  leaves the group out says no. A host with no list cannot say they are in it, so it is no. */
async function knowsGroup(
	caller: CallerSession,
	groupDid: string,
	hostOrigin: string
): Promise<boolean> {
	if (!holdsRpc(caller.scope, ACTOR_GROUPS_NSID)) return false;
	const listed = await hostListsGroup(caller, groupDid, hostOrigin);
	return listed === true || listed === null;
}

/** The roles the person holds, or false for someone who is not a member. An ambiguous refusal of
 *  the members space is settled by the host's own list of their groups, so a brief failure never
 *  shows a member a Join button: null, could not tell, unless the list says they are not in it. */
async function membershipOf(
	caller: CallerSession,
	group: GroupAt
): Promise<string[] | false | null | 'no-permission'> {
	try {
		const index = groupIndex(group.origin);
		return (await indexedRoles(index, group, caller)) ?? false;
	} catch (e) {
		if (isPermissionRefusal(e)) return 'no-permission';
		if (isAmbiguousDenial(e)) {
			return (await hostListsGroup(caller, group.did, group.origin)) === false ? false : null;
		}
		console.warn(`[groups] a membership could not be read: ${errorKind(e)}`);
		return null;
	}
}

interface PersonalRead {
	meta: PersonalMeta | null;
	member: boolean | null;
	admin: boolean;
	confirmed: boolean | null;
	/** Their PDS or the host refused the permission or the app, not the person: they are asked to
	 *  allow atmo again. */
	refused: boolean;
	/** The host could not be asked about a group the person is in: never a reason to act, only to
	 *  say "try again". */
	unsure: boolean;
}

/** A member's own confirmation, read so the page can offer to save it. */
async function ownConfirmation(caller: CallerSession, group: GroupAt): Promise<boolean | null> {
	return hasConfirmation(caller, group).catch((e) => {
		console.warn(`[groups] a confirmation could not be read: ${errorKind(e)}`);
		return null;
	});
}

/** Whether someone who is not a member has a request waiting, by the host's own
 *  `org.atgrp.internal.getJoinRequest`, which their sign-in holds whenever it may join. A host that
 *  cannot say counts as none: asking again is answered with the request still waiting. */
async function requestWaiting(caller: CallerSession, group: GroupAt): Promise<boolean> {
	if (!holdsRpc(caller.scope, JOIN_REQUEST_NSID)) return false;
	return groups()
		.person(caller)
		.getJoinRequest(group)
		.then(
			(request) => request !== null,
			(e) => {
				if (!hostLacksMethod(e)) {
					console.warn(`[groups] a request to join was not read back: ${errorKind(e)}`);
				}
				return false;
			}
		);
}

/** The group read with the caller's own access, at its host's checked origin, whether they are a
 *  member, and, for a member, whether they confirmed it. */
async function personalRead(
	caller: CallerSession,
	groupDid: string,
	hostOrigin: string
): Promise<PersonalRead> {
	const group: GroupAt = { did: groupDid, origin: hostOrigin };
	let meta: PersonalMeta;
	try {
		meta = await readMetaAsPerson(caller, group);
	} catch (e) {
		if (isRefusal(e) || isPermissionRefusal(e)) {
			const unsure = isAmbiguousDenial(e) && (await knowsGroup(caller, groupDid, hostOrigin));
			return {
				meta: null,
				member: null,
				admin: false,
				confirmed: null,
				refused: isPermissionRefusal(e),
				unsure
			};
		}
		console.error(`[groups] the meta space could not be read as a person: ${errorKind(e)}`);
		return {
			meta: null,
			member: null,
			admin: false,
			confirmed: null,
			refused: false,
			unsure: true
		};
	}
	const membership = await membershipOf(caller, group);
	const roles = Array.isArray(membership) ? membership : null;
	const member = roles ? true : membership === false ? false : null;
	const confirmed =
		member && holdsConfirmationGrant(caller.scope, 'create', groupDid)
			? await ownConfirmation(caller, group)
			: null;
	return {
		meta,
		member,
		admin: roles?.includes(ADMIN_ROLE) ?? false,
		confirmed,
		refused: membership === 'no-permission',
		unsure: false
	};
}

/** The longest a page waits on a read as anyone. One that takes longer goes on, so the next view
 *  has what it finds. */
export const PUBLIC_READ_LIMIT_MS = 3_000;

type PublicRead = GroupMeta | 'closed' | 'no-answer';

/** A copy read at the group's host within PROFILE_FRESH_MS. */
function isCurrent(cached: CachedGroupProfile | null | undefined): boolean {
	return cached?.checkedAt !== undefined && Date.now() - cached.checkedAt < PROFILE_FRESH_MS;
}

/** The group read as anyone (`readPublicMeta`), at its host's checked origin. What it finds is kept
 *  for the lists, and a group its host says is closed to anyone loses its copy. A refusal of anything
 *  else, or a host down, slow or switched off, is `no-answer`, and the copy stays. Never throws. */
async function publicRead(group: ResolvedGroup, origin: string): Promise<PublicRead> {
	const store = (meta: GroupMeta) =>
		storeCachedProfile(group, meta).catch((e) => {
			console.warn(`[groups] the cached profile could not be stored: ${errorKind(e)}`);
		});
	const reading = readPublicMeta(group.did, origin).then(
		async (meta): Promise<PublicRead> => {
			await store(meta === 'closed' ? { profile: null, public: false } : meta);
			return meta;
		},
		(e): PublicRead => {
			console.warn(`[groups] no answer to a read as anyone: ${errorKind(e)}`);
			return 'no-answer';
		}
	);
	waitUntil(reading);
	return within(reading, PUBLIC_READ_LIMIT_MS, () => 'no-answer' as const);
}

/** Groups the index was asked for and still lacked, by when, so a page nobody can find a
 *  declaration for (a concealed group, an account that is none) is not asked for on every view:
 *  each ask costs a DID lookup, a read of the record and several queries. Kept per isolate, so
 *  nothing is written; one that restarts or another that serves the next view asks again. */
const missedDeclarations = new Map<string, number>();
export const MISSED_DECLARATION_MS = 10 * 60 * 1000;
export const MISSED_DECLARATIONS_MAX = 500;

function recentlyMissed(did: string): boolean {
	const at = missedDeclarations.get(did);
	if (at === undefined) return false;
	if (Date.now() - at < MISSED_DECLARATION_MS) return true;
	missedDeclarations.delete(did);
	return false;
}

function noteMissed(did: string): void {
	// Re-adding puts it last, so the first key is always the oldest.
	missedDeclarations.delete(did);
	missedDeclarations.set(did, Date.now());
	while (missedDeclarations.size > MISSED_DECLARATIONS_MAX) {
		missedDeclarations.delete(missedDeclarations.keys().next().value as string);
	}
}

/** For tests: forget every miss. */
export function forgetMissedDeclarations(): void {
	missedDeclarations.clear();
}

/** `person` is the caller's own session, for the page that reads the group as they may see it. */
export async function groupView(
	actor: string,
	callerDid: string | null,
	person: CallerSession | null = null
): Promise<GroupView> {
	requireGroupsEnabled();
	const group = await resolveGroup(actor);
	if (!group) error(404, GROUP_NOT_FOUND);
	/** Its group host, when it is one this site asks at all and not a server found to be no group
	 *  host. Acts there are offered only once it passed the check; one down or slow is still read,
	 *  as a stopped host is. */
	const allowed = groups().allowedOrigin(group.pds);
	const checking = allowed === null ? null : groupHostCheck(allowed);

	let linked: GroupView['linked'] = null;
	let relink = false;
	let cannotPost = false;
	let session: OAuthSession | null = null;
	if (callerDid) {
		try {
			session = await groupSession(group.did, callerDid);
		} catch (e) {
			// A stored session that no longer restores: linking again replaces it.
			console.warn(`[groups] a link's session did not restore: ${errorKind(e)}`);
			relink = true;
		}
	}
	const hasLink = relink || session !== null;
	const hostCheck = (await checking) ?? 'not-a-host';
	const hostOrigin = hostCheck === 'not-a-host' ? null : allowed;
	// A link is read only while the host it was approved at is still the group's host, and through
	// that host. One to a group that moved needs approving again at its new host; one at a host this
	// site no longer asks can only come off.
	const stillAtHost =
		session && hostOrigin !== null ? await linkStillAtHost(session, group) : false;
	if (stillAtHost === false && session !== null && hostOrigin !== null) relink = true;
	if (session && callerDid && stillAtHost !== false) {
		const read = await linkedRead(session, group.did);
		if (read === 'refused') relink = true;
		else if (read === 'no-role') cannotPost = true;
		else if (read !== 'unread') {
			linked = read;
			await storeCachedProfile(group, read.meta).catch((e) => {
				console.warn(`[groups] the cached profile could not be stored: ${errorKind(e)}`);
			});
			// Listed or unlisted by the group host itself, perhaps, which the index may not know yet.
			await syncDeclarationIndex(group.did, read.listed);
		}
	}

	// Only for a group at a host this site asks, and read at that host's origin: a group anywhere
	// else shows only through its declaration.
	const caller = person && person.did === callerDid ? person : null;
	let personal: PersonalRead = {
		meta: null,
		member: null,
		admin: false,
		confirmed: null,
		refused: false,
		unsure: false
	};
	if (hostOrigin !== null && caller && holdsMetaRead(caller.scope)) {
		personal = await personalRead(caller, group.did, hostOrigin);
		if (personal.meta && !linked) {
			await storeCachedProfile(group, personal.meta).catch((e) => {
				console.warn(`[groups] the cached profile could not be stored: ${errorKind(e)}`);
			});
		}
	}

	// Without a working link or their own access the caller sees what any visitor does, so the
	// declaration decides, even for someone whose link broke. Except that someone with a link
	// stored here still gets the page, to unlink it: bare, with only what anyone could learn, its
	// handle and public events, never a cached name.
	let bare = false;
	if (!linked && !personal.meta) {
		let declared: boolean;
		try {
			declared = await isDeclared(group.did);
			// A group made before groups were on is not in the index until the scheduled catch-up
			// reaches it, so a group at a host this site asks, and not found, is asked for once. A
			// group whose host deleted its declaration (it is concealed) has none to find, and
			// stays not found.
			if (!declared && hostOrigin !== null && !recentlyMissed(group.did)) {
				await notifyIndex(declarationUri(group.did));
				declared = await isDeclared(group.did);
				if (declared) missedDeclarations.delete(group.did);
				else noteMissed(group.did);
			}
		} catch (e) {
			console.error(`[groups] the declaration could not be read: ${errorKind(e)}`);
			error(503, 'Groups are unavailable right now');
		}
		if (!declared && !hasLink) {
			error(personal.unsure ? 503 : 404, personal.unsure ? GROUP_UNCHECKED : GROUP_NOT_FOUND);
		}
		// A failed personal check (including PDS concealment) is not an
		// invitation to fetch anonymously or substitute an old public profile.
		bare = !declared || personal.unsure;
	}

	const requested =
		personal.member === false && caller !== null && hostOrigin !== null
			? await requestWaiting(caller, { did: group.did, origin: hostOrigin })
			: false;
	const read = linked?.meta.profile ?? personal.meta?.profile;
	const stored = read || bare ? null : (await readCachedProfiles([group.did])).get(group.did);
	let cached: GroupProfile | null = stored ?? null;
	// A declared group not read for the caller any other way is read as anyone, unless its copy is
	// current.
	if (!linked && !personal.meta && !bare && hostOrigin !== null && !isCurrent(stored)) {
		const found = await publicRead(group, hostOrigin);
		if (found === 'closed') cached = null;
		else if (found !== 'no-answer') cached = found.public ? found.profile : null;
	}
	const profile = read ?? cached ?? null;
	// Only a public group's picture is served, as the copy kept for it names it.
	const shownPublic = (linked?.meta ?? personal.meta)?.public ?? true;
	return {
		did: group.did,
		handle: group.handle,
		name: profile?.name ?? group.handle ?? group.did,
		description: profile?.description ?? null,
		website: profile?.website ?? null,
		avatar: profile?.avatar && shownPublic ? groupPicturePath(group.did, profile.avatar.cid) : null,
		home: groupHome(group.handle),
		hostSite: groupHostSite(hostOrigin),
		canAct: groupSignInAvailable() && hostCheck === 'host',
		linked,
		relink,
		cannotPost,
		hasLink,
		personal: personal.meta,
		unchecked: personal.unsure,
		member: personal.member,
		admin: personal.admin,
		confirmed: personal.confirmed,
		requested,
		askAccess:
			hostOrigin !== null &&
			caller !== null &&
			(!holdsParticipate(caller.scope) || personal.refused)
	};
}

/** The group's own address: its handle, which was checked both ways, as a web address. Whatever
 *  is served there is the group's to say: a group host may send a visitor at a group's address on
 *  to the group's page there (bluesky-social/group-host does), and a handle on a domain of the
 *  group's own may serve anything. So it is only ever shown as the group's own address, never as
 *  its group host. Null without a handle. */
export function groupHome(handle: string | null): string | null {
	if (!handle) return null;
	try {
		const url = new URL(`https://${handle}/`);
		return url.hostname === handle.toLowerCase() && url.pathname === '/' ? url.href : null;
	} catch {
		return null;
	}
}

export interface GroupHostSite {
	/** The origin, as a link. */
	url: string;
	/** Its host name, as the link is labelled. */
	name: string;
}

/** The group host's own site, where its groups' members, requests to join and roles are managed:
 *  the origin of the PDS the group's DID document names, which for a group at this site's group
 *  host is the host this site was set up with. Only its origin, since no path is the same at every
 *  group host. Null for one that is not an https (or, for a local host, http) address. */
export function groupHostSite(pds: string | null | undefined): GroupHostSite | null {
	if (!pds) return null;
	try {
		const url = new URL(pds);
		if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
		return { url: `${url.origin}/`, name: url.host };
	} catch {
		return null;
	}
}

/** For a write as the group: the caller's own linked session, or the same 404. Only while the host
 *  the link was approved at is still the group's host; the writes go to that host. */
export async function requireGroupWriter(
	groupDid: string,
	callerDid: string | null
): Promise<GroupWriter> {
	return (await linkedWriter(groupDid, callerDid)).writer;
}

async function linkedWriter(
	groupDid: string,
	callerDid: string | null
): Promise<{ writer: GroupWriter; session: OAuthSession }> {
	requireGroupsEnabled();
	if (!callerDid) error(404, GROUP_NOT_FOUND);
	// The library answers null for a link that can't be used, and throws only when it couldn't tell
	// (storage, network, a busy lock): that is "try again", not "no such group".
	let session: OAuthSession | null;
	try {
		session = await groupSession(groupDid, callerDid);
	} catch (e) {
		console.error(`[groups] a link could not be read: ${errorKind(e)}`);
		error(503, GROUP_UNCHECKED);
	}
	if (!session) error(404, GROUP_NOT_FOUND);
	const group = await resolveGroup(groupDid);
	const origin = group ? groups().allowedOrigin(group.pds) : null;
	if (!group || !origin) error(404, GROUP_NOT_FOUND);
	const stillAtHost = await linkStillAtHost(session, group);
	if (stillAtHost === false) error(404, GROUP_NOT_FOUND);
	// A write goes out only once the host is known to be the one the link was approved at.
	if (stillAtHost === null) error(503, GROUP_UNCHECKED);
	// Even at the same origin a server may have stopped hosting groups since approval.
	const check = await groupHostCheck(origin);
	if (check === 'not-a-host') error(404, GROUP_NOT_FOUND);
	if (check !== 'host') error(503, GROUP_UNCHECKED);
	const writer = { did: groupDid, handle: groupHandle(session), origin };
	return { writer, session };
}

/** As `requireGroupWriter`, with what the scope the host granted the link lets it do, as the page
 *  reads it to offer its controls: for a command that only some links may run, which the host
 *  alone would not refuse. A scope that cannot be read holds nothing. */
export async function requireLinkedAbilities(
	groupDid: string,
	callerDid: string | null
): Promise<{ writer: GroupWriter; can: GroupAbilities }> {
	const { writer, session } = await linkedWriter(groupDid, callerDid);
	const scope = await session.getTokenInfo(false).then(
		(token) => token.scope,
		() => ''
	);
	return { writer, can: groupAbilities(scope, groupDid) };
}

/** For unlinking: the caller's stored link, working or not, or the same 404. It is not
 *  restored, so a link the host refuses, or one that no longer restores, still comes off. */
export async function requireStoredLink(
	groupDid: string,
	callerDid: string | null
): Promise<string> {
	requireGroupsEnabled();
	if (!callerDid) error(404, GROUP_NOT_FOUND);
	if (!(await hasGroupSession(groupDid, callerDid))) error(404, GROUP_NOT_FOUND);
	return callerDid;
}

/** Always the DID, never a handle, which a group can change. */
export function groupPath(groupDid: string, sub?: string): string {
	return sub ? `/groups/${groupDid}/${sub}` : `/groups/${groupDid}`;
}
