import { lexToJson } from '@atproto/lex-json';
import type { Did } from '@atcute/lexicons';
import { createActorResolver, createDidDocumentResolver } from '@svelte-atproto/oauth/network';
import {
	authorizeSpaceSync,
	getVerifiedSpaceRecord,
	getSpaceBlob,
	listWriters,
	SpaceProtocolError,
	type SpaceCredentialTransport
} from '@atmo-dev/contrail-spaces';
import {
	GroupsError,
	isGroupsError,
	originRefusal,
	DEFAULT_ANSWER_LIMIT_BYTES,
	type RefusalReason
} from '@atmo-dev/groups';
import { parseSpaceUri } from '@atmo-dev/groups/ids';
import {
	createSpaceReader,
	Transport,
	type ListQuery,
	type ListResult,
	type SpaceRecord
} from '@atmo-dev/groups/space';
import { atprotoNetwork } from '#lib/atproto/network.js';
import { fetchOtherServer, TIME_LIMIT_MS, timeLimitedNetwork } from './other-servers';
import { xrpc, XrpcError, readUpTo, type XrpcHandle } from './xrpc';

export type { SpaceRecord };
export interface SpaceHolder {
	handle: XrpcHandle;
}
export interface SpaceHosts {
	repoHost(did: string): Promise<string>;
	kemKey(did: string, fresh?: boolean): Promise<string>;
}
export interface SpaceWriter {
	did: string;
	/** A repo whose last record was deleted: the authority may still list it. */
	empty: boolean;
}
export type SpaceReader = ReturnType<typeof credentialSpaceReader>;
/** The set hash of a repo with no records: SHA-256 of an all-zero LtHash state (2048 bytes). */
const EMPTY_REPO_HASH = 'e5a00aa9991ac8a5ee3109844d84a55583bd20572ad3ffcd42792f3c36b183ad';
const isEmptyRepo = (data: unknown) =>
	data instanceof Uint8Array &&
	Array.from(data, (byte) => byte.toString(16).padStart(2, '0')).join('') === EMPTY_REPO_HASH;

const GET_DELEGATION_TOKEN = 'com.atproto.space.getDelegationToken';
export const AUTHORIZE_SPACE_SYNC = 'com.atproto.space.authorizeSpaceSync';

function failure(e: unknown, nsid: string): never {
	if (isGroupsError(e)) throw e;
	const code = e instanceof SpaceProtocolError ? e.code : e instanceof XrpcError ? e.error : null;
	const status = e instanceof SpaceProtocolError || e instanceof XrpcError ? e.status : 0;
	const own = nsid === GET_DELEGATION_TOKEN;
	const details = {
		nsid,
		status,
		error: code ?? undefined,
		source: own ? ('own-server' as const) : ('host' as const)
	};
	const reasons: Record<string, RefusalReason> = {
		SpaceNotFound: 'space-not-found',
		SpaceDeleted: 'space-deleted',
		RepoDeactivated: 'deactivated',
		AccountNotAuthorized: 'no-permission',
		AppNotAuthorized: 'app-not-authorized',
		NotAuthorized: 'no-permission',
		Forbidden: 'no-permission',
		ScopeMissing: 'no-permission',
		ScopeMissingError: 'no-permission'
	};
	if (status >= 400 && status < 500 && code) {
		if (code === 'BlobTooLarge')
			throw new GroupsError('too-large', 'Picture exceeds limit', details);
		const reason = Object.hasOwn(reasons, code) ? reasons[code] : undefined;
		if (reason)
			throw new GroupsError(
				own && reason === 'no-permission' ? 'reauthorize' : 'refused',
				'Space access refused',
				{ ...details, reason }
			);
		if (own && ['InvalidToken', 'ExpiredToken', 'invalid_token'].includes(code))
			throw new GroupsError('reauthorize', 'Session expired', details);
	}
	throw new GroupsError('unavailable', 'Space request failed', details);
}

// For `list` alone: Contrail Spaces has no listing read with a credential. Every request goes only
// where it was addressed, never on to a redirect, within the time limit.
const listingTransport = new Transport({
	// Taken out first: a built Worker throws "Illegal invocation" if the runtime's fetch runs as a
	// method of the network.
	fetch: (input, init) => {
		const { fetch: send } = atprotoNetwork();
		return send(input, init);
	},
	timeoutMs: TIME_LIMIT_MS
});

// Keep credentials local to one request. Contrail signs each read for its exact
// audience and verifies the record MAC and CID or the blob CID.
export function credentialSpaceReader(
	holder: SpaceHolder | null,
	hosts: SpaceHosts = didSpaceHosts
) {
	const credentials = new Map<string, Promise<SpaceCredentialTransport>>();
	async function host(did: string) {
		const address = await hosts.repoHost(did);
		const url = new URL(address);
		if (!timeLimitedNetwork().isolated && originRefusal(url))
			throw new GroupsError('not-a-group-host', 'Invalid Space host');
		return url.origin;
	}
	const send: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		const response = await fetchOtherServer(url, {
			method: request.method,
			headers: request.headers,
			...(request.body ? { body: await request.text() } : {})
		});
		if (url.pathname.endsWith('.getBlob') && response.ok) return response;
		const body = await readUpTo(response, DEFAULT_ANSWER_LIMIT_BYTES);
		if (!body) throw new GroupsError('too-large', 'Space response exceeds limit');
		return new Response(body, { status: response.status, headers: response.headers });
	};
	async function authorize(space: string, authority: string) {
		let delegationToken: string | undefined;
		if (holder) {
			const answer = await xrpc(
				(path, init) =>
					holder.handle(path, {
						...init,
						redirect: 'manual',
						signal: AbortSignal.timeout(TIME_LIMIT_MS)
					}),
				GET_DELEGATION_TOKEN,
				{ query: { space } },
				{ maxBytes: DEFAULT_ANSWER_LIMIT_BYTES }
			).catch((e) => failure(e, GET_DELEGATION_TOKEN));
			if (typeof answer.token !== 'string' || !answer.token)
				throw new GroupsError('unavailable', 'Missing delegation');
			delegationToken = answer.token;
		}
		return authorizeSpaceSync({
			spaceUri: space,
			authorityPds: await host(authority),
			delegationToken,
			fetch: send
		}).catch((e) => failure(e, AUTHORIZE_SPACE_SYNC));
	}
	function authorityOf(space: string) {
		const parsed = parseSpaceUri(space);
		if (!parsed) throw new GroupsError('unavailable', 'Invalid Space');
		return parsed.authority;
	}
	function credential(space: string) {
		let found = credentials.get(space);
		if (!found) {
			found = authorize(space, authorityOf(space));
			credentials.set(space, found);
		}
		return found;
	}
	return {
		async get(input: {
			space: string;
			repo: string;
			collection: string;
			rkey: string;
		}): Promise<SpaceRecord | null> {
			const transport = await credential(input.space);
			const origin = await host(input.repo);
			const key = await hosts.kemKey(input.repo);
			const read = (kemDidKey: string) =>
				getVerifiedSpaceRecord(transport, origin, input, { kemDidKey });
			try {
				const row = await read(key).catch(async (e) => {
					if (e instanceof SpaceProtocolError) throw e;
					const fresh = await hosts.kemKey(input.repo, true);
					if (fresh === key) throw e;
					return read(fresh);
				});
				// The app reads JSON blob links, while verification returns Lex values.
				return row
					? {
							...row,
							value: lexToJson(row.value) as Record<string, unknown>,
							collection: input.collection,
							rkey: input.rkey
						}
					: null;
			} catch (e) {
				return failure(e, 'com.atproto.space.getRecord');
			}
		},
		/** A repo's records in the space, each checked against its CID, as `@atmo-dev/groups/space`
		 *  lists them with a credential of its own. A listing carries no MAC. */
		list(query: ListQuery): Promise<ListResult> {
			return createSpaceReader(listingTransport, holder, hosts).list(query);
		},
		async blob(input: { space: string; repo: string; cid: string }, maxBytes: number) {
			const transport = await credential(input.space);
			const bytes = await getSpaceBlob(transport, await host(input.repo), {
				...input,
				maxBytes
			}).catch((e) => failure(e, 'com.atproto.space.getBlob'));
			return bytes && new Uint8Array(bytes);
		},
		async writers(space: string): Promise<SpaceWriter[]> {
			const transport = await credential(space);
			const origin = await host(authorityOf(space));
			const writers = new Map<string, SpaceWriter>();
			let cursor: string | undefined;
			for (let page = 0; page < 10; page++) {
				const result = await listWriters(transport, origin, { space, limit: 100, cursor }).catch(
					(e) => failure(e, 'com.atproto.space.listWriters')
				);
				for (const row of result.repos) {
					if (typeof row.repo !== 'string' || !row.repo.startsWith('did:'))
						throw new GroupsError('unavailable', 'Invalid writer');
					if (row.$type === 'com.atproto.space.defs#repoRemoved') writers.delete(row.repo);
					else if (row.$type === 'com.atproto.space.defs#repoWrite')
						writers.set(row.repo, { did: row.repo, empty: isEmptyRepo(row.data) });
					else throw new GroupsError('unavailable', 'Unknown writer entry');
				}
				if (!result.cursor) return [...writers.values()];
				if (typeof result.cursor !== 'string' || cursor === result.cursor)
					throw new GroupsError('unavailable', 'Invalid writer cursor');
				cursor = result.cursor;
			}
			throw new GroupsError('unavailable', 'Too many writer pages');
		}
	};
}
/** An answer, not an outage: the holder's PDS would not delegate the space, or its authority would
 *  not give them a credential for it. A PDS answers `SpaceNotFound` for an account it refuses, so
 *  as not to say whether the space exists: a reason to hide the space, never to act on it. A
 *  deleted space has nothing to read. */
export function isSpaceAccessDenied(e: unknown): boolean {
	if (!isGroupsError(e) || (e.nsid !== GET_DELEGATION_TOKEN && e.nsid !== AUTHORIZE_SPACE_SYNC)) {
		return false;
	}
	if (e.kind === 'reauthorize') return e.reason === 'no-permission';
	return (
		e.kind === 'refused' &&
		(e.reason === 'no-permission' ||
			e.reason === 'app-not-authorized' ||
			e.reason === 'space-not-found' ||
			e.reason === 'space-deleted')
	);
}

const RESOLVED_TTL_MS = 10 * 60 * 1000;
let actorResolver: ReturnType<typeof createActorResolver> | undefined;
let didResolver: ReturnType<typeof createDidDocumentResolver> | undefined;
const resolveDid = (did: string) =>
	(didResolver ??= createDidDocumentResolver({ network: timeLimitedNetwork() })).resolve(
		did as Did<'plc'> | Did<'web'>
	);
const identities = new Map<string, { value: SpaceIdentity; at: number }>();
const resolved = new Map<string, { value: string; at: number }>();

export function clearSpaceLookups() {
	identities.clear();
	resolved.clear();
}

interface SpaceIdentity {
	pds: string;
	/** `handle.invalid` unless the handle points back at the DID. */
	handle: string;
}

export async function spaceIdentity(did: string): Promise<SpaceIdentity> {
	const hit = identities.get(did);
	if (hit && Date.now() - hit.at < RESOLVED_TTL_MS) return hit.value;

	actorResolver ??= createActorResolver({ network: timeLimitedNetwork() });
	const { pds, handle } = await actorResolver.resolve(did as Did<'plc'> | Did<'web'>);
	const value = { pds, handle };
	identities.set(did, { value, at: Date.now() });
	return value;
}

async function kemKey(did: string, fresh = false): Promise<string> {
	const cacheKey = `${did}|#atproto_kem`;
	const hit = resolved.get(cacheKey);
	if (!fresh && hit && Date.now() - hit.at < RESOLVED_TTL_MS) return hit.value;

	const doc = await resolveDid(did);
	const method = doc.verificationMethod?.find(
		(m) => m.id === '#atproto_kem' || m.id === `${doc.id}#atproto_kem`
	);
	const multibase = method && 'publicKeyMultibase' in method ? method.publicKeyMultibase : null;
	if (typeof multibase !== 'string') throw new Error(`${did} names no #atproto_kem key`);
	const key = `did:key:${multibase}`;
	resolved.set(cacheKey, { value: key, at: Date.now() });
	return key;
}

/** Each repo at the PDS its DID document names, and its key from the same document, each kept ten
 *  minutes in this isolate (a MAC that does not verify reads the key anew). */
export const didSpaceHosts: SpaceHosts = {
	repoHost: async (did) => (await spaceIdentity(did)).pds,
	kemKey
};
