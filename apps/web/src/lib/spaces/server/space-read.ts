// Reads records out of a space with the caller's own space credential, so the space's authority
// decides what each person sees. The credential, the signed requests, the record's MAC and CID
// checks and the paging are @atmo-dev/groups/space's, the same reader group spaces are read with;
// what is here is where each repo is, looked up as the rest of the site looks it up, and which
// failure means "not let in".
import type { Did } from '@atcute/lexicons';
import {
	AUTHORIZE_SPACE_SYNC,
	createSpaceReader,
	GET_DELEGATION_TOKEN,
	isGroupsError,
	Transport,
	type SpaceHolder,
	type SpaceHosts,
	type SpaceReader
} from '@atmo-dev/groups/space';
import { createActorResolver, createDidDocumentResolver } from '@svelte-atproto/oauth/network';
import { atprotoNetwork } from '#lib/atproto/network.js';
import { TIME_LIMIT_MS, timeLimitedNetwork } from './other-servers';

export type { SpaceHolder, SpaceHosts, SpaceReader, SpaceRecord } from '@atmo-dev/groups/space';

// Every request to a repo's host goes only where it was addressed, never on to a redirect, within
// the time limit: https at a public name and its default port, as the package asks every host.
const transport = new Transport({
	// Taken out first: a built Worker throws "Illegal invocation" if the runtime's fetch runs as a
	// method of the network.
	fetch: (input, init) => {
		const { fetch: send } = atprotoNetwork();
		return send(input, init);
	},
	timeoutMs: TIME_LIMIT_MS
});

/** A space the holder may not read throws a `GroupsError` that `isSpaceAccessDenied` takes: no
 *  access, not an outage. With no holder, it reads as anyone, so only a space anyone may read.
 *  Make one for each request, since it holds its credentials. Across requests a held one keeps
 *  reading for its remaining minutes after the authority takes someone off a list, which is too long
 *  where the list is the only thing that says who may read. */
export function credentialSpaceReader(
	holder: SpaceHolder | null,
	hosts: SpaceHosts = didSpaceHosts
): SpaceReader {
	return createSpaceReader(transport, holder, hosts);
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
