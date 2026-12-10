// A group's calendar space at its group host, for tests, at the HTTP level, so the reads and writes
// @atmo-dev/groups makes are the ones checked: the group's session, which reads and writes its own
// records as the group; a member's session at their own PDS, which signs their delegations and
// writes their own records; and the host's credential and the reads made with it, which a test
// routes its network through. The host gives a credential only to a holder the test lets read.
// Beside the group's own `self` calendar, it may have others another app made, and an index of
// them in its members space, as the group host keeps one.
import { recordCid } from '@atmo-dev/groups/space';
import { fakeKemHost } from '#lib/spaces/server/__fixtures__/space-mac-host.js';
import { GROUP_META_READ_SCOPE, MEMBERS_ONLY_SCOPES } from '../../scopes';
import type { XrpcHandle } from '../xrpc';

export const GROUP = 'did:plc:group';
/** The group's host, where its repo is, and the origin a link to it was approved at. */
export const HOST = 'https://host.example';
/** Every member's own PDS. */
export const MEMBER_PDS = 'https://pds.example';
/** The group at its host, as a page pins it. */
export const PINNED = { did: GROUP, origin: HOST };
/** A well-formed CID, as an answer's subject names the event's: valid answers need one. */
export const ANSWER_CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm';
/** The group's calendar space at `skey`. */
export const calendarAt = (skey: string) =>
	`at:space/${GROUP}/community.lexicon.calendar.collection/${skey}`;
export const CALENDAR = calendarAt('self');
export const MEMBERS = `at:space/${GROUP}/org.atgrp.members/self`;
const EVENT = 'community.lexicon.calendar.event';
const RSVP = 'community.lexicon.calendar.rsvp';
const INDEX = 'org.atgrp.space';
const ROLE = 'org.atgrp.role';
const MEMBERSHIP = 'org.atgrp.membership';
const POLICY = 'com.atproto.space.policy';

/** A calendar space as the host keeps it: its policy, the group's events there, and the group's
 *  other records there, by key, as another app may write them. */
export interface FakeSpace {
	policy: Body | null;
	events: Map<string, Body>;
	others: Map<string, { collection: string; value: Body }>;
}

const kem = await fakeKemHost();

/** An account's DID document, as far as a read of its spaces needs it: where its repo is (the
 *  group's at its host, anyone else's at their PDS) and the key its host's answers are checked
 *  with. */
export function didDocument(did: string) {
	return {
		id: did,
		verificationMethod: [
			{
				id: `${did}#atproto_kem`,
				type: 'Multikey',
				controller: did,
				publicKeyMultibase: kem.multibase
			}
		],
		service: [
			{
				id: '#atproto_pds',
				type: 'AtprotoPersonalDataServer',
				serviceEndpoint: did === GROUP ? HOST : MEMBER_PDS
			}
		]
	};
}

type Body = Record<string, unknown>;
const fail = (status: number, error: string) => Response.json({ error }, { status });

/** The scope a group host grants a session as the group, from what this site asks for: its
 *  `authority=self` made the group's DID, as the host makes it. */
export const grantedAsGroup = (asked: string) =>
	asked.replaceAll('authority=self', `authority=${GROUP}`);

/** As the group host reads a session's scope for a space (`at:space/<did>/<type>/<skey>`): a
 *  `space:` scope of its type or any, for its authority (none is the group's own) or any, at its
 *  key or any (none is any), granting `action`, every one when it names none. A read is never
 *  limited by the collections a scope names. `manage` asks for that instead of an action. */
export function scopeHolds(
	scope: string,
	space: string,
	want: { action?: string; manage?: string }
) {
	const [authority, type, skey] = space.replace('at:space/', '').split('/');
	return scope.split(' ').some((token) => {
		if (!token.startsWith('space:')) return false;
		const at = token.indexOf('?');
		const kind = token.slice('space:'.length, at === -1 ? undefined : at);
		const params = new URLSearchParams(at === -1 ? '' : token.slice(at + 1));
		const by = params.get('authority') ?? 'self';
		const actions = params.getAll('action');
		const granted = actions.length > 0 ? actions : ['read', 'create', 'update', 'delete'];
		const holds = want.manage
			? params.getAll('manage').includes(want.manage)
			: granted.includes(want.action!) || (want.action === 'read_self' && granted.includes('read'));
		return (
			[type, '*'].includes(kind) &&
			[authority, '*'].includes(by === 'self' ? GROUP : by) &&
			[skey, '*'].includes(params.get('skey') ?? '*') &&
			holds
		);
	});
}

interface Listed {
	collection: string;
	rkey: string;
	value: Body;
}

export function fakeCalendar() {
	const state = {
		/** The space's policy as kept, or null while there is no space. */
		policy: null as Body | null,
		/** The group's events in the space, by key. */
		events: new Map<string, Body>(),
		/** The group's public repo, by key. */
		publicRepo: new Map<string, Body>(),
		/** Members' RSVPs in the space, by `<did>/<rkey>`. */
		rsvps: new Map<string, Body>(),
		/** The group's other records in the `self` space. */
		others: new Map<string, { collection: string; value: Body }>(),
		/** The group's calendar spaces but `self`, by URI. */
		spaces: new Map<string, FakeSpace>(),
		/** The group's index of its spaces, in its members space: `org.atgrp.space` records. */
		index: [] as { space: string; createdAt: string }[],
		/** The group's roles, in its members space: `org.atgrp.role` records, by key. */
		roles: new Map<string, Body>(),
		/** Each member's roles, from their `org.atgrp.membership` record there, by DID. */
		memberships: new Map<string, string[]>(),
		/** The scope the host granted the group's session: by default the space scopes this site
		 *  asks a group's session for (../link-client.ts), as an admin's approval keeps them. The
		 *  host reads the session no space its scope does not read, nor that space's policy, and
		 *  makes no space it does not manage. */
		groupScope: grantedAsGroup([GROUP_META_READ_SCOPE, ...MEMBERS_ONLY_SCOPES].join(' ')),
		/** Who the host lets read the members space, where the index and the roles are, as their
		 *  roles read it: the group's session for the member who approved it, or a person's DID. */
		indexReaders: new Set<string>(['group']),
		/** Who the host lets read a calendar space: `group`, or a person's DID. */
		readers: new Set<string>(),
		/** Every call made as the group or a person, as `[who, nsid, body or query]`. */
		sent: [] as [string, string, Body][],
		/** What the next call as the group or a person answers instead, by method. */
		refuse: new Map<string, Response>()
	};

	/** The calendar space at `uri`, while there is one. */
	const spaceAt = (uri: unknown): FakeSpace | null => {
		const space =
			uri === CALENDAR
				? { policy: state.policy, events: state.events, others: state.others }
				: state.spaces.get(String(uri));
		return space?.policy ? space : null;
	};

	/** The group's own records in `space`: the index, the roles and the memberships in its members
	 *  space; its events
	 *  and other records in a calendar space, and the policy the host publishes there. */
	const groupRecords = (space: unknown): Listed[] | null => {
		if (space === MEMBERS) {
			return [
				...state.index.map((entry, i) => ({
					collection: INDEX,
					rkey: `3lindex${i}`,
					value: { $type: INDEX, ...entry }
				})),
				...[...state.roles].map(([rkey, value]) => ({
					collection: ROLE,
					rkey,
					value: { $type: ROLE, ...value }
				})),
				...[...state.memberships].map(([did, roles]) => ({
					collection: MEMBERSHIP,
					rkey: did,
					value: { $type: MEMBERSHIP, roles, createdAt: '2026-10-01T00:00:00.000Z' }
				}))
			];
		}
		const found = spaceAt(space);
		if (!found) return null;
		return [
			...[...found.events].map(([rkey, value]) => ({ collection: EVENT, rkey, value })),
			...[...found.others].map(([rkey, other]) => ({ rkey, ...other })),
			{ collection: POLICY, rkey: 'self', value: { $type: POLICY, policy: found.policy } }
		];
	};

	/** Whether the host lets `who` read `space`, as their roles do. */
	const mayRead = (who: string, space: unknown) =>
		(space === MEMBERS ? state.indexReaders : state.readers).has(who);

	const listed = async (records: Listed[]) =>
		Promise.all(records.map(async (record) => ({ ...record, cid: await recordCid(record.value) })));

	const pds =
		(who: string): XrpcHandle =>
		async (pathname, init) => {
			const url = new URL(pathname, 'https://pds.example');
			const nsid = url.pathname.replace('/xrpc/', '');
			const body: Body = init.body
				? JSON.parse(String(init.body))
				: Object.fromEntries(url.searchParams);
			state.sent.push([who, nsid, body]);
			const refused = state.refuse.get(nsid);
			if (refused) return refused;
			if (nsid === 'com.atproto.space.getDelegationToken') {
				if (
					who === 'group' &&
					!scopeHolds(state.groupScope, String(body.space), { action: 'read' })
				)
					return fail(403, 'ScopeMissing');
				return Response.json({ token: `delegation:${who}` });
			}
			const rkey = String(body.rkey ?? '');
			if (who !== 'group') {
				const key = `${who}/${rkey}`;
				if (!spaceAt(body.space) || body.repo !== who) return fail(400, 'InvalidRequest');
				if (nsid === 'com.atproto.space.putRecord') {
					state.rsvps.set(key, body.record as Body);
					const uri = `${body.space}/${who}/${body.collection}/${rkey}`;
					return Response.json({ uri, cid: await recordCid(body.record) });
				}
				if (nsid === 'com.atproto.space.deleteRecord') state.rsvps.delete(key);
				return Response.json({});
			}
			switch (nsid) {
				case 'com.atproto.space.getSpace': {
					const space = spaceAt(body.space);
					if (space && !scopeHolds(state.groupScope, String(body.space), { action: 'read_self' }))
						return fail(403, 'ScopeMissing');
					return space
						? Response.json({ space: body.space, policy: space.policy })
						: fail(400, 'SpaceNotFound');
				}
				case 'com.atproto.space.createSpace': {
					const uri = calendarAt(String(body.skey ?? '3lmadehere'));
					if (!scopeHolds(state.groupScope, uri, { manage: 'create' }))
						return fail(403, 'ScopeMissing');
					if (spaceAt(uri)) return fail(400, 'SpaceAlreadyExists');
					if (uri === CALENDAR) state.policy = body.policy as Body;
					else
						state.spaces.set(uri, {
							policy: body.policy as Body,
							events: new Map(),
							others: new Map()
						});
					return Response.json({ space: uri });
				}
				// The group's own records, read with its session: no credential, no MAC.
				case 'com.atproto.space.getRecord':
				case 'com.atproto.space.listRecords': {
					const records = groupRecords(body.space);
					if (!records) return fail(400, 'SpaceNotFound');
					if (!scopeHolds(state.groupScope, String(body.space), { action: 'read' }))
						return fail(403, 'ScopeMissing');
					if (!mayRead('group', body.space)) return fail(403, 'NotAuthorized');
					if (nsid === 'com.atproto.space.listRecords') {
						// Every record the group has there, whatever collection was asked for.
						return Response.json({ records: await listed(records), cursor: null });
					}
					const found = records.find(
						(record) => record.collection === body.collection && record.rkey === rkey
					);
					if (!found) return fail(400, 'RecordNotFound');
					const uri = `${body.space}/${GROUP}/${found.collection}/${rkey}`;
					return Response.json({ uri, cid: await recordCid(found.value), value: found.value });
				}
				case 'com.atproto.space.putRecord': {
					const space = spaceAt(body.space);
					if (!space) return fail(400, 'InvalidRequest');
					space.events.set(rkey, body.record as Body);
					return Response.json({ uri: `${body.space}/${GROUP}/${EVENT}/${rkey}`, cid: 'cid' });
				}
				case 'com.atproto.space.deleteRecord':
					spaceAt(body.space)?.events.delete(rkey);
					return Response.json({});
				case 'com.atproto.repo.getRecord': {
					const value = state.publicRepo.get(rkey);
					return value
						? Response.json({ uri: `at://${GROUP}/${EVENT}/${rkey}`, cid: 'c', value })
						: fail(400, 'RecordNotFound');
				}
				case 'com.atproto.repo.putRecord':
					state.publicRepo.set(rkey, body.record as Body);
					return Response.json({ uri: `at://${GROUP}/${EVENT}/${rkey}`, cid: 'c' });
				default:
					return fail(400, 'InvalidRequest');
			}
		};

	/** The host's side of a credential, and the reads made with it at the group's host or a
	 *  member's PDS. */
	async function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		const url = new URL(String(input));
		if (url.pathname.endsWith('authorizeSpaceSync')) {
			const { delegationToken, space } = JSON.parse(String(init?.body)) as Body;
			const who = String(delegationToken).replace('delegation:', '');
			if (space !== MEMBERS && !spaceAt(space)) return fail(400, 'SpaceNotFound');
			if (!mayRead(who, space)) return fail(403, 'NotAuthorized');
			return Response.json({ credential: `credential:${who}` });
		}
		const q = url.searchParams;
		// The writers the authority tracks in the calendar: the group, and each member with an
		// answer there.
		if (url.pathname.endsWith('listWriters')) {
			const refused = state.refuse.get('com.atproto.space.listWriters');
			if (refused) return refused.clone();
			if (!spaceAt(q.get('space'))) return fail(400, 'SpaceNotFound');
			const members = new Set([...state.rsvps.keys()].map((key) => key.split('/')[0]));
			const repos = [GROUP, ...members].map((repo) => ({
				$type: 'com.atproto.space.defs#repoWrite',
				repo
			}));
			return Response.json({ repos, cursor: null });
		}
		if (url.pathname.endsWith('listRecords')) {
			const repo = q.get('repo')!;
			// A member's own RSVPs, in their repo there.
			if (repo !== GROUP && q.get('collection') === RSVP) {
				if (!spaceAt(q.get('space'))) return fail(400, 'InvalidRequest');
				const records = [...state.rsvps]
					.filter(([key]) => key.startsWith(`${repo}/`))
					.map(([key, value]) => ({ collection: RSVP, rkey: key.slice(repo.length + 1), value }));
				return Response.json({ records: await listed(records), cursor: null });
			}
			// The group's own, of the collection asked for, as a host filters them.
			const records = (repo === GROUP ? (groupRecords(q.get('space')) ?? []) : []).filter(
				(record) => record.collection === q.get('collection')
			);
			return Response.json({ records: await listed(records), cursor: null });
		}
		if (url.pathname.endsWith('getRecord')) {
			const repo = q.get('repo')!;
			const rkey = q.get('rkey')!;
			const value =
				repo === GROUP
					? groupRecords(q.get('space'))?.find(
							(record) => record.collection === q.get('collection') && record.rkey === rkey
						)?.value
					: q.get('collection') === RSVP
						? state.rsvps.get(`${repo}/${rkey}`)
						: undefined;
			if (!value) return fail(400, 'RecordNotFound');
			const uri = `${q.get('space')}/${repo}/${q.get('collection')}/${rkey}`;
			const answered = await kem.recordAnswer(new Headers(init?.headers), { uri, cid: 'c', value });
			return Response.json({ uri, cid: answered.cid, value }, { headers: answered.headers });
		}
		return fail(404, 'NotFound');
	}

	/** A calendar space another app made the group under `policy`, at `skey`, and listed in its
	 *  index at `createdAt`. */
	function anotherAppsCalendar(skey: string, policy: Body, createdAt = '2026-10-01T00:00:00.000Z') {
		const uri = calendarAt(skey);
		const space = { policy, events: new Map(), others: new Map() };
		if (uri === CALENDAR) state.policy = policy;
		else state.spaces.set(uri, space);
		state.index.push({ space: uri, createdAt });
		return uri === CALENDAR ? spaceAt(uri)! : space;
	}

	return {
		state,
		anotherAppsCalendar,
		groupHandle: pds('group'),
		personHandle: (did: string) => pds(did),
		/** The group's session as a link's writes have it, at the host it was approved at. */
		writer: (handle: XrpcHandle = pds('group')) => ({ did: GROUP, handle, origin: HOST }),
		fetch
	};
}

/** The calendar space's policy as the host keeps it once turned on: admins post its events as the
 *  group, and members read it. */
export const READY_POLICY = {
	$type: 'org.atgrp.policy',
	publicRead: false,
	grants: [
		{
			role: 'admin',
			permissions: [`space:community.lexicon.calendar.collection?collection=${EVENT}`]
		},
		{ role: 'member', read: true }
	]
};

export const event = (name: string, startsAt = '2099-01-01T18:00:00.000Z') => ({
	$type: EVENT,
	name,
	createdAt: '2026-11-01T00:00:00.000Z',
	startsAt
});
