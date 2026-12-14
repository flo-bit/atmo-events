// A group's calendar space at its group host, for tests, at the HTTP level, so the reads and writes
// @atmo-dev/groups makes are the ones checked: the group's session, which reads and writes its own
// records as the group; a member's session at their own PDS, which signs their delegations and
// writes their own records; and the host's credential and the reads made with it, which a test
// routes its network through. The host gives a credential only to a holder the test lets read,
// and answers its own listing of the calendar (`org.atgrp.internal.listSpaceRecords`) only to one.
import { recordCid } from '@atmo-dev/groups/space';
import { fakeKemHost } from '#lib/spaces/server/__fixtures__/space-mac-host.js';
import { GROUP_META_READ_SCOPE, MEMBERS_ONLY_SCOPES } from '../../scopes';
import type { XrpcHandle } from '../xrpc';

export const GROUP = 'did:plc:group';
/** The group's host, where its repo is, and the origin a link to it was approved at. */
export const HOST = 'https://host.example';
/** The host's own DID, which its listing's service auth is for. */
export const HOST_DID = 'did:web:host.example';
/** A sign-in that holds the host's listing of a calendar, beside whatever else. */
export const LISTING_SCOPE = 'atproto rpc:org.atgrp.internal.listSpaceRecords?aud=*';
const LISTING = 'org.atgrp.internal.listSpaceRecords';
/** Every member's own PDS. */
export const MEMBER_PDS = 'https://pds.example';
/** The group at its host, as a page pins it. */
export const PINNED = { did: GROUP, origin: HOST };
/** A well-formed CID, as an answer's subject names the event's: valid answers need one. */
export const ANSWER_CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm';
/** The group's calendar space, `self`. */
export const CALENDAR = `at:space/${GROUP}/community.lexicon.calendar.collection/self`;
const MEMBERS = `at:space/${GROUP}/org.atgrp.members/self`;
const EVENT = 'community.lexicon.calendar.event';
const RSVP = 'community.lexicon.calendar.rsvp';
const MEMBERSHIP = 'org.atgrp.membership';
const POLICY = 'com.atproto.space.policy';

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
				serviceEndpoint: did === GROUP || did === HOST_DID ? HOST : MEMBER_PDS
			},
			...(did === HOST_DID
				? [{ id: '#atgrp', type: 'AtprotoGroupHost', serviceEndpoint: HOST }]
				: [])
		]
	};
}

type Body = Record<string, unknown>;
const fail = (status: number, error: string) => Response.json({ error }, { status });

/** The scope a group host grants a session as the group, from what this site asks for: its
 *  `authority=self` made the group's DID, as the host makes it. */
const grantedAsGroup = (asked: string) => asked.replaceAll('authority=self', `authority=${GROUP}`);

/** As the group host reads a session's scope for a space (`at:space/<did>/<type>/<skey>`): a
 *  `space:` scope of its type or any, for its authority (none is the group's own) or any, at its
 *  key or any (none is any), granting `action`, every one when it names none. A read is never
 *  limited by the collections a scope names. `manage` asks for that instead of an action. */
function scopeHolds(scope: string, space: string, want: { action?: string; manage?: string }) {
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
		/** Members' own events in the space, as atmo.garden writes them, by `<did>/<rkey>`. */
		memberEvents: new Map<string, Body>(),
		/** Writers the authority lists beyond those with records here, in this order, first. */
		moreWriters: [] as string[],
		/** Repos the authority does not list as writers, whatever they hold. */
		offWriters: new Set<string>(),
		/** The group's other records in the space, as another app may write them. */
		others: new Map<string, { collection: string; value: Body }>(),
		/** Each member's roles, from their `org.atgrp.membership` record there, by DID. */
		memberships: new Map<string, string[]>(),
		/** The scope the host granted the group's session: by default the space scopes this site
		 *  asks a group's session for (../link-client.ts), as an admin's approval keeps them. The
		 *  host reads the session no space its scope does not read, nor that space's policy, and
		 *  makes no space it does not manage. */
		groupScope: grantedAsGroup([GROUP_META_READ_SCOPE, ...MEMBERS_ONLY_SCOPES].join(' ')),
		/** Who the host lets read the members space, where the memberships are, as their roles read
		 *  it, by DID. No group session is granted it. */
		membersSpaceReaders: new Set<string>(),
		/** Who the host lets read a calendar space: `group`, or a person's DID. */
		readers: new Set<string>(),
		/** Whether the host has its listing of a space's records; an older host answers 501. */
		listing: true,
		/** People whose own server will not vouch for the listing: a sign-in granted before it
		 *  was asked for, whatever scope the session says it holds. */
		noListingAuth: new Set<string>(),
		/** How the listing's last page names no further one: with no `cursor`, or a null one. */
		lastCursor: 'absent' as 'absent' | 'null',
		/** Every call made as the group or a person, as `[who, nsid, body or query]`. */
		sent: [] as [string, string, Body][],
		/** What a person's own server answers for page `n` (from 0) of a listing of their own
		 *  records, given the page it would send: that page, another, or any answer. */
		ownPage: null as ((n: number, page: Body) => Body | Response) | null,
		/** What the next call as the group or a person answers instead, by method. */
		refuse: new Map<string, Response>()
	};

	/** Whether `uri` is the calendar space, while there is one. */
	const spaceAt = (uri: unknown) => uri === CALENDAR && state.policy !== null;

	/** The group's own records in `space`: the memberships in its members space; its
	 *  events and other records in the calendar space, and the policy the host publishes there. */
	const groupRecords = (space: unknown): Listed[] | null => {
		if (space === MEMBERS) {
			return [...state.memberships].map(([did, roles]) => ({
				collection: MEMBERSHIP,
				rkey: did,
				value: { $type: MEMBERSHIP, roles, createdAt: '2026-10-01T00:00:00.000Z' }
			}));
		}
		if (!spaceAt(space)) return null;
		return [
			...[...state.events].map(([rkey, value]) => ({ collection: EVENT, rkey, value })),
			...[...state.others].map(([rkey, other]) => ({ rkey, ...other })),
			{ collection: POLICY, rkey: 'self', value: { $type: POLICY, policy: state.policy } }
		];
	};

	/** Whether the host lets `who` read `space`, as their roles do. */
	const mayRead = (who: string, space: unknown) =>
		(space === MEMBERS ? state.membersSpaceReaders : state.readers).has(who);

	const listed = async (records: Listed[]) =>
		Promise.all(records.map(async (record) => ({ ...record, cid: await recordCid(record.value) })));

	/** A repo's records of a collection in the calendar as the reference PDS lists them (bluesky PDS
	 *  0.4.600, `com.atproto.space.listRecords`): by address, last first, `limit` at a time, from
	 *  after `cursor`; a full page names the next by its last record's address, so a listing that
	 *  fills its last page ends with an empty one. */
	const page = async (
		repo: string,
		kept: Map<string, Body>,
		collection: string,
		query: { limit?: unknown; cursor?: unknown }
	): Promise<Body> => {
		const uri = (rkey: string) => `${CALENDAR}/${repo}/${collection}/${rkey}`;
		const all = [...kept]
			.filter(([at]) => at.startsWith(`${repo}/`))
			.map(([at, value]) => ({ collection, rkey: at.slice(repo.length + 1), value }))
			.sort((a, b) => (a.rkey < b.rkey ? 1 : a.rkey > b.rkey ? -1 : 0));
		const after = query.cursor ? String(query.cursor) : null;
		const limit = Math.min(Number(query.limit ?? 50), 1000);
		const shown = all.filter((record) => !after || uri(record.rkey) < after).slice(0, limit);
		return {
			records: await listed(shown),
			...(shown.length === limit ? { cursor: uri(shown.at(-1)!.rkey) } : {})
		};
	};
	/** The page of the listing of their own records each person was last sent, from 0. */
	const ownPages = new Map<string, number>();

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
			if (nsid === 'com.atproto.server.getServiceAuth') {
				if (who === 'group' || state.noListingAuth.has(who)) return fail(403, 'ScopeMissingError');
				return Response.json({ token: `service:${who}:${body.lxm}` });
			}
			const rkey = String(body.rkey ?? '');
			if (who !== 'group') {
				const key = `${who}/${rkey}`;
				if (body.space !== CALENDAR || body.repo !== who) return fail(400, 'InvalidRequest');
				const kept = body.collection === EVENT ? state.memberEvents : state.rsvps;
				// Their own records there, read and deleted with their own session, which asks the
				// host nothing: their repo stays theirs once they are out, or the calendar is gone.
				// A real PDS does so too, as seen live on 2026-12-14 (bluesky PDS 0.4.600, group host
				// 0.15.0, in the groups walk on a local snowglobe network): with the member taken out
				// of the group, with the calendar deleted, and with the group deleted, the host refused
				// them the calendar (SpaceNotFound, SpaceDeleted) while their own PDS still listed
				// their records there and deleted them.
				if (nsid === 'com.atproto.space.listRecords') {
					const n = body.cursor ? (ownPages.get(who) ?? 0) + 1 : 0;
					ownPages.set(who, n);
					const honest = await page(who, kept, String(body.collection), body);
					const answer = state.ownPage ? state.ownPage(n, honest) : honest;
					return answer instanceof Response ? answer : Response.json(answer);
				}
				if (nsid === 'com.atproto.space.getRecord') {
					const value = kept.get(key);
					if (!value) return fail(400, 'RecordNotFound');
					const uri = `${body.space}/${who}/${body.collection}/${rkey}`;
					return Response.json({ uri, cid: await recordCid(value), value });
				}
				if (nsid === 'com.atproto.space.deleteRecord') {
					kept.delete(key);
					return Response.json({});
				}
				if (!spaceAt(body.space)) return fail(400, 'InvalidRequest');
				if (nsid === 'com.atproto.space.createRecord' && kept.has(key))
					return fail(400, 'RecordAlreadyExists');
				if (nsid === 'com.atproto.space.putRecord' || nsid === 'com.atproto.space.createRecord') {
					kept.set(key, body.record as Body);
					const uri = `${body.space}/${who}/${body.collection}/${rkey}`;
					return Response.json({ uri, cid: await recordCid(body.record) });
				}
				return Response.json({});
			}
			switch (nsid) {
				case 'com.atproto.space.getSpace': {
					if (!spaceAt(body.space)) return fail(400, 'SpaceNotFound');
					if (!scopeHolds(state.groupScope, CALENDAR, { action: 'read_self' }))
						return fail(403, 'ScopeMissing');
					return Response.json({ space: body.space, policy: state.policy });
				}
				case 'com.atproto.space.createSpace': {
					const uri = `at:space/${GROUP}/${body.spaceType}/${body.skey}`;
					if (uri !== CALENDAR) return fail(400, 'InvalidRequest');
					if (!scopeHolds(state.groupScope, uri, { manage: 'create' }))
						return fail(403, 'ScopeMissing');
					if (spaceAt(uri)) return fail(400, 'SpaceAlreadyExists');
					state.policy = body.policy as Body;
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
					if (!spaceAt(body.space)) return fail(400, 'InvalidRequest');
					state.events.set(rkey, body.record as Body);
					return Response.json({ uri: `${body.space}/${GROUP}/${EVENT}/${rkey}`, cid: 'cid' });
				}
				case 'com.atproto.space.deleteRecord':
					if (spaceAt(body.space)) state.events.delete(rkey);
					return Response.json({});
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
		if (url.pathname.endsWith('describeServer')) return Response.json({ did: HOST_DID });
		// The host's own listing of a space from its index: every writer's records, newest first, a
		// page at a time, to someone signed in whom the space's policy lets read it.
		if (url.pathname.endsWith(LISTING)) {
			if (!state.listing) return fail(501, 'MethodNotImplemented');
			const token = new Headers(init?.headers).get('authorization') ?? '';
			const [, who, lxm] = /^Bearer service:(.+):([^:]+)$/.exec(token) ?? [];
			if (!who || lxm !== LISTING) return fail(401, 'AuthMissing');
			const space = q.get('space');
			if (q.get('group') !== GROUP || !spaceAt(space)) return fail(400, 'NotFound');
			// By the caller's roles in the group, as the calendar's policy grants them read; someone
			// the test gave no membership, by the readers it names.
			const roles = state.memberships.get(who);
			const grants = ((state.policy as Body | null)?.grants ?? []) as Body[];
			const reads = roles
				? roles.some((role) => grants.some((grant) => grant.role === role && grant.read === true))
				: mayRead(who, space);
			if (!reads) return fail(401, 'NotAuthorized');
			const of = (kept: Map<string, Body>, collection: string) =>
				[...kept].map(([key, value]) => {
					const [repo, rkey] = key.split('/');
					return { repo, collection, rkey, value };
				});
			const path = q.get('field')?.split('.');
			const all = [
				...(groupRecords(space) ?? []).map((record) => ({ repo: GROUP, ...record })),
				...of(state.memberEvents, EVENT),
				...of(state.rsvps, RSVP)
			]
				// A writer the space no longer lets write is not indexed.
				.filter((record) => !state.offWriters.has(record.repo))
				.filter((record) => !q.get('collection') || record.collection === q.get('collection'))
				.filter(
					(record) =>
						!path ||
						path.reduce<unknown>((at, key) => (at as Body | undefined)?.[key], record.value) ===
							q.get('equals')
				)
				.reverse();
			const limit = Number(q.get('limit') ?? 50);
			const from = Number(q.get('cursor') ?? 0);
			const shown = all.slice(from, from + limit);
			const records = await Promise.all(
				shown.map(async ({ repo, collection, rkey, value }) => ({
					uri: `${space}/${repo}/${collection}/${rkey}`,
					cid: await recordCid(value),
					repo,
					value,
					createdAt: '2026-11-01T00:00:00.000Z'
				}))
			);
			// A full page names a further one, even when nothing is left for it.
			if (shown.length === limit) return Response.json({ records, cursor: String(from + limit) });
			return Response.json(state.lastCursor === 'null' ? { records, cursor: null } : { records });
		}
		// The writers the authority tracks in the calendar: the group, and each member with an
		// answer or an event there.
		if (url.pathname.endsWith('listWriters')) {
			const refused = state.refuse.get('com.atproto.space.listWriters');
			if (refused) return refused.clone();
			if (!spaceAt(q.get('space'))) return fail(400, 'SpaceNotFound');
			const members = new Set(
				[...state.moreWriters, ...state.rsvps.keys(), ...state.memberEvents.keys()].map(
					(key) => key.split('/')[0]
				)
			);
			const repos = [GROUP, ...members]
				.filter((repo) => !state.offWriters.has(repo))
				.map((repo) => ({
					$type: 'com.atproto.space.defs#repoWrite',
					repo
				}));
			return Response.json({ repos, cursor: null });
		}
		if (url.pathname.endsWith('listRecords')) {
			const repo = q.get('repo')!;
			// A member's own RSVPs or events, in their repo there.
			const collection = q.get('collection');
			if (repo !== GROUP && (collection === RSVP || collection === EVENT)) {
				if (!spaceAt(q.get('space'))) return fail(400, 'InvalidRequest');
				const kept = collection === RSVP ? state.rsvps : state.memberEvents;
				return Response.json(
					await page(repo, kept, collection, {
						limit: q.get('limit') ?? undefined,
						cursor: q.get('cursor') ?? undefined
					})
				);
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
						: q.get('collection') === EVENT
							? state.memberEvents.get(`${repo}/${rkey}`)
							: undefined;
			if (!value) return fail(400, 'RecordNotFound');
			const uri = `${q.get('space')}/${repo}/${q.get('collection')}/${rkey}`;
			const answered = await kem.recordAnswer(new Headers(init?.headers), { uri, cid: 'c', value });
			return Response.json({ uri, cid: answered.cid, value }, { headers: answered.headers });
		}
		return fail(404, 'NotFound');
	}

	return {
		state,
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
