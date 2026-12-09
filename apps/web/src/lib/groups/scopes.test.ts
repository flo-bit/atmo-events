import { describe, expect, it } from 'vitest';
import {
	CONFIRMED_GROUPS_SCOPE,
	grantsRepoWrites,
	groupAbilities,
	holdsConfirmationGrant,
	holdsConfirmedGroups,
	holdsMetaRead,
	holdsParticipate,
	holdsRpc,
	PARTICIPATE_SCOPES,
	YOUR_GROUPS_SCOPE,
	JOIN_REQUEST_SCOPE
} from './scopes';

const GROUP = 'did:plc:group';
const META_READ = `space:org.atgrp.meta?authority=${GROUP}&skey=self&action=read`;
const REPO = 'repo?collection=community.lexicon.calendar.event';
// The calendar set as a group host hands it back, expanded: a grant for each collection.
const WRITES = 'action=create&action=update&action=delete';
const EVENT_WRITES = `repo:community.lexicon.calendar.event?${WRITES}`;
const RSVP_WRITES = `repo:community.lexicon.calendar.rsvp?${WRITES}`;

describe('what a group session may do, by the scope its host granted', () => {
	it("lets an admin's session, which keeps every grant asked, post", () => {
		const scope = ['atproto', META_READ, EVENT_WRITES, RSVP_WRITES, 'blob?accept=image/*'];
		expect(groupAbilities(scope.join(' '))).toEqual({
			post: true
		});
	});

	it('lets the session of a member whose role may post events, and no RSVPs, post', () => {
		const scope = ['atproto', META_READ, EVENT_WRITES, 'blob?accept=image/*'];
		expect(groupAbilities(scope.join(' '))).toEqual({ post: true });
		expect(groupAbilities(`atproto ${META_READ} ${RSVP_WRITES}`)).toEqual({ post: false });
	});

	it("lets a member's session, which keeps only reads, do none of it", () => {
		expect(groupAbilities(`atproto ${META_READ}`)).toEqual({
			post: false
		});
	});

	it('reads each form a repo grant takes', () => {
		const event = 'community.lexicon.calendar.event';
		expect(grantsRepoWrites(`repo:${event}`, event)).toBe(true);
		expect(grantsRepoWrites('repo:*', event)).toBe(true);
		expect(grantsRepoWrites(`repo?collection=${event}`, event)).toBe(true);
		expect(grantsRepoWrites(`repo:${encodeURIComponent(event)}`, event)).toBe(true);
		expect(grantsRepoWrites(`repo:org.atgrp.declaration`, event)).toBe(false);
	});

	it('needs every write a post makes: create, update and delete', () => {
		const event = 'community.lexicon.calendar.event';
		expect(grantsRepoWrites(`repo:${event}?action=create&action=update`, event)).toBe(false);
		expect(
			grantsRepoWrites(
				`repo:${event}?action=create&action=update repo:${event}?action=delete`,
				event
			)
		).toBe(true);
	});

	it('counts a repo grant it cannot decode as none, and still reads the others', () => {
		const event = 'community.lexicon.calendar.event';
		expect(grantsRepoWrites('repo:%E0%A4%A', event)).toBe(false);
		expect(groupAbilities(`atproto repo:%E0%A4%A ${META_READ}`)).toEqual({ post: false });
		expect(grantsRepoWrites(`repo:%E0%A4%A repo:${event}`, event)).toBe(true);
		expect(groupAbilities(`atproto repo:%E0%A4%A ${REPO}`)).toEqual({ post: true });
	});

	it('counts no other kind of grant', () => {
		const event = 'community.lexicon.calendar.event';
		expect(
			grantsRepoWrites(`atproto space:x.y?collection=${event} rpc:${event}?aud=*`, event)
		).toBe(false);
		expect(grantsRepoWrites('', event)).toBe(false);
	});
});

/** The participate set's grants that a group page needs, one by one, with the host's two methods. */
const ONE_BY_ONE = [
	'space:org.atgrp.meta?authority=*&skey=self&action=read',
	'space:org.atgrp.members?authority=*&skey=self&collection=org.atgrp.confirmation&action=read&action=create&action=delete',
	'rpc?lxm=org.atgrp.requestJoin&lxm=org.atgrp.cancelJoinRequest&lxm=org.atgrp.leaveGroup&aud=*',
	YOUR_GROUPS_SCOPE,
	JOIN_REQUEST_SCOPE
];

describe("a person's group permissions, as asked", () => {
	it("are the spec's set, with the group host's two methods it lacks", () => {
		expect(PARTICIPATE_SCOPES).toEqual([
			'include:org.atgrp.authParticipate',
			'rpc:org.atgrp.internal.getActorGroups?aud=*',
			'rpc:org.atgrp.internal.getJoinRequest?aud=*',
			'space:org.atgrp.members?authority=*&action=read_self'
		]);
		// A granted scope that still names the set is read as the grants the set lists
		// (@atmo-dev/groups), though a PDS hands it back expanded.
		expect(holdsParticipate(['atproto', ...PARTICIPATE_SCOPES].join(' '))).toBe(true);
	});

	it('are held as the same grants one by one, each of them needed', () => {
		const all = ['atproto', ...ONE_BY_ONE].join(' ');
		expect(holdsParticipate(all)).toBe(true);
		// Each method of the membership grant too, not only the grant as a whole.
		for (const method of ['requestJoin', 'cancelJoinRequest', 'leaveGroup']) {
			expect(holdsParticipate(all.replace(`lxm=org.atgrp.${method}&`, '')), method).toBe(false);
		}
		for (const left of ONE_BY_ONE) {
			const rest = ONE_BY_ONE.filter((scope) => scope !== left);
			expect(holdsParticipate(['atproto', ...rest].join(' ')), left).toBe(false);
		}
	});

	it('are held without listing the groups they confirmed in, as granted before it was asked', () => {
		const before = ['atproto', ...ONE_BY_ONE];
		expect(holdsParticipate(before.join(' '))).toBe(true);
		expect(holdsConfirmedGroups(before.join(' '))).toBe(false);
		expect(holdsConfirmedGroups([...before, CONFIRMED_GROUPS_SCOPE].join(' '))).toBe(true);
	});
});

// The spec's org.atgrp.authParticipate as a PDS hands it back expanded, each parameter left at its
// default dropped (all four actions, here), with "your groups" and the request read back as asked.
const PARTICIPATE_EXPANDED = [
	'atproto',
	'space:org.atgrp.meta?authority=*&skey=self&action=read',
	'space:org.atgrp.members?authority=*&skey=self&collection=org.atgrp.confirmation',
	'space:org.atgrp.inbox?skey=self&action=read&manage=create',
	'rpc?lxm=org.atgrp.requestJoin&lxm=org.atgrp.cancelJoinRequest&lxm=org.atgrp.leaveGroup&lxm=org.atgrp.mod.submitReport&lxm=org.atgrp.mod.submitAppeal&lxm=org.atgrp.mod.querySelfHistory&aud=*',
	YOUR_GROUPS_SCOPE,
	JOIN_REQUEST_SCOPE
].join(' ');

describe("a person's group permissions, as their PDS granted them", () => {
	it('reads the expanded participate set and "your groups" as all a group page needs', () => {
		expect(holdsParticipate(PARTICIPATE_EXPANDED)).toBe(true);
		expect(holdsParticipate(PARTICIPATE_EXPANDED.replace(YOUR_GROUPS_SCOPE, ''))).toBe(false);
		expect(holdsParticipate('atproto include:community.lexicon.calendar.authFull')).toBe(false);
	});

	it("needs a meta read for any group, not the signer's own", () => {
		expect(holdsMetaRead('space:org.atgrp.meta?action=read')).toBe(false);
		expect(holdsMetaRead('space:org.atgrp.meta?authority=*&action=read')).toBe(true);
		expect(holdsMetaRead('space:org.atgrp.meta?authority=*&skey=other&action=read')).toBe(false);
		expect(holdsMetaRead('space:org.atgrp.meta?authority=*&action=create')).toBe(false);
	});

	it("needs a grant naming the confirmation for the person's own, for any group or this one", () => {
		const anyGroup = 'space:org.atgrp.members?authority=*&collection=org.atgrp.confirmation';
		expect(holdsConfirmationGrant(anyGroup, 'create')).toBe(true);
		expect(holdsConfirmationGrant(anyGroup, 'delete', GROUP)).toBe(true);
		const oneGroup = anyGroup.replace('authority=*', `authority=${GROUP}`);
		expect(holdsConfirmationGrant(oneGroup, 'create', GROUP)).toBe(true);
		expect(holdsConfirmationGrant(oneGroup, 'create')).toBe(false);
		expect(holdsConfirmationGrant(oneGroup, 'create', 'did:plc:other')).toBe(false);
		const readOnly = 'space:org.atgrp.members?authority=*&action=read';
		expect(holdsConfirmationGrant(readOnly, 'create')).toBe(false);
		const membership = anyGroup.replace('org.atgrp.confirmation', 'org.atgrp.membership');
		expect(holdsConfirmationGrant(membership, 'create')).toBe(false);
	});

	it('lists the groups they confirmed in only with a grant for every group at any key', () => {
		// Their PDS checks a listing as a read of every space of the type, whatever its key.
		expect(holdsConfirmedGroups('space:org.atgrp.members?authority=*&action=read')).toBe(true);
		expect(holdsConfirmedGroups('space:*?authority=*&action=read_self')).toBe(true);
		expect(holdsConfirmedGroups(PARTICIPATE_EXPANDED)).toBe(false);
		expect(
			holdsConfirmedGroups(CONFIRMED_GROUPS_SCOPE.replace('authority=*', `authority=${GROUP}`))
		).toBe(false);
		expect(holdsConfirmedGroups(`${CONFIRMED_GROUPS_SCOPE}&skey=self`)).toBe(false);
		expect(holdsConfirmedGroups(CONFIRMED_GROUPS_SCOPE.replace('read_self', 'create'))).toBe(false);
	});

	it('reads an rpc grant in either form, for any audience, for that method alone', () => {
		expect(holdsRpc(YOUR_GROUPS_SCOPE, 'org.atgrp.internal.getActorGroups')).toBe(true);
		expect(holdsRpc('rpc?lxm=org.atgrp.leaveGroup&aud=*', 'org.atgrp.leaveGroup')).toBe(true);
		expect(holdsRpc('rpc?lxm=org.atgrp.leaveGroup', 'org.atgrp.leaveGroup')).toBe(false);
		expect(holdsRpc(YOUR_GROUPS_SCOPE, 'org.atgrp.requestJoin')).toBe(false);
	});
});
