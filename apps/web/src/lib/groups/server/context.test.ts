import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env, waitUntil } from 'cloudflare:workers';
import { TokenRefreshError } from '@atcute/oauth-node-client';
import { GroupsError } from '@atmo-dev/groups';
import { MEMBERS_ONLY_SCOPES } from '../scopes';
import { memoryKV, type MemoryKV } from './__fixtures__/kv';
import { clearRoleDropNote } from './role-note';

const mocks = vi.hoisted(() => ({
	resolveGroup: vi.fn(),
	isDeclared: vi.fn(),
	readGroupMeta: vi.fn(),
	repoHasDeclaration: vi.fn(),
	syncDeclarationIndex: vi.fn(),
	readCachedProfiles: vi.fn(),
	storeCachedProfile: vi.fn(),
	readPublicMeta: vi.fn(),
	groupSession: vi.fn(),
	groupSignInAvailable: vi.fn(),
	hasGroupSession: vi.fn(),
	unlinkGroup: vi.fn(),
	postRefused: vi.fn(),
	readMetaAsPerson: vi.fn(),
	isMemberAsPerson: vi.fn(),
	actorGroups: vi.fn(),
	confirmAdmitted: vi.fn(),
	hasConfirmation: vi.fn(),
	joinRequested: vi.fn(),
	forgetJoinRequest: vi.fn(),
	ownJoinRequest: vi.fn(),
	groupHostCheck: vi.fn()
}));
vi.mock('./host-api', async (actual) => ({
	...(await actual<typeof import('./host-api')>()),
	groupHostCheck: mocks.groupHostCheck
}));
vi.mock('./group', async (actual) => ({
	linkHost: (await actual<typeof import('./group')>()).linkHost,
	linkStillAtHost: (await actual<typeof import('./group')>()).linkStillAtHost,
	resolveGroup: mocks.resolveGroup,
	isDeclared: mocks.isDeclared,
	readLinkedMeta: mocks.readGroupMeta,
	repoHasDeclaration: mocks.repoHasDeclaration,
	syncDeclarationIndex: mocks.syncDeclarationIndex,
	readCachedProfiles: mocks.readCachedProfiles,
	storeCachedProfile: mocks.storeCachedProfile,
	readPublicMeta: mocks.readPublicMeta
}));
vi.mock('./sign-in', () => ({
	groupSession: mocks.groupSession,
	groupHandle: () => vi.fn(),
	groupSignInAvailable: mocks.groupSignInAvailable,
	hasGroupSession: mocks.hasGroupSession,
	postRefused: mocks.postRefused,
	unlinkGroup: mocks.unlinkGroup
}));
vi.mock('./person', async (actual) => ({
	isPermissionRefusal: (await actual<typeof import('./person')>()).isPermissionRefusal,
	isAmbiguousDenial: (await actual<typeof import('./person')>()).isAmbiguousDenial,
	readMetaAsPerson: mocks.readMetaAsPerson,
	isMemberAsPerson: mocks.isMemberAsPerson
}));
vi.mock('./host', async (actual) => ({
	hostLacksMethod: (await actual<typeof import('./host')>()).hostLacksMethod,
	actorGroups: mocks.actorGroups,
	ownJoinRequest: mocks.ownJoinRequest
}));
vi.mock('./confirmation', () => ({
	confirmAdmitted: mocks.confirmAdmitted,
	hasConfirmation: mocks.hasConfirmation,
	joinRequested: mocks.joinRequested,
	forgetJoinRequest: mocks.forgetJoinRequest
}));

import {
	GROUP_NOT_FOUND,
	GROUP_UNCHECKED,
	groupHome,
	groupHostSite,
	groupView,
	LINKED_READ_LIMIT_MS,
	PUBLIC_READ_LIMIT_MS,
	requireGroupWriter,
	requireLinkedAbilities,
	requireStoredLink
} from './context';
import { PROFILE_FRESH_MS } from './declared';

const GROUP = 'did:plc:group';
const ALICE = 'did:plc:alice';

/** What @atmo-dev/groups throws when a server refuses a read of a space, by the name the server
 *  answered with: a missing permission is one to ask again for; an app the space does not take,
 *  and any other name, is a refusal for its reason. */
function denied(reason: string): GroupsError {
	const [status, name] = reason.split(' ');
	const init = { status: Number(status), error: name };
	if (['ScopeMissing', 'ScopeMissingError'].includes(name)) {
		return new GroupsError('reauthorize', reason, { ...init, reason: 'no-permission' });
	}
	if (name === 'AppNotAuthorized') {
		return new GroupsError('refused', reason, { ...init, reason: 'app-not-authorized' });
	}
	// No answer worth the name: an outage.
	if (init.status >= 500) return new GroupsError('unavailable', reason, init);
	// A session the server no longer takes.
	if (init.status === 401) return new GroupsError('reauthorize', reason, init);
	const reasons = {
		NotAuthorized: 'no-permission',
		AccountNotAuthorized: 'no-permission',
		Forbidden: 'no-permission',
		SpaceNotFound: 'space-not-found',
		SpaceDeleted: 'space-deleted',
		RepoDeactivated: 'deactivated'
	} as const;
	return new GroupsError('refused', reason, {
		...init,
		reason: reasons[name as keyof typeof reasons] ?? 'other'
	});
}

/** What it throws for a host that has no such method. */
const lacksMethod = () =>
	new GroupsError('unavailable', 'no such method', { status: 501, error: 'MethodNotImplemented' });
/** The scope the host grants an admin's session, and a member's. */
const ADMIN_SCOPE = [
	'atproto',
	`space:org.atgrp.meta?authority=${GROUP}&skey=self&action=read`,
	'repo?collection=community.lexicon.calendar.event',
	'blob?accept=image/*',
	...MEMBERS_ONLY_SCOPES.map((scope) => scope.replace('authority=self', `authority=${GROUP}`))
].join(' ');
const MEMBER_SCOPE = `atproto space:org.atgrp.meta?authority=${GROUP}&skey=self&action=read`;
const linkedSession = (scope = ADMIN_SCOPE, aud = 'https://host.example') => ({
	did: GROUP,
	getTokenInfo: vi.fn(async () => ({ scope, aud }))
});
const resolved = { did: GROUP, handle: 'knit.example', pds: 'https://host.example' };
const meta = { profile: { name: 'Knitters', description: 'Yarn' }, public: true };
const BOB = 'did:plc:bob';
/** The group's page, or the groups list, says why; the note is what makes it say so again. */
const NOTE = `group:role-dropped:${ALICE}/${GROUP}`;
const TO_LIST = `/groups?link=no-posting&group=${encodeURIComponent(GROUP)}`;

let sessions: MemoryKV;

beforeEach(() => {
	vi.resetAllMocks();
	sessions = memoryKV();
	Object.assign(env, { GROUP_HOST_URL: 'https://host.example', OAUTH_STATES: sessions });
	Reflect.deleteProperty(env, 'GROUP_HOSTS_BLOCKED');
	mocks.resolveGroup.mockResolvedValue(resolved);
	mocks.readCachedProfiles.mockResolvedValue(new Map());
	mocks.storeCachedProfile.mockResolvedValue(undefined);
	mocks.groupSession.mockResolvedValue(null);
	mocks.groupSignInAvailable.mockReturnValue(true);
	mocks.groupHostCheck.mockResolvedValue('host');
	mocks.readPublicMeta.mockRejectedValue(new Error('no answer'));
});

describe('groupView for a visitor', () => {
	it('is the same 404 for an unknown actor and for an undeclared group', async () => {
		mocks.isDeclared.mockResolvedValue(false);
		await expect(groupView(GROUP, null)).rejects.toMatchObject({
			status: 404,
			body: { message: GROUP_NOT_FOUND }
		});

		mocks.resolveGroup.mockResolvedValueOnce(null);
		await expect(groupView('nobody.example', null)).rejects.toMatchObject({
			status: 404,
			body: { message: GROUP_NOT_FOUND }
		});
	});

	it('is a 503 when the index cannot say, never a 404', async () => {
		mocks.isDeclared.mockRejectedValue(new Error('index down'));
		await expect(groupView(GROUP, null)).rejects.toMatchObject({ status: 503 });
	});

	it("shows a declared group by its cached profile's name", async () => {
		mocks.isDeclared.mockResolvedValue(true);
		mocks.readCachedProfiles.mockResolvedValue(
			new Map([[GROUP, { name: 'Knitters', description: 'Yarn', handle: 'knit.example' }]])
		);
		expect(await groupView(GROUP, ALICE)).toMatchObject({
			did: GROUP,
			name: 'Knitters',
			description: 'Yarn',
			linked: null,
			relink: false,
			hasLink: false,
			moved: false,
			canAct: true
		});
	});

	it("gives a declared group's website, as cached, and its home at its handle's address", async () => {
		mocks.isDeclared.mockResolvedValue(true);
		mocks.readCachedProfiles.mockResolvedValue(
			new Map([
				[
					GROUP,
					{
						name: 'Knitters',
						description: null,
						handle: 'knit.example',
						website: 'https://yarn.example/'
					}
				]
			])
		);
		expect(await groupView(GROUP, null)).toMatchObject({
			website: 'https://yarn.example/',
			home: 'https://knit.example/',
			// Its group host's own site, from the PDS its DID document names, not its address.
			hostSite: { url: 'https://host.example/', name: 'host.example' }
		});
		mocks.readCachedProfiles.mockResolvedValue(new Map());
		expect(await groupView(GROUP, null)).toMatchObject({ website: null });
	});

	it('gives no home to a group whose handle did not check out', async () => {
		mocks.isDeclared.mockResolvedValue(true);
		mocks.resolveGroup.mockResolvedValue({ ...resolved, handle: null });
		expect((await groupView(GROUP, null)).home).toBeNull();
	});
});

describe('groupView for a visitor, reading a declared group as anyone', () => {
	const kept = (checkedAt?: number) =>
		new Map([[GROUP, { name: 'Old', description: 'Was', handle: 'knit.example', checkedAt }]]);

	beforeEach(() => {
		mocks.isDeclared.mockResolvedValue(true);
		vi.spyOn(console, 'warn').mockImplementation(() => {});
	});

	it('shows a public group as its host has it from the first view, and keeps that for the lists', async () => {
		mocks.readPublicMeta.mockResolvedValue(meta);
		expect(await groupView(GROUP, null)).toMatchObject({ name: 'Knitters', description: 'Yarn' });
		expect(mocks.readPublicMeta).toHaveBeenCalledWith(GROUP, 'https://host.example');
		expect(mocks.storeCachedProfile).toHaveBeenCalledWith(resolved, meta);
	});

	it('reads again only once its copy is older than PROFILE_FRESH_MS, or has no time', async () => {
		mocks.readPublicMeta.mockResolvedValue(meta);
		mocks.readCachedProfiles.mockResolvedValue(kept(Date.now() - PROFILE_FRESH_MS + 60_000));
		expect(await groupView(GROUP, null)).toMatchObject({ name: 'Old' });
		expect(mocks.readPublicMeta).not.toHaveBeenCalled();

		for (const checkedAt of [Date.now() - PROFILE_FRESH_MS - 1, undefined]) {
			mocks.readPublicMeta.mockClear();
			mocks.readCachedProfiles.mockResolvedValue(kept(checkedAt));
			expect(await groupView(GROUP, null)).toMatchObject({ name: 'Knitters' });
			expect(mocks.readPublicMeta).toHaveBeenCalledTimes(1);
		}
	});

	it('removes the copy of a group its host says is private or gone, and of one its policy says is private', async () => {
		for (const answer of ['closed', { ...meta, public: false }]) {
			mocks.storeCachedProfile.mockClear();
			mocks.readCachedProfiles.mockResolvedValue(kept());
			mocks.readPublicMeta.mockResolvedValue(answer);
			expect(await groupView(GROUP, null)).toMatchObject({
				name: 'knit.example',
				description: null
			});
			expect(mocks.storeCachedProfile).toHaveBeenCalledWith(
				resolved,
				expect.objectContaining({ public: false })
			);
		}
	});

	it('keeps the copy, and shows it, when the host gives no answer', async () => {
		mocks.readCachedProfiles.mockResolvedValue(kept());
		mocks.readPublicMeta.mockRejectedValue(denied('400 RepoDeactivated'));
		expect(await groupView(GROUP, null)).toMatchObject({ name: 'Old', description: 'Was' });
		expect(mocks.storeCachedProfile).not.toHaveBeenCalled();
	});

	it('waits on the host no longer than PUBLIC_READ_LIMIT_MS, and keeps what it finds after', async () => {
		vi.useFakeTimers();
		try {
			let answer: (value: unknown) => void = () => {};
			mocks.readPublicMeta.mockReturnValue(new Promise((resolve) => (answer = resolve)));
			mocks.readCachedProfiles.mockResolvedValue(kept());
			const view = groupView(GROUP, null);
			await vi.advanceTimersByTimeAsync(PUBLIC_READ_LIMIT_MS);
			expect(await view).toMatchObject({ name: 'Old' });

			answer(meta);
			await vi.mocked(waitUntil).mock.calls.at(-1)![0];
			expect(mocks.storeCachedProfile).toHaveBeenCalledWith(resolved, meta);
		} finally {
			vi.useRealTimers();
		}
	});

	it("gives a public group's picture its address here, and a private one's none", async () => {
		const avatar = {
			cid: 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku',
			type: 'image/png'
		};
		const pictured = { ...meta, profile: { ...meta.profile, avatar } };
		mocks.readPublicMeta.mockResolvedValue(pictured);
		expect((await groupView(GROUP, null)).avatar).toBe(`/groups/${GROUP}/picture/${avatar.cid}`);

		// Read through a link: a private group's picture is not served here.
		mocks.groupSession.mockResolvedValue(linkedSession());
		mocks.repoHasDeclaration.mockResolvedValue(false);
		mocks.readGroupMeta.mockResolvedValue({ ...pictured, joinPolicy: 'approval' });
		expect((await groupView(GROUP, ALICE)).avatar).toBe(`/groups/${GROUP}/picture/${avatar.cid}`);
		mocks.readGroupMeta.mockResolvedValue({ ...pictured, public: false, joinPolicy: 'approval' });
		expect(await groupView(GROUP, ALICE)).toMatchObject({ name: 'Knitters', avatar: null });
	});

	it('reads only at a host this site asks, and only a group the index declares', async () => {
		mocks.readPublicMeta.mockResolvedValue(meta);
		Object.assign(env, { GROUP_HOSTS_BLOCKED: 'https://host.example' });
		expect(await groupView(GROUP, null)).toMatchObject({ name: 'knit.example' });
		Reflect.deleteProperty(env, 'GROUP_HOSTS_BLOCKED');
		mocks.isDeclared.mockResolvedValue(false);
		await expect(groupView(GROUP, null)).rejects.toMatchObject({ status: 404 });
		expect(mocks.readPublicMeta).not.toHaveBeenCalled();

		mocks.isDeclared.mockResolvedValue(true);
		expect(await groupView(GROUP, null)).toMatchObject({ name: 'Knitters' });
	});
});

describe('groupHome', () => {
	it("is the address of the group's handle, and nothing for an address that is not one", () => {
		expect(groupHome('knit.example')).toBe('https://knit.example/');
		expect(groupHome('Knit.Example')).toBe('https://knit.example/');
		expect(groupHome(null)).toBeNull();
		for (const handle of [
			'knit.example/evil',
			'evil.example#knit.example',
			'a@evil.example',
			'knit example'
		]) {
			expect(groupHome(handle), handle).toBeNull();
		}
	});
});

describe('groupHostSite', () => {
	it("is the origin of the group's PDS, named by its host, whatever path the PDS has", () => {
		expect(groupHostSite('https://groups.example')).toEqual({
			url: 'https://groups.example/',
			name: 'groups.example'
		});
		expect(groupHostSite('https://groups.example:8443/pds/')).toEqual({
			url: 'https://groups.example:8443/',
			name: 'groups.example:8443'
		});
	});

	it('is none for a PDS address that is not a web address', () => {
		for (const pds of ['', null, 'javascript:alert(1)', 'ftp://groups.example', 'groups.example']) {
			expect(groupHostSite(pds), String(pds)).toBeNull();
		}
	});
});

describe('groupView for someone who linked the group', () => {
	beforeEach(() => {
		mocks.groupSession.mockResolvedValue(linkedSession());
	});

	it('reads as the group, caches its profile, and needs no declaration', async () => {
		mocks.readGroupMeta.mockResolvedValue({ ...meta, public: false });
		mocks.repoHasDeclaration.mockResolvedValue(false);
		const view = await groupView(GROUP, ALICE);
		expect(view).toMatchObject({
			name: 'Knitters',
			linked: {
				meta: { public: false },
				listed: false,
				can: { post: true }
			},
			relink: false,
			hasLink: true
		});
		expect(mocks.groupSession).toHaveBeenCalledWith(GROUP, ALICE);
		expect(mocks.storeCachedProfile).toHaveBeenCalledWith(resolved, { ...meta, public: false });
		expect(mocks.isDeclared).not.toHaveBeenCalled();
		expect(mocks.syncDeclarationIndex).toHaveBeenCalledWith(GROUP, false);
	});

	it("drops a link whose granted scope doesn't let it post, and shows the group without it", async () => {
		mocks.groupSession.mockResolvedValue(linkedSession(MEMBER_SCOPE));
		mocks.readGroupMeta.mockResolvedValue(meta);
		mocks.repoHasDeclaration.mockResolvedValue(true);
		mocks.isDeclared.mockResolvedValue(true);
		expect(await groupView(GROUP, ALICE)).toMatchObject({
			linked: null,
			relink: false,
			hasLink: false,
			roleRefused: true
		});
		expect(mocks.unlinkGroup).toHaveBeenCalledWith(GROUP, ALICE);
		expect(mocks.storeCachedProfile).not.toHaveBeenCalled();
	});

	it.each([
		['posts members-only events only', 1],
		['may only turn members-only events on', 0]
	])('keeps a link that %s, which posts no public events', async (_, scope) => {
		const granted = MEMBERS_ONLY_SCOPES[scope].replace('authority=self', `authority=${GROUP}`);
		mocks.groupSession.mockResolvedValue(linkedSession(`${MEMBER_SCOPE} ${granted}`));
		mocks.readGroupMeta.mockResolvedValue(meta);
		mocks.repoHasDeclaration.mockResolvedValue(true);
		mocks.isDeclared.mockResolvedValue(true);
		const view = await groupView(GROUP, ALICE);
		expect(view).toMatchObject({ hasLink: true, linked: { can: { post: false } } });
		expect(view.roleRefused).toBeFalsy();
		expect(mocks.unlinkGroup).not.toHaveBeenCalled();
	});

	it('stops offering public posting once the host refused a post for the role, and keeps the rest', async () => {
		mocks.groupSession.mockResolvedValue(linkedSession(ADMIN_SCOPE));
		mocks.readGroupMeta.mockResolvedValue(meta);
		mocks.repoHasDeclaration.mockResolvedValue(true);
		mocks.postRefused.mockResolvedValue(true);
		const view = await groupView(GROUP, ALICE);
		expect(view).toMatchObject({
			hasLink: true,
			linked: { can: { post: false, membersOnly: true, turnOnMembersOnly: true } }
		});
		expect(view.roleRefused).toBeFalsy();
		expect(mocks.postRefused).toHaveBeenCalledWith(GROUP, ALICE);
		expect(mocks.unlinkGroup).not.toHaveBeenCalled();
	});

	it('drops a link whose public post was refused for the role when it may do nothing else', async () => {
		const publicOnly = ADMIN_SCOPE.split(' ')
			.filter((scope) => !scope.includes('calendar.collection') && !scope.includes('atgrp.members'))
			.join(' ');
		mocks.groupSession.mockResolvedValue(linkedSession(publicOnly));
		mocks.readGroupMeta.mockResolvedValue(meta);
		mocks.repoHasDeclaration.mockResolvedValue(true);
		mocks.isDeclared.mockResolvedValue(true);
		mocks.postRefused.mockResolvedValue(true);
		expect(await groupView(GROUP, ALICE)).toMatchObject({
			linked: null,
			hasLink: false,
			roleRefused: true
		});
		expect(mocks.unlinkGroup).toHaveBeenCalledWith(GROUP, ALICE);
	});

	it('asks to link again when the session cannot say what it was granted', async () => {
		const broken = linkedSession();
		broken.getTokenInfo.mockRejectedValue(new TokenRefreshError(GROUP, 'invalid_grant'));
		mocks.groupSession.mockResolvedValue(broken);
		mocks.readGroupMeta.mockResolvedValue(meta);
		mocks.repoHasDeclaration.mockResolvedValue(true);
		mocks.isDeclared.mockResolvedValue(true);
		expect(await groupView(GROUP, ALICE)).toMatchObject({ linked: null, relink: true });
	});

	it('shows a group the host listed itself as listed, and has the index follow its repo', async () => {
		mocks.readGroupMeta.mockResolvedValue(meta);
		mocks.repoHasDeclaration.mockResolvedValue(true);
		mocks.syncDeclarationIndex.mockResolvedValue(undefined);
		expect(await groupView(GROUP, ALICE)).toMatchObject({
			linked: { meta: { public: true }, listed: true },
			relink: false
		});
		expect(mocks.syncDeclarationIndex).toHaveBeenCalledWith(GROUP, true);
	});

	it("keeps a public group's name, for everyone, when a link loses its roles and is refused", async () => {
		const kept = new Map([
			[GROUP, { name: 'Knitters', description: 'Yarn', handle: 'knit.example' }]
		]);
		mocks.readCachedProfiles.mockImplementation(async () => new Map(kept));
		mocks.readGroupMeta.mockRejectedValue(denied('403 NotAuthorized'));
		mocks.repoHasDeclaration.mockResolvedValue(true);
		mocks.isDeclared.mockResolvedValue(true);
		// The refusal is of this link, not word that the group stopped being public.
		expect(await groupView(GROUP, ALICE)).toMatchObject({ name: 'Knitters', linked: null });
		mocks.groupSession.mockResolvedValue(null);
		expect(await groupView(GROUP, null)).toMatchObject({ name: 'Knitters', description: 'Yarn' });
	});

	it('leaves the index alone for a link that no longer reads the group', async () => {
		mocks.readGroupMeta.mockRejectedValue(denied('403 NotAuthorized'));
		mocks.repoHasDeclaration.mockResolvedValue(false);
		mocks.isDeclared.mockResolvedValue(true);
		await groupView(GROUP, ALICE);
		expect(mocks.syncDeclarationIndex).not.toHaveBeenCalled();
	});

	it('asks to link again when the PDS refuses the session', async () => {
		mocks.readGroupMeta.mockRejectedValue(denied('401 invalid_token'));
		mocks.repoHasDeclaration.mockResolvedValue(true);
		mocks.isDeclared.mockResolvedValue(true);
		expect(await groupView(GROUP, ALICE)).toMatchObject({
			linked: null,
			relink: true,
			hasLink: true
		});
		expect(mocks.storeCachedProfile).not.toHaveBeenCalled();
	});

	it('asks to link again when the stored session does not restore', async () => {
		mocks.groupSession.mockRejectedValue(new Error('corrupt session'));
		mocks.isDeclared.mockResolvedValue(true);
		expect(await groupView(GROUP, ALICE)).toMatchObject({
			linked: null,
			relink: true,
			hasLink: true
		});
	});

	// Only what a visitor could learn anyway, the handle, so they can unlink it: never a cached name.
	const bareView = {
		name: 'knit.example',
		description: null,
		linked: null,
		hasLink: true
	};

	it('shows a broken link to an undeclared group bare, so it can still be unlinked', async () => {
		mocks.readCachedProfiles.mockResolvedValue(
			new Map([[GROUP, { name: 'Old Name', description: 'Old', handle: 'knit.example' }]])
		);
		mocks.isDeclared.mockResolvedValue(false);
		mocks.groupSession.mockRejectedValue(new Error('corrupt session'));
		expect(await groupView(GROUP, ALICE)).toEqual(
			expect.objectContaining({ ...bareView, relink: true })
		);

		mocks.groupSession.mockResolvedValue(linkedSession());
		mocks.readGroupMeta.mockRejectedValue(denied('401 invalid_token'));
		mocks.repoHasDeclaration.mockResolvedValue(true);
		expect(await groupView(GROUP, ALICE)).toEqual(
			expect.objectContaining({ ...bareView, relink: true })
		);
		expect(mocks.readCachedProfiles).not.toHaveBeenCalled();
	});

	it('is the same 404 for an undeclared group to someone with no link stored', async () => {
		mocks.isDeclared.mockResolvedValue(false);
		mocks.groupSession.mockResolvedValue(null);
		await expect(groupView(GROUP, ALICE)).rejects.toMatchObject({
			status: 404,
			body: { message: GROUP_NOT_FOUND }
		});
	});

	it.each([
		['the PDS', denied('403 ScopeMissingError')],
		['the PDS', denied('403 ScopeMissing')],
		['the PDS', denied('403 NotAuthorized')],
		['the PDS', denied('403 Forbidden')],
		['the space', denied('403 ScopeMissing')],
		['the space', denied('403 ScopeMissingError')],
		['the space', denied('403 NotAuthorized')],
		['the space', denied('403 AccountNotAuthorized')]
	])(
		'drops the link and shows the group without it when its roles no longer allow reading it (%s: %s)',
		async (_from, refusal) => {
			mocks.readGroupMeta.mockRejectedValue(refusal);
			mocks.repoHasDeclaration.mockResolvedValue(true);
			mocks.isDeclared.mockResolvedValue(true);
			// Not an outage: the page says nothing of an unreachable host, and says why instead.
			expect(await groupView(GROUP, ALICE)).toMatchObject({
				linked: null,
				relink: false,
				hasLink: false,
				roleRefused: true,
				unreachable: false,
				hidden: false
			});
			expect(mocks.unlinkGroup).toHaveBeenCalledWith(GROUP, ALICE);
			expect(mocks.storeCachedProfile).not.toHaveBeenCalled();
		}
	);

	it.each([
		['the space', denied('404 SpaceNotFound')],
		['the space', denied('400 SpaceDeleted')],
		['the space', denied('403 AppNotAuthorized')]
	])(
		'keeps the link and shows what a visitor sees when the read is refused for another reason (%s: %s)',
		async (_from, refusal) => {
			vi.spyOn(console, 'error').mockImplementation(() => {});
			mocks.readGroupMeta.mockRejectedValue(refusal);
			mocks.repoHasDeclaration.mockResolvedValue(true);
			mocks.isDeclared.mockResolvedValue(true);
			expect(await groupView(GROUP, ALICE)).toMatchObject({
				linked: null,
				relink: false,
				hasLink: true,
				roleRefused: false,
				unreachable: false,
				hidden: true
			});
			expect(mocks.unlinkGroup).not.toHaveBeenCalled();
			expect(mocks.storeCachedProfile).not.toHaveBeenCalled();
		}
	);

	it('still shows the group, and says why, when the link refused for its role could not be removed', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		mocks.readGroupMeta.mockRejectedValue(denied('403 ScopeMissingError'));
		mocks.repoHasDeclaration.mockResolvedValue(true);
		mocks.isDeclared.mockResolvedValue(true);
		mocks.unlinkGroup.mockRejectedValue(new Error('the session store did not answer'));
		expect(await groupView(GROUP, ALICE)).toMatchObject({
			linked: null,
			hasLink: false,
			roleRefused: true
		});
	});

	it('sends to the groups list, which says why, a person whose link to an undeclared group was dropped', async () => {
		mocks.readGroupMeta.mockRejectedValue(denied('403 ScopeMissingError'));
		mocks.repoHasDeclaration.mockResolvedValue(false);
		mocks.isDeclared.mockResolvedValue(false);
		const toList = { status: 303, location: TO_LIST };
		await expect(groupView(GROUP, ALICE)).rejects.toMatchObject(toList);
		// Nor a 503 when the index can't say: without the link the page may be a 404 to them.
		mocks.isDeclared.mockRejectedValue(new Error('index down'));
		await expect(groupView(GROUP, ALICE)).rejects.toMatchObject(toList);
		expect(mocks.unlinkGroup).toHaveBeenCalledTimes(2);
	});

	it("shows what a visitor sees, and says so, when the group's PDS is down", async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.readGroupMeta.mockRejectedValue(denied('502'));
		mocks.repoHasDeclaration.mockResolvedValue(true);
		mocks.isDeclared.mockResolvedValue(true);
		mocks.readCachedProfiles.mockResolvedValue(
			new Map([[GROUP, { name: 'Knitters', description: 'Yarn', handle: 'knit.example' }]])
		);
		expect(await groupView(GROUP, ALICE)).toMatchObject({
			name: 'Knitters',
			linked: null,
			relink: false,
			hasLink: true,
			unreachable: true,
			hidden: false
		});
		expect(mocks.isDeclared).toHaveBeenCalledWith(GROUP);
		expect(mocks.storeCachedProfile).not.toHaveBeenCalled();
		expect(mocks.syncDeclarationIndex).not.toHaveBeenCalled();
	});

	it('waits on a link no longer than its limit, however slow the host', async () => {
		vi.useFakeTimers();
		try {
			vi.spyOn(console, 'warn').mockImplementation(() => {});
			mocks.readGroupMeta.mockReturnValue(new Promise(() => {}));
			mocks.repoHasDeclaration.mockResolvedValue(true);
			mocks.isDeclared.mockResolvedValue(true);
			const view = groupView(GROUP, ALICE);
			await vi.advanceTimersByTimeAsync(LINKED_READ_LIMIT_MS - 1);
			expect(mocks.isDeclared).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(await view).toMatchObject({ linked: null, hasLink: true, unreachable: true });
		} finally {
			vi.useRealTimers();
		}
	});
});

// A page's data is loaded when a link to it is hovered, and thrown away if it isn't clicked: the
// drop must still be explained on the next page the person does see.
describe('a link dropped for the role by a load nobody saw', () => {
	beforeEach(() => {
		mocks.groupSession.mockResolvedValue(linkedSession(MEMBER_SCOPE));
		mocks.readGroupMeta.mockResolvedValue(meta);
		mocks.repoHasDeclaration.mockResolvedValue(true);
		mocks.isDeclared.mockResolvedValue(true);
	});

	/** The drop, then the link is gone, as `unlinkGroup` leaves it. */
	async function dropOnHover() {
		await groupView(GROUP, ALICE);
		mocks.groupSession.mockResolvedValue(null);
	}

	it('notes the drop for that person and that group, for 30 days', async () => {
		await groupView(GROUP, ALICE);
		expect(sessions.keys()).toEqual([NOTE]);
		expect(sessions.ttlOf(NOTE)).toBe(30 * 86_400);
	});

	it('says why on the next load, and on every load until the page has shown it', async () => {
		await dropOnHover();
		for (let load = 0; load < 2; load++) {
			expect(await groupView(GROUP, ALICE)).toMatchObject({
				linked: null,
				hasLink: false,
				roleRefused: true
			});
		}
		expect(sessions.keys()).toEqual([NOTE]);
		// Dropped once, by the first load.
		expect(mocks.unlinkGroup).toHaveBeenCalledTimes(1);
		// Only to that person.
		expect(await groupView(GROUP, BOB)).toMatchObject({ roleRefused: false });
	});

	it('counts a note that cannot be read as none, so the page still loads', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		mocks.groupSession.mockResolvedValue(null);
		vi.spyOn(sessions, 'get').mockRejectedValue(new Error('storage down'));
		expect(await groupView(GROUP, ALICE)).toMatchObject({
			linked: null,
			hasLink: false,
			roleRefused: false
		});
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining('could not be read'),
			expect.any(Error)
		);
	});

	it('still says why on this load when the note cannot be stored', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.spyOn(sessions, 'put').mockRejectedValue(new Error('storage down'));
		expect(await groupView(GROUP, ALICE)).toMatchObject({
			linked: null,
			hasLink: false,
			roleRefused: true
		});
		expect(mocks.unlinkGroup).toHaveBeenCalledWith(GROUP, ALICE);
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining('could not be stored'),
			expect.any(Error)
		);
	});

	it('says it no more once shown', async () => {
		await dropOnHover();
		expect(await groupView(GROUP, ALICE)).toMatchObject({ roleRefused: true });
		await clearRoleDropNote(GROUP, ALICE);
		expect(await groupView(GROUP, ALICE)).toMatchObject({ roleRefused: false });
	});

	it('sends to the groups list, naming the group, when the group is undeclared, until shown', async () => {
		mocks.repoHasDeclaration.mockResolvedValue(false);
		mocks.isDeclared.mockResolvedValue(false);
		await expect(groupView(GROUP, ALICE)).rejects.toMatchObject({ status: 303 });
		mocks.groupSession.mockResolvedValue(null);
		await expect(groupView(GROUP, ALICE)).rejects.toMatchObject({
			status: 303,
			location: TO_LIST
		});
		await clearRoleDropNote(GROUP, ALICE);
		await expect(groupView(GROUP, ALICE)).rejects.toMatchObject({
			status: 404,
			body: { message: GROUP_NOT_FOUND }
		});
	});
});

describe('a link to a group at another group host', () => {
	const OTHER = 'https://other.example';

	beforeEach(() => {
		mocks.resolveGroup.mockResolvedValue({ ...resolved, pds: OTHER });
		mocks.groupSession.mockResolvedValue(linkedSession(ADMIN_SCOPE, `${OTHER}/`));
		mocks.readGroupMeta.mockResolvedValue(meta);
		mocks.repoHasDeclaration.mockResolvedValue(true);
		mocks.isDeclared.mockResolvedValue(true);
	});

	it('is read as the group, through the host it was approved at', async () => {
		expect(await groupView(GROUP, ALICE)).toMatchObject({
			name: 'Knitters',
			linked: { meta: { public: true }, can: { post: true } },
			moved: false,
			canAct: true
		});
		const [, did, origin] = mocks.readGroupMeta.mock.calls[0];
		expect(did).toBe(GROUP);
		expect(origin).toBe(OTHER);
	});

	it('is written through while the group is still there', async () => {
		expect((await requireGroupWriter(GROUP, ALICE)).did).toBe(GROUP);
		expect((await requireLinkedAbilities(GROUP, ALICE)).can.post).toBe(true);
	});

	it('is neither read nor written through at a blocked host, which nothing is offered for', async () => {
		Object.assign(env, { GROUP_HOSTS_BLOCKED: OTHER });
		expect(await groupView(GROUP, ALICE)).toMatchObject({
			linked: null,
			hasLink: true,
			// Not moved: the group is where it was, at a host this site does not ask.
			moved: false,
			canAct: false
		});
		expect(mocks.readGroupMeta).not.toHaveBeenCalled();
		await expect(requireGroupWriter(GROUP, ALICE)).rejects.toMatchObject({ status: 404 });
	});

	it('is the same 404 to write through for a group that cannot be found now', async () => {
		mocks.resolveGroup.mockResolvedValue(null);
		await expect(requireGroupWriter(GROUP, ALICE)).rejects.toMatchObject({
			status: 404,
			body: { message: GROUP_NOT_FOUND }
		});
	});
});

describe('a link to a group no longer at the group host', () => {
	beforeEach(() => {
		mocks.isDeclared.mockResolvedValue(true);
		mocks.readGroupMeta.mockResolvedValue(meta);
		mocks.repoHasDeclaration.mockResolvedValue(true);
	});

	it('is neither read nor written through once the group moved to another host, and shows it moved', async () => {
		mocks.resolveGroup.mockResolvedValue({ ...resolved, pds: 'https://elsewhere.example' });
		mocks.groupSession.mockResolvedValue(linkedSession());
		expect(await groupView(GROUP, ALICE)).toMatchObject({
			linked: null,
			relink: false,
			hasLink: true,
			moved: true,
			canAct: true
		});
		expect(mocks.readGroupMeta).not.toHaveBeenCalled();
		await expect(requireGroupWriter(GROUP, ALICE)).rejects.toMatchObject({ status: 404 });
	});

	it('is not read, nor written through, when it was approved at another host', async () => {
		mocks.groupSession.mockResolvedValue(linkedSession(ADMIN_SCOPE, 'https://old-host.example'));
		expect(await groupView(GROUP, ALICE)).toMatchObject({
			linked: null,
			hasLink: true,
			moved: true
		});
		expect(mocks.readGroupMeta).not.toHaveBeenCalled();
		await expect(requireGroupWriter(GROUP, ALICE)).rejects.toMatchObject({
			status: 404,
			body: { message: GROUP_NOT_FOUND }
		});
	});

	it('is not written through once the group has moved to another host', async () => {
		mocks.resolveGroup.mockResolvedValue({ ...resolved, pds: 'https://elsewhere.example' });
		mocks.groupSession.mockResolvedValue(linkedSession());
		await expect(requireGroupWriter(GROUP, ALICE)).rejects.toMatchObject({
			status: 404,
			body: { message: GROUP_NOT_FOUND }
		});
		expect(mocks.resolveGroup).toHaveBeenCalledWith(GROUP);
	});

	it('is not written through, as it is not read, when the group cannot be resolved', async () => {
		mocks.resolveGroup.mockResolvedValue(null);
		mocks.groupSession.mockResolvedValue(linkedSession());
		const notFound = { status: 404, body: { message: GROUP_NOT_FOUND } };
		await expect(groupView(GROUP, ALICE)).rejects.toMatchObject(notFound);
		await expect(requireGroupWriter(GROUP, ALICE)).rejects.toMatchObject(notFound);
	});

	it('is read and written through while both are at the group host', async () => {
		mocks.groupSession.mockResolvedValue(linkedSession());
		expect((await groupView(GROUP, ALICE)).linked).toMatchObject({ meta });
		expect(await requireGroupWriter(GROUP, ALICE)).toMatchObject({ did: GROUP });
	});
});

describe('requireGroupWriter', () => {
	it('is the same 404 without a linked session', async () => {
		const notFound = { status: 404, body: { message: GROUP_NOT_FOUND } };
		await expect(requireGroupWriter(GROUP, ALICE)).rejects.toMatchObject(notFound);
		await expect(requireGroupWriter(GROUP, null)).rejects.toMatchObject(notFound);
		expect(mocks.groupSession).toHaveBeenCalledOnce();
	});

	it("writes with the caller's own session as the group", async () => {
		mocks.groupSession.mockResolvedValue(linkedSession());
		expect(await requireGroupWriter(GROUP, ALICE)).toMatchObject({ did: GROUP });
		expect(mocks.groupSession).toHaveBeenCalledWith(GROUP, ALICE);
	});

	it('is a 503 to try again, not a 404, when the link could not be read', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.groupSession.mockRejectedValue(new Error('D1 unavailable'));
		await expect(requireGroupWriter(GROUP, ALICE)).rejects.toMatchObject({
			status: 503,
			body: { message: GROUP_UNCHECKED }
		});
	});

	it('is a 503, and sends nothing, when the host the link was approved at cannot be read', async () => {
		const session = linkedSession();
		session.getTokenInfo.mockRejectedValue(new Error('D1 unavailable'));
		mocks.groupSession.mockResolvedValue(session);
		await expect(requireGroupWriter(GROUP, ALICE)).rejects.toMatchObject({
			status: 503,
			body: { message: GROUP_UNCHECKED }
		});
	});

	it("reads the group's spaces at the host the link was approved at", async () => {
		mocks.resolveGroup.mockResolvedValue({ ...resolved, pds: 'https://b.example' });
		mocks.groupSession.mockResolvedValue(linkedSession(ADMIN_SCOPE, 'https://b.example/'));
		expect(await requireGroupWriter(GROUP, ALICE)).toMatchObject({ origin: 'https://b.example' });
	});
});

describe('requireLinkedAbilities', () => {
	it('says what the scope the host granted the link lets it do', async () => {
		mocks.groupSession.mockResolvedValue(linkedSession());
		const admin = await requireLinkedAbilities(GROUP, ALICE);
		expect(admin.writer).toMatchObject({ did: GROUP });
		expect(admin.can).toMatchObject({ turnOnMembersOnly: true, membersOnly: true });
		mocks.groupSession.mockResolvedValue(linkedSession(MEMBER_SCOPE));
		expect((await requireLinkedAbilities(GROUP, ALICE)).can).toMatchObject({
			turnOnMembersOnly: false,
			membersOnly: false,
			post: false
		});
	});

	it('holds nothing when the scope cannot be read, and is the same 404 without a link', async () => {
		mocks.groupSession.mockResolvedValue({
			did: GROUP,
			// The first read, for the session's host, finds it there, so the second decides.
			getTokenInfo: vi
				.fn()
				.mockResolvedValueOnce(await linkedSession().getTokenInfo())
				.mockRejectedValueOnce(new Error('unreadable'))
		});
		expect((await requireLinkedAbilities(GROUP, ALICE)).can).toMatchObject({
			turnOnMembersOnly: false,
			membersOnly: false
		});
		mocks.groupSession.mockResolvedValue(null);
		await expect(requireLinkedAbilities(GROUP, ALICE)).rejects.toMatchObject({
			status: 404,
			body: { message: GROUP_NOT_FOUND }
		});
	});

	it('is a 503 when the host the link was approved at cannot be read', async () => {
		mocks.groupSession.mockResolvedValue({
			did: GROUP,
			getTokenInfo: vi.fn().mockRejectedValue(new Error('unreadable'))
		});
		await expect(requireLinkedAbilities(GROUP, ALICE)).rejects.toMatchObject({
			status: 503,
			body: { message: GROUP_UNCHECKED }
		});
	});
});

describe('requireStoredLink', () => {
	it("takes the caller's stored link without restoring it", async () => {
		mocks.hasGroupSession.mockResolvedValue(true);
		expect(await requireStoredLink(GROUP, ALICE)).toBe(ALICE);
		expect(mocks.hasGroupSession).toHaveBeenCalledWith(GROUP, ALICE);
		expect(mocks.groupSession).not.toHaveBeenCalled();
	});

	it('is the same 404 with no link stored, or signed out', async () => {
		const notFound = { status: 404, body: { message: GROUP_NOT_FOUND } };
		mocks.hasGroupSession.mockResolvedValue(false);
		await expect(requireStoredLink(GROUP, ALICE)).rejects.toMatchObject(notFound);
		await expect(requireStoredLink(GROUP, null)).rejects.toMatchObject(notFound);
	});
});

describe('groupView for a person with their own group permissions', () => {
	/** The participate set as a PDS hands it back expanded, with "your groups" and their own request
	 *  read back. */
	const PARTICIPATE = [
		'atproto',
		'space:org.atgrp.meta?authority=*&skey=self&action=read',
		'space:org.atgrp.members?authority=*&skey=self&collection=org.atgrp.confirmation',
		'rpc?lxm=org.atgrp.requestJoin&lxm=org.atgrp.cancelJoinRequest&lxm=org.atgrp.leaveGroup&aud=*',
		'rpc:org.atgrp.internal.getActorGroups?aud=*',
		'rpc:org.atgrp.internal.getJoinRequest?aud=*'
	].join(' ');
	const person = (scope = PARTICIPATE) => ({ did: ALICE, scope, handle: vi.fn() });
	const personal = { ...meta, joinPolicy: 'approval' };

	beforeEach(() => {
		vi.mocked(waitUntil).mockClear();
		mocks.readMetaAsPerson.mockResolvedValue(personal);
		mocks.isMemberAsPerson.mockResolvedValue(false);
		mocks.joinRequested.mockResolvedValue(false);
		mocks.hasConfirmation.mockResolvedValue(true);
	});

	it('reads the group as they may see it, with how it takes members, and asks nothing more', async () => {
		mocks.isDeclared.mockResolvedValue(true);
		expect(await groupView(GROUP, ALICE, person())).toMatchObject({
			name: 'Knitters',
			personal: { public: true, joinPolicy: 'approval' },
			member: false,
			askAccess: false
		});
		expect(mocks.storeCachedProfile).toHaveBeenCalledWith(resolved, personal);
		expect(waitUntil).not.toHaveBeenCalled();
	});

	it('shows a declared account at a server that is no group host, offering nothing there', async () => {
		mocks.groupHostCheck.mockResolvedValue('not-a-host');
		mocks.isDeclared.mockResolvedValue(true);
		expect(await groupView(GROUP, ALICE, person())).toMatchObject({
			did: GROUP,
			canAct: false,
			personal: null,
			askAccess: false
		});
		expect(mocks.groupHostCheck).toHaveBeenCalledWith('https://host.example');
		expect(mocks.readMetaAsPerson).not.toHaveBeenCalled();
		expect(mocks.joinRequested).not.toHaveBeenCalled();
	});

	it('offers nothing at a host not yet checked, down or slow, yet reads it as a stopped host', async () => {
		mocks.groupHostCheck.mockResolvedValue('unknown');
		mocks.isDeclared.mockResolvedValue(true);
		expect(await groupView(GROUP, ALICE, person())).toMatchObject({
			canAct: false,
			personal: { joinPolicy: 'approval' }
		});
	});

	it('shows a private group to its member without a declaration, and writes nothing for the visit', async () => {
		mocks.isDeclared.mockResolvedValue(false);
		mocks.readMetaAsPerson.mockResolvedValue({ ...personal, public: false });
		mocks.isMemberAsPerson.mockResolvedValue(true);
		const caller = person();
		expect(await groupView(GROUP, ALICE, caller)).toMatchObject({
			name: 'Knitters',
			personal: { public: false },
			member: true,
			confirmed: true
		});
		expect(mocks.isDeclared).not.toHaveBeenCalled();
		expect(waitUntil).not.toHaveBeenCalled();
		expect(mocks.confirmAdmitted).not.toHaveBeenCalled();
	});

	it("says when a member admitted some other way hasn't confirmed, and writes nothing for them", async () => {
		mocks.isDeclared.mockResolvedValue(true);
		mocks.isMemberAsPerson.mockResolvedValue(true);
		mocks.hasConfirmation.mockResolvedValue(false);
		expect(await groupView(GROUP, ALICE, person())).toMatchObject({
			member: true,
			confirmed: false,
			admitted: false
		});
		expect(mocks.joinRequested).toHaveBeenCalledWith(ALICE, GROUP);
		expect(waitUntil).not.toHaveBeenCalled();
		expect(mocks.confirmAdmitted).not.toHaveBeenCalled();
	});

	it('writes the confirmation on the first visit after a request made here was admitted', async () => {
		mocks.isDeclared.mockResolvedValue(true);
		mocks.isMemberAsPerson.mockResolvedValue(true);
		mocks.joinRequested.mockResolvedValue(true);
		mocks.confirmAdmitted.mockResolvedValue(true);
		const caller = person();
		expect(await groupView(GROUP, ALICE, caller)).toMatchObject({
			member: true,
			confirmed: true,
			admitted: true
		});
		expect(mocks.confirmAdmitted).toHaveBeenCalledWith(caller, {
			did: GROUP,
			origin: 'https://host.example'
		});
		expect(mocks.hasConfirmation).not.toHaveBeenCalled();
	});

	it('shows them as not yet confirmed, and not as let in, when that write did not land', async () => {
		mocks.isDeclared.mockResolvedValue(true);
		mocks.isMemberAsPerson.mockResolvedValue(true);
		mocks.joinRequested.mockResolvedValue(true);
		mocks.confirmAdmitted.mockResolvedValue(false);
		expect(await groupView(GROUP, ALICE, person())).toMatchObject({
			member: true,
			confirmed: false,
			admitted: false
		});
	});

	it('shows a request made here as waiting after a reload, and writes nothing for it', async () => {
		mocks.isDeclared.mockResolvedValue(true);
		mocks.joinRequested.mockResolvedValue(true);
		mocks.ownJoinRequest.mockResolvedValue(true);
		expect(await groupView(GROUP, ALICE, person())).toMatchObject({
			member: false,
			confirmed: null,
			requested: true
		});
		expect(mocks.confirmAdmitted).not.toHaveBeenCalled();
	});

	describe('a request made here, read back from the host', () => {
		beforeEach(() => {
			mocks.isDeclared.mockResolvedValue(true);
			mocks.joinRequested.mockResolvedValue(true);
			mocks.forgetJoinRequest.mockResolvedValue(undefined);
		});

		it('shows it as waiting while the host still has it', async () => {
			mocks.ownJoinRequest.mockResolvedValue(true);
			expect(await groupView(GROUP, ALICE, person())).toMatchObject({
				requested: true,
				requestGone: false
			});
			expect(mocks.ownJoinRequest).toHaveBeenCalledWith(expect.anything(), resolved);
			expect(mocks.forgetJoinRequest).not.toHaveBeenCalled();
		});

		it('forgets it, and says so, once the host no longer has it waiting', async () => {
			mocks.ownJoinRequest.mockResolvedValue(false);
			expect(await groupView(GROUP, ALICE, person())).toMatchObject({
				member: false,
				requested: false,
				requestGone: true
			});
			expect(mocks.forgetJoinRequest).toHaveBeenCalledWith(ALICE, GROUP);
		});

		it('keeps showing it as waiting when the host could not be asked', async () => {
			vi.spyOn(console, 'warn').mockImplementation(() => {});
			mocks.ownJoinRequest.mockRejectedValue(denied('502'));
			expect(await groupView(GROUP, ALICE, person())).toMatchObject({
				requested: true,
				requestGone: false
			});
			expect(mocks.forgetJoinRequest).not.toHaveBeenCalled();
		});

		it('goes by the note alone, and says nothing of it, at a host without getJoinRequest', async () => {
			const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
			mocks.ownJoinRequest.mockRejectedValue(lacksMethod());
			expect(await groupView(GROUP, ALICE, person())).toMatchObject({
				requested: true,
				requestGone: false
			});
			expect(mocks.forgetJoinRequest).not.toHaveBeenCalled();
			expect(warned).not.toHaveBeenCalled();
		});
	});

	it('writes no confirmation for a member whose sign-in cannot write it', async () => {
		mocks.isMemberAsPerson.mockResolvedValue(true);
		const scope = PARTICIPATE.split(' ')
			.filter((token) => !token.startsWith('space:org.atgrp.members'))
			.join(' ');
		mocks.joinRequested.mockResolvedValue(true);
		expect(await groupView(GROUP, ALICE, person(scope))).toMatchObject({
			member: true,
			confirmed: null,
			askAccess: true
		});
		expect(mocks.confirmAdmitted).not.toHaveBeenCalled();
	});

	it.each([
		[
			'the host lists them in it',
			[{ did: GROUP, handle: 'knit.example', displayName: null }],
			null
		],
		['the host did not answer', null, null],
		['the host lists them in other groups only', [], false]
	] as const)(
		'settles a members space their PDS could not open by the host’s list: %s',
		async (_why, listed, member) => {
			mocks.isDeclared.mockResolvedValue(true);
			mocks.isMemberAsPerson.mockRejectedValue(denied('400 SpaceNotFound'));
			if (listed) mocks.actorGroups.mockResolvedValue({ groups: listed, cutOff: false });
			else mocks.actorGroups.mockRejectedValue(new Error('host down'));
			vi.spyOn(console, 'warn').mockImplementation(() => {});
			expect(await groupView(GROUP, ALICE, person())).toMatchObject({ member, personal: personal });
		}
	);

	it.each([['without the group', [], null, true]] as const)(
		'treats a host list cut off %s as could not tell, never as not a member',
		async (_why, groups, member, unchecked) => {
			mocks.isDeclared.mockResolvedValue(true);
			mocks.isMemberAsPerson.mockRejectedValue(denied('400 SpaceNotFound'));
			mocks.actorGroups.mockResolvedValue({ groups: [...groups], cutOff: true });
			expect(await groupView(GROUP, ALICE, person())).toMatchObject({ member });
			mocks.readMetaAsPerson.mockRejectedValue(denied('400 SpaceNotFound'));
			expect(await groupView(GROUP, ALICE, person())).toMatchObject({ unchecked });
		}
	);

	it('asks them to allow atmo again, not Join, when the permission is what was refused', async () => {
		mocks.isDeclared.mockResolvedValue(true);
		const refused = denied('403 ScopeMissingError');
		mocks.isMemberAsPerson.mockRejectedValue(refused);
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		expect(await groupView(GROUP, ALICE, person())).toMatchObject({
			member: null,
			askAccess: true
		});
	});

	it('asks them to allow atmo again when the permission to read the group is what was refused', async () => {
		mocks.isDeclared.mockResolvedValue(true);
		mocks.readMetaAsPerson.mockRejectedValue(denied('403 ScopeMissingError'));
		expect(await groupView(GROUP, ALICE, person())).toMatchObject({
			personal: null,
			member: null,
			askAccess: true
		});
	});

	it('says it could not tell when the membership read fails', async () => {
		mocks.isMemberAsPerson.mockRejectedValue(new Error('host down'));
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		expect(await groupView(GROUP, ALICE, person())).toMatchObject({ member: null });
	});

	it('is the same 404 for a private group the host keeps them out of', async () => {
		mocks.isDeclared.mockResolvedValue(false);
		mocks.readMetaAsPerson.mockRejectedValue(denied('400 NotAuthorized'));
		await expect(groupView(GROUP, ALICE, person())).rejects.toMatchObject({
			status: 404,
			body: { message: GROUP_NOT_FOUND }
		});
	});

	it('is a 503, not a 404, for an unlisted group when the host fails to answer', async () => {
		mocks.isDeclared.mockResolvedValue(false);
		mocks.readMetaAsPerson.mockRejectedValue(denied('502'));
		vi.spyOn(console, 'error').mockImplementation(() => {});
		await expect(groupView(GROUP, ALICE, person())).rejects.toMatchObject({
			status: 503,
			body: { message: GROUP_UNCHECKED }
		});
	});

	it.each([
		['fails', denied('502')],
		['is too slow', new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
		['is unclear for a group they are in', denied('400 SpaceNotFound')]
	])('shows a listed group as unchecked for them when its host %s', async (_why, e) => {
		mocks.isDeclared.mockResolvedValue(true);
		mocks.readMetaAsPerson.mockRejectedValue(e);
		mocks.actorGroups.mockResolvedValue({
			groups: [{ did: GROUP, handle: 'knit.example', displayName: null }],
			cutOff: false
		});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		expect(await groupView(GROUP, ALICE, person())).toMatchObject({
			personal: null,
			member: null,
			unchecked: true,
			askAccess: false
		});
		expect(mocks.isMemberAsPerson).not.toHaveBeenCalled();
	});

	it.each([
		['lets them in', null],
		['refuses them', denied('400 NotAuthorized')],
		['is unclear for a group they are not in', denied('400 SpaceNotFound')]
	])('never shows a listed group as unchecked when its host %s', async (_why, e) => {
		mocks.isDeclared.mockResolvedValue(true);
		if (e) mocks.readMetaAsPerson.mockRejectedValue(e);
		mocks.actorGroups.mockResolvedValue({ groups: [], cutOff: false });
		expect(await groupView(GROUP, ALICE, person())).toMatchObject({ unchecked: false });
	});

	it('never shows a group as unchecked for someone it was not read for', async () => {
		mocks.isDeclared.mockResolvedValue(true);
		mocks.readMetaAsPerson.mockRejectedValue(denied('502'));
		expect(await groupView(GROUP, null)).toMatchObject({ unchecked: false });
		expect(await groupView(GROUP, ALICE, person('atproto'))).toMatchObject({ unchecked: false });
		expect(mocks.readMetaAsPerson).not.toHaveBeenCalled();
	});

	it("is a 503, not a 404, when the host's answer is unclear for a group they are in", async () => {
		mocks.isDeclared.mockResolvedValue(false);
		mocks.readMetaAsPerson.mockRejectedValue(denied('400 SpaceNotFound'));
		mocks.actorGroups.mockResolvedValue({
			groups: [{ did: GROUP, handle: 'knit.example', displayName: null }],
			cutOff: false
		});
		await expect(groupView(GROUP, ALICE, person())).rejects.toMatchObject({
			status: 503,
			body: { message: GROUP_UNCHECKED }
		});

		mocks.actorGroups.mockResolvedValue({ groups: [], cutOff: false });
		await expect(groupView(GROUP, ALICE, person())).rejects.toMatchObject({ status: 404 });
	});

	it('is a 503, not a 404, when the host neither lets them in nor lists their groups', async () => {
		mocks.isDeclared.mockResolvedValue(false);
		mocks.readMetaAsPerson.mockRejectedValue(denied('400 SpaceNotFound'));
		mocks.actorGroups.mockRejectedValue(new Error('host down'));
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		await expect(groupView(GROUP, ALICE, person())).rejects.toMatchObject({
			status: 503,
			body: { message: GROUP_UNCHECKED }
		});

		// A sign-in that cannot ask for the list is answered as before.
		const scope = PARTICIPATE.split(' ')
			.filter((token) => !token.includes('getActorGroups'))
			.join(' ');
		await expect(groupView(GROUP, ALICE, person(scope))).rejects.toMatchObject({ status: 404 });
	});

	describe('at a host without getActorGroups', () => {
		it("shows a visitor's view of a declared group, not a 503, when its answer is unclear", async () => {
			mocks.isDeclared.mockResolvedValue(true);
			mocks.readMetaAsPerson.mockRejectedValue(denied('400 SpaceNotFound'));
			mocks.actorGroups.mockRejectedValue(lacksMethod());
			// The visitor's view reads the group as anyone, which answers.
			mocks.readPublicMeta.mockResolvedValue(meta);
			const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
			expect(await groupView(GROUP, ALICE, person())).toMatchObject({
				personal: null,
				member: null
			});
			expect(warned).not.toHaveBeenCalled();
		});

		it('is the same 404 as anywhere for an undeclared group it keeps unclear, not a 503', async () => {
			mocks.isDeclared.mockResolvedValue(false);
			mocks.readMetaAsPerson.mockRejectedValue(denied('400 SpaceNotFound'));
			mocks.actorGroups.mockRejectedValue(lacksMethod());
			await expect(groupView(GROUP, ALICE, person())).rejects.toMatchObject({
				status: 404,
				body: { message: GROUP_NOT_FOUND }
			});
		});

		it("shows a member's view, saying it could not tell, when the members read is unclear", async () => {
			mocks.isDeclared.mockResolvedValue(true);
			mocks.isMemberAsPerson.mockRejectedValue(denied('400 SpaceNotFound'));
			mocks.actorGroups.mockRejectedValue(lacksMethod());
			expect(await groupView(GROUP, ALICE, person())).toMatchObject({
				name: 'Knitters',
				personal: { public: true },
				member: null
			});
		});

		it('says it could not be checked when the host has the list and does not answer', async () => {
			vi.spyOn(console, 'warn').mockImplementation(() => {});
			mocks.isDeclared.mockResolvedValue(true);
			mocks.readMetaAsPerson.mockRejectedValue(denied('400 SpaceNotFound'));
			mocks.actorGroups.mockRejectedValue(denied('502'));
			expect(await groupView(GROUP, ALICE, person())).toMatchObject({ unchecked: true });
		});
	});

	it('asks for the permissions a sign-in lacks, and reads nothing with it', async () => {
		mocks.isDeclared.mockResolvedValue(true);
		expect(await groupView(GROUP, ALICE, person('atproto'))).toMatchObject({
			personal: null,
			member: null,
			askAccess: true
		});
		expect(mocks.readMetaAsPerson).not.toHaveBeenCalled();
	});

	it("reads a group at another group host with their own sign-in, at that host's origin", async () => {
		mocks.isDeclared.mockResolvedValue(true);
		mocks.resolveGroup.mockResolvedValue({ ...resolved, pds: 'https://b.example/' });
		const caller = person();
		expect(await groupView(GROUP, ALICE, caller)).toMatchObject({
			name: 'Knitters',
			personal: { public: true },
			member: false,
			canAct: true,
			askAccess: false
		});
		const at = { did: GROUP, origin: 'https://b.example' };
		expect(mocks.readMetaAsPerson).toHaveBeenCalledWith(caller, at);
		expect(mocks.isMemberAsPerson).toHaveBeenCalledWith(caller, at);
		// A sign-in without the group permissions is asked for them there too.
		expect(await groupView(GROUP, ALICE, person('atproto'))).toMatchObject({ askAccess: true });
	});

	it("settles an unclear answer by the person's list at the group's own host", async () => {
		mocks.isDeclared.mockResolvedValue(false);
		mocks.resolveGroup.mockResolvedValue({ ...resolved, pds: 'https://b.example' });
		mocks.readMetaAsPerson.mockRejectedValue(denied('400 SpaceNotFound'));
		mocks.actorGroups.mockResolvedValue({ groups: [], cutOff: false });
		const caller = person();
		await expect(groupView(GROUP, ALICE, caller)).rejects.toMatchObject({ status: 404 });
		expect(mocks.actorGroups).toHaveBeenCalledWith(caller, 'https://b.example');
	});

	it.each([
		['is blocked', { GROUP_HOSTS_BLOCKED: 'https://b.example' }, 'https://b.example'],
		['is not https', {}, 'http://b.example'],
		['is at an IP address', {}, 'https://10.1.2.3']
	])(
		"reads and asks nothing as the person for a group whose host %s, nor for another's session",
		async (_why, settings, pds) => {
			Object.assign(env, settings);
			mocks.isDeclared.mockResolvedValue(true);
			mocks.resolveGroup.mockResolvedValue({ ...resolved, pds });
			expect(await groupView(GROUP, ALICE, person())).toMatchObject({
				personal: null,
				canAct: false,
				askAccess: false
			});
			// Even a sign-in without the group permissions is asked for none of them there.
			expect(await groupView(GROUP, ALICE, person('atproto'))).toMatchObject({ askAccess: false });
			mocks.resolveGroup.mockResolvedValue(resolved);
			expect(await groupView(GROUP, 'did:plc:bob', person())).toMatchObject({ personal: null });
			expect(mocks.readMetaAsPerson).not.toHaveBeenCalled();
			expect(mocks.isMemberAsPerson).not.toHaveBeenCalled();
			expect(mocks.actorGroups).not.toHaveBeenCalled();
		}
	);
});
