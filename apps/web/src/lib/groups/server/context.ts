// The one way into a group page, so no route makes a lookup of its own that could reveal
// a group. A visitor sees a group only through its declaration; a person the group host lets
// read its meta space sees it with their own access; someone who linked it sees it as the
// group does. Every refusal is the same 404.
import { waitUntil } from 'cloudflare:workers';
import { error, redirect } from '@sveltejs/kit';
import type { OAuthSession } from '@atcute/oauth-node-client';
import { isRefusal, type GroupAt } from '@atmo-dev/groups';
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
import { groupPicturePath } from '../ids';
import { requireGroupsEnabled } from './enabled';
import { ACTOR_GROUPS_MAX, groups } from './groups';
import { groupHostCheck } from './host-api';
import { within } from './limits';
import { confirmAdmitted, forgetJoinRequest, joinRequested } from './confirmation';
import {
	isAmbiguousDenial,
	isPermissionRefusal,
	readMetaAsPerson,
	type PersonalMeta
} from './person';
import {
	groupHandle,
	groupSession,
	groupSignInAvailable,
	hasGroupSession,
	postRefused,
	unlinkGroup
} from './sign-in';
import { hasRoleDropNote, noteRoleDrop } from './role-note';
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
	/** Present when the caller linked the group and the session still works. */
	linked: LinkedGroup | null;
	/** The caller linked it, but the group's PDS no longer takes the session. */
	relink: boolean;
	/** The caller has a link stored here, working or not, so they can unlink it. */
	hasLink: boolean;
	/** The caller's link couldn't post for their role, lowered or taken away since they approved
	 *  it, so it was dropped, as Unlink does: just now, or earlier without the page that says so
	 *  having been shown since (see `role-note`). */
	roleRefused: boolean;
	/** The caller's link was approved at a host that is no longer the group's: the group moved. The
	 *  link is never used; approving again at the group's host now replaces it. */
	moved: boolean;
	/** The caller's link could not reach the group's host just now, so the page shows what a
	 *  visitor sees. */
	unreachable: boolean;
	/** The group's host answered the caller's link with a refusal that is not about their role, such
	 *  as a group it no longer shows this site, so the page shows what a visitor sees. The link is
	 *  kept, since the host may read it again, but approving again would not change the answer. */
	hidden: boolean;
	/** Present when the group host let the caller read the group with their own access. */
	personal: PersonalMeta | null;
	/** The caller's own read of the group could not be made just now: its host down, slow or
	 *  answering an error, or unclear about a group they are in. Never for a refusal, nor for anyone
	 *  it was not tried for. The page says so, and offers nothing. */
	unchecked: boolean;
	/** Whether the host's records count the caller a member; null when they could not be read. */
	member: boolean | null;
	/** For a member whose sign-in may write it: whether their own confirmation is there. Null for
	 *  anyone else, and when it could not be read. */
	confirmed: boolean | null;
	/** A member let in on a request they made here, on the load that writes their confirmation for
	 *  it: the page says they are a member now. */
	admitted: boolean;
	/** Not a member, with a request to join made here noted as not yet admitted: shown as waiting.
	 *  The host is asked whether it still waits when their sign-in may ask it; otherwise the note,
	 *  this site's own, says so alone. */
	requested: boolean;
	/** A request made here that the host no longer has waiting, its note forgotten on this view:
	 *  turned down, or withdrawn elsewhere, which the host does not tell apart. */
	requestGone: boolean;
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

/** `no-role`: the link can't post, public or members-only events, nor turn members-only events
 *  on, as approved or for the person's role now. `hidden`: the group's host refused the read for a
 *  reason that is not the person's role, so the link is kept. */
type LinkedRead = LinkedGroup | 'refused' | 'no-role' | 'hidden' | 'unreachable';

/** `unreachable` when the group's host did not answer in time, or failed: the page then shows
 *  what a visitor sees, never an error, so the person can still see its events and unlink it. */
async function linkedRead(
	session: OAuthSession,
	groupDid: string,
	personDid: string
): Promise<LinkedRead> {
	return within(readLinked(session, groupDid, personDid), LINKED_READ_LIMIT_MS, () => {
		console.warn(`[groups] ${groupDid}: ${personDid}'s link had no answer in time`);
		return 'unreachable' as const;
	});
}

async function readLinked(
	session: OAuthSession,
	groupDid: string,
	personDid: string
): Promise<LinkedRead> {
	const handle = groupHandle(session, personDid);
	try {
		// Read at the host the link was approved at, whatever the group's DID document says now, so
		// a document changed since the link cannot send the link's reads elsewhere.
		const origin = await linkHost(session);
		if (!origin) throw new Error('the link was approved at a host this site does not ask');
		const [meta, listed, token, refused] = await Promise.all([
			readLinkedMeta(handle, groupDid, origin),
			repoHasDeclaration(handle, groupDid),
			// As granted at the approval; a refresh would not change it.
			session.getTokenInfo(false),
			postRefused(groupDid, personDid)
		]);
		const granted = groupAbilities(token.scope, groupDid);
		// The host refused a public post for their role since: approving again would not bring it
		// back, until an admin changes the role.
		const can = refused ? { ...granted, post: false } : granted;
		// Members-only events count: posting them, or turning them on, which a link may do first.
		if (!can.post && !can.membersOnly && !can.turnOnMembersOnly) {
			console.info(`[groups] ${groupDid}: ${personDid}'s link was approved without posting`);
			return 'no-role';
		}
		return { meta, listed, can };
	} catch (e) {
		if (isLinkBroken(e)) return 'refused';
		// Their role was lowered or taken away, so the session's scope or its credential for the
		// meta space was refused.
		if (isRoleRefused(e)) {
			console.info(`[groups] ${groupDid} refused ${personDid}'s link: ${errorKind(e)}`);
			return 'no-role';
		}
		// The space is gone, or not shown to this site: the page shows what a visitor sees, and the
		// link stays, since it may read again once the host does.
		if (isSpaceRefused(e)) {
			console.info(`[groups] ${groupDid} did not let ${personDid}'s link read it: ${errorKind(e)}`);
			return 'hidden';
		}
		console.error(`[groups] ${groupDid}: ${personDid}'s link could not read it: ${errorKind(e)}`);
		return 'unreachable';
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
		console.warn(`[groups] ${caller.did}'s groups could not be listed: ${errorKind(e)}`);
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

/** Whether the person is a member. An ambiguous refusal of the members space is settled by the
 *  host's own list of their groups, so a brief failure never shows a member a Join button: null,
 *  could not tell, unless the list says they are not in it. */
async function membershipOf(
	caller: CallerSession,
	group: GroupAt
): Promise<boolean | null | 'no-permission'> {
	try {
		return await groups().person(caller).isMember(group);
	} catch (e) {
		if (isPermissionRefusal(e)) return 'no-permission';
		if (isAmbiguousDenial(e)) {
			return (await hostListsGroup(caller, group.did, group.origin)) === false ? false : null;
		}
		console.warn(
			`[groups] ${group.did}: ${caller.did}'s membership could not be read: ${errorKind(e)}`
		);
		return null;
	}
}

interface PersonalRead {
	meta: PersonalMeta | null;
	member: boolean | null;
	confirmed: boolean | null;
	/** Let in on a request made here, its confirmation written on this load. */
	admitted: boolean;
	/** Their PDS or the host refused the permission or the app, not the person: they are asked to
	 *  allow atmo again. */
	refused: boolean;
	/** The host could not be asked about a group the person is in: never a reason to act, only to
	 *  say "try again". */
	unsure: boolean;
}

/** A member's own confirmation. Written for a request they made here, by its note, on the first
 *  load of the page that finds them a member: perhaps the site loading the page ahead when they
 *  point at a link to it, and perhaps after that request was turned down, when they became a member
 *  another way while the note was kept (./confirmation.ts). That load waits for the write, and
 *  shows them as not yet confirmed when it failed; the note is kept, and the next load tries again.
 *  Otherwise only read, so the page can offer to confirm. */
async function ownConfirmation(
	caller: CallerSession,
	group: GroupAt
): Promise<boolean | null | 'admitted'> {
	if (await joinRequested(caller.did, group.did)) {
		return (await confirmAdmitted(caller, group)) ? 'admitted' : false;
	}
	return groups()
		.person(caller)
		.hasConfirmation(group)
		.catch((e) => {
			console.warn(
				`[groups] ${group.did}: ${caller.did}'s confirmation could not be read: ${errorKind(e)}`
			);
			return null;
		});
}

/** A request to join made here, for someone who is not a member: `waiting` by the note, unless the
 *  host, asked when their sign-in may ask it, says it no longer has it, which makes it `gone` and
 *  the note forgotten. A host that does not answer leaves the note to say. The note's own expiry
 *  stays, for the sign-ins that may not ask. */
async function requestState(
	caller: CallerSession,
	group: GroupAt
): Promise<'none' | 'waiting' | 'gone'> {
	if (!(await joinRequested(caller.did, group.did))) return 'none';
	if (!holdsRpc(caller.scope, JOIN_REQUEST_NSID)) return 'waiting';
	// The host's own `org.atgrp.internal.getJoinRequest`, which answers with none once its admins
	// decided the request, either way, or it was withdrawn, and never says which.
	const waiting = await groups()
		.person(caller)
		.getJoinRequest(group)
		.then((request) => request !== null)
		.catch((e) => {
			// The host cannot say, which is no failure: the note says alone, as for an older sign-in.
			if (hostLacksMethod(e)) return null;
			console.warn(
				`[groups] ${caller.did}'s request to ${group.did} was not read back: ${errorKind(e)}`
			);
			return null;
		});
	if (waiting !== false) return 'waiting';
	await forgetJoinRequest(caller.did, group.did);
	return 'gone';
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
				confirmed: null,
				admitted: false,
				refused: isPermissionRefusal(e),
				unsure
			};
		}
		console.error(
			`[groups] ${groupDid}: the meta space could not be read for ${caller.did}: ${errorKind(e)}`
		);
		return {
			meta: null,
			member: null,
			confirmed: null,
			admitted: false,
			refused: false,
			unsure: true
		};
	}
	const membership = await membershipOf(caller, group);
	const member = membership === 'no-permission' ? null : membership;
	const own =
		member && holdsConfirmationGrant(caller.scope, 'create', groupDid)
			? await ownConfirmation(caller, group)
			: null;
	return {
		meta,
		member,
		confirmed: own === 'admitted' ? true : own,
		admitted: own === 'admitted',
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
			console.warn(`[groups] ${group.did}: the cached profile could not be stored:`, e);
		});
	const reading = readPublicMeta(group.did, origin).then(
		async (meta): Promise<PublicRead> => {
			await store(meta === 'closed' ? { profile: null, public: false } : meta);
			return meta;
		},
		(e): PublicRead => {
			console.warn(`[groups] ${group.did}: no answer to a read as anyone: ${errorKind(e)}`);
			return 'no-answer';
		}
	);
	waitUntil(reading);
	return within(reading, PUBLIC_READ_LIMIT_MS, () => 'no-answer' as const);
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
	let hasLink = false;
	let roleRefused = false;
	let unreachable = false;
	let hidden = false;
	let session: OAuthSession | null = null;
	if (callerDid) {
		try {
			session = await groupSession(group.did, callerDid);
		} catch (e) {
			// A stored session that no longer restores: linking again replaces it.
			console.warn(`[groups] ${callerDid}'s session for ${group.did} did not restore:`, e);
			relink = true;
		}
		hasLink = relink || session !== null;
		// Dropped for their role by an earlier load whose page was never shown, as one loaded on
		// hovering a link to it.
		// A note that can't be read counts as none: it only ever adds a notice.
		if (!hasLink) {
			roleRefused = await hasRoleDropNote(group.did, callerDid).catch((e) => {
				console.warn(`[groups] ${group.did}: the note of a dropped link could not be read:`, e);
				return false;
			});
		}
	}
	const hostCheck = (await checking) ?? 'not-a-host';
	const hostOrigin = hostCheck === 'not-a-host' ? null : allowed;
	// A link is read only while the host it was approved at is still the group's host, and through
	// that host. One to a group that moved is shown as moved, to approve again at its new host; one
	// at a host this site no longer asks can only come off.
	const stillAtHost =
		session && hostOrigin !== null ? await linkStillAtHost(session, group) : false;
	const moved = stillAtHost === false && session !== null && hostOrigin !== null;
	if (session && callerDid && stillAtHost !== false) {
		const read = await linkedRead(session, group.did, callerDid);
		if (read === 'refused') relink = true;
		else if (read === 'unreachable') unreachable = true;
		else if (read === 'hidden') hidden = true;
		else if (read === 'no-role') {
			// A link exists only while it can post: once an admin lets their role post, they approve
			// afresh from the page's foot.
			// A link that could not be removed now is dropped by the next load: this page says why
			// either way.
			try {
				await unlinkGroup(group.did, callerDid);
			} catch (e) {
				console.warn(`[groups] ${group.did}: a link refused for its role was not removed:`, e);
			}
			// Without the note, only a later load goes unexplained: this one still says why.
			await noteRoleDrop(group.did, callerDid).catch((e) => {
				console.warn(`[groups] ${group.did}: the note of a dropped link could not be stored:`, e);
			});
			hasLink = false;
			roleRefused = true;
		} else {
			linked = read;
			await storeCachedProfile(group, read.meta).catch((e) => {
				console.warn(`[groups] ${group.did}: the cached profile could not be stored:`, e);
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
		confirmed: null,
		admitted: false,
		refused: false,
		unsure: false
	};
	if (hostOrigin !== null && caller && holdsMetaRead(caller.scope)) {
		personal = await personalRead(caller, group.did, hostOrigin);
		if (personal.meta && !linked) {
			await storeCachedProfile(group, personal.meta).catch((e) => {
				console.warn(`[groups] ${group.did}: the cached profile could not be stored:`, e);
			});
		}
	}

	// Without a working link or their own access the caller sees what any visitor does, so the
	// declaration decides, even for someone whose link broke. Except that someone with a link
	// stored here still gets the page, to unlink it: bare, with only what anyone could learn, its
	// handle and public events, never a cached name. Someone whose link was just dropped goes to
	// the list, which says why, when the page would be a 404 to them.
	let bare = false;
	if (!linked && !personal.meta) {
		let declared: boolean;
		try {
			declared = await isDeclared(group.did);
		} catch (e) {
			console.error(`[groups] ${group.did}: the declaration could not be read:`, e);
			if (roleRefused) redirect(303, droppedToList(group.did));
			error(503, 'Groups are unavailable right now');
		}
		if (!declared && roleRefused) redirect(303, droppedToList(group.did));
		if (!declared && !hasLink) {
			error(personal.unsure ? 503 : 404, personal.unsure ? GROUP_UNCHECKED : GROUP_NOT_FOUND);
		}
		bare = !declared;
	}

	const request =
		personal.member === false && caller !== null && hostOrigin !== null
			? await requestState(caller, { did: group.did, origin: hostOrigin })
			: ('none' as const);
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
		hostSite: groupHostSite(group.pds),
		canAct: groupSignInAvailable() && hostCheck === 'host',
		linked,
		relink,
		hasLink,
		roleRefused,
		moved,
		unreachable,
		hidden,
		personal: personal.meta,
		unchecked: personal.unsure,
		member: personal.member,
		confirmed: personal.confirmed,
		admitted: personal.admitted,
		requested: request === 'waiting',
		requestGone: request === 'gone',
		askAccess:
			hostOrigin !== null &&
			caller !== null &&
			(!holdsParticipate(caller.scope) || personal.refused)
	};
}

/** The groups list, saying why the link to the group was dropped, and naming the group so the list
 *  can clear the note of it once shown. */
function droppedToList(groupDid: string): string {
	return `/groups?${new URLSearchParams({ link: 'no-posting', group: groupDid })}`;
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
		console.error(`[groups] ${callerDid}'s link to ${groupDid} could not be read:`, e);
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
	const writer = { did: groupDid, handle: groupHandle(session, callerDid), origin };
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
