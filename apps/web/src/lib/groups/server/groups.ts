// This site's one instance of @atmo-dev/groups, which does the protocol work for Atmosphere Groups:
// finding a group's host and checking it, a person's own acts there, and reads of group spaces.
// What stays here is the site's own: which hosts are asked at all, the network it sends on, and
// the lookups it shares with the OAuth library.
import { env } from 'cloudflare:workers';
import type { Did, Handle } from '@atcute/lexicons';
import {
	createGroups,
	originRefusal,
	type DidDocument,
	type Groups,
	type IdentityResolver
} from '@atmo-dev/groups';
import {
	createDidDocumentResolver,
	createHandleResolver,
	type AtprotoNetwork
} from '@svelte-atproto/oauth/network';
import { atprotoNetwork } from '#lib/atproto/network.js';
import { timeLimitedNetwork } from '#lib/spaces/server/other-servers.js';
import { groupHostUrl } from './enabled';
import { ttlCache } from './limits';

/** GROUP_HOSTS_BLOCKED: origins, split by commas or white space; a bare name is its https origin.
 *  An entry that is not an address is skipped. */
function blockedOrigins(): Set<string> {
	const blocked = new Set<string>();
	for (const entry of (env.GROUP_HOSTS_BLOCKED ?? '').split(/[\s,]+/)) {
		if (!entry) continue;
		try {
			blocked.add(
				new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(entry) ? entry : `https://${entry}`).origin
			);
		} catch {
			// Not an address: nothing to block.
		}
	}
	return blocked;
}

/** Whether `address` is at an origin GROUP_HOSTS_BLOCKED lists. */
export function hostBlocked(address: string | null | undefined): boolean {
	try {
		return blockedOrigins().has(new URL(address ?? '').origin);
	} catch {
		return false;
	}
}

/** Whether a did:web is at a name that could be a public server's: no IP address, no localhost,
 *  no name without a dot. Its port is its own. */
function publicDidWeb(did: string): boolean {
	try {
		const host = decodeURIComponent(did.slice('did:web:'.length).split(':')[0]);
		return originRefusal(new URL(`https://${new URL(`https://${host}`).hostname}`)) === null;
	} catch {
		return false;
	}
}

/** The time-limited network, sending nothing to an address not at a public name (an IP address,
 *  localhost, a name without a dot), except on an isolated network, which names its own origins.
 *  For the identity lookups an anonymous visitor can start by naming a group: a did:web's
 *  document and a handle's `.well-known` answer are at whatever name the actor gives. */
export function publicNamesNetwork(): AtprotoNetwork {
	const network = timeLimitedNetwork();
	if (network.isolated) return network;
	const { fetch: send } = network;
	return {
		...network,
		fetch: (input, init) => {
			const address = input instanceof Request ? input.url : String(input);
			let refusal: string | null;
			try {
				refusal = originRefusal(new URL(`https://${new URL(address).hostname}`));
			} catch {
				refusal = 'not an address';
			}
			if (refusal !== null) {
				return Promise.reject(new Error(`${address} is not looked up: ${refusal}`));
			}
			return send(input, init);
		}
	};
}

/** DIDs and handles looked up as the rest of the site looks them up: on this deployment's network,
 *  each request within its time limit. A server can name any DID as its own, so a did:web is
 *  looked up only at a public name, except on an isolated network, which names its own origins. */
function identity(): IdentityResolver {
	// Each made when first needed: a handle's lookup needs services a DID's does not.
	let documents: ReturnType<typeof createDidDocumentResolver> | undefined;
	let handles: ReturnType<typeof createHandleResolver> | undefined;
	return {
		resolveDid: async (did, options) => {
			const network = timeLimitedNetwork();
			if (did.startsWith('did:web:') && !network.isolated && !publicDidWeb(did)) {
				throw new Error('a did:web that is not at a public name is not looked up');
			}
			documents ??= createDidDocumentResolver({ network });
			const document = await documents.resolve(did as Did<'plc'> | Did<'web'>, {
				noCache: options?.fresh
			});
			return document as unknown as DidDocument;
		},
		resolveHandle: async (handle) => {
			handles ??= createHandleResolver({ network: publicNamesNetwork() });
			return handles.resolve(handle as Handle);
		}
	};
}

/** The groups read of a host's own list of a person's groups (`getGroups`), at most. */
export const ACTOR_GROUPS_MAX = 500;

let made: { trusted: string | null; groups: Groups } | undefined;

/** One instance for the isolate, so the hosts it has checked are kept between requests; made again
 *  only when GROUP_HOST_URL names another host. The host that setting names is taken as the
 *  deployment named it, a local one included; every other host must be https at a public name.
 *  GROUP_HOSTS_BLOCKED is read at each call, so it applies to the named host too. */
export function groups(): Groups {
	const trusted = groupHostUrl()?.origin ?? null;
	if (!made || made.trusted !== trusted) {
		made = {
			trusted,
			groups: createGroups({
				// Taken out first: a built Worker throws "Illegal invocation" if the runtime's fetch
				// runs as a method of the network.
				fetch: (input, init) => {
					const { fetch: send } = atprotoNetwork();
					return send(input, init);
				},
				identity: identity(),
				allowOrigin: (origin) => !blockedOrigins().has(origin.origin),
				trustedOrigins: trusted ? [trusted] : []
			})
		};
	}
	return made.groups;
}

/** On sign-out: the service auth tokens the instance keeps for `did` (5 minutes each, so a page's
 *  host calls ask their server once per method) are forgotten, in this isolate. Another isolate
 *  keeps its own until they lapse. Nothing is made when there is no instance yet. */
export function forgetPersonTokens(did: string): void {
	made?.groups.forgetPerson(did);
}

/** Group hosts, by origin, that answered they have no listing of a space's records
 *  (`org.atgrp.internal.listSpaceRecords`, this group host's own method, not the spec's): for ten
 *  minutes in this isolate they are not asked for one again, and each member's repo is read. */
export const hostsWithoutListing = ttlCache<true>(10 * 60 * 1000, 64);

/** For tests, which change hosts and settings between them. */
export function forgetGroups(): void {
	made = undefined;
	hostsWithoutListing.clear();
}
