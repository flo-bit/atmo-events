// A group host as it describes itself (com.atproto.server.describeServer): its own DID, which a
// person's service auth for it names as the audience. Asked of each host by its origin, so any
// group host serves; but a host's DID is taken only when it is that host's own, so a host that
// names another's cannot have a person's server vouch for them to that other one. Which hosts are
// asked at all is decided first, before any request (`allowedHostOrigin`).
import { env, waitUntil } from 'cloudflare:workers';
import type { Did } from '@atcute/lexicons';
import { createDidDocumentResolver } from '@svelte-atproto/oauth/network';
import { atprotoNetwork } from '#lib/atproto/network.js';
import { fetchOtherServer, timeLimitedNetwork } from '#lib/spaces/server/other-servers.js';
import { groupHostUrl } from './enabled';
import { ANSWER_LIMIT_BYTES, answerError, readXrpc } from './xrpc';

export interface GroupHostInfo {
	origin: string;
	/** The host's own DID, checked to be its own: the audience of each service auth for it. */
	did: string;
}

const DESCRIBE_SERVER = 'com.atproto.server.describeServer';

/** A server this site asks nothing of as a group host: one `allowedHostOrigin` refuses, or one whose
 *  DID's document names no `#atgrp` service at it (an ordinary PDS). Not an outage, so a page treats it as it would a group it cannot find. */
export class NotAGroupHost extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'NotAGroupHost';
	}
}

/** The path of the page for making a group in bluesky-social/group-host's console, which that host
 *  serves at its own address. It is that host's own path: the spec names no such page. */
export const NEW_GROUP_PATH = '/new';

/** The preferred group host's own page for making a group, from GROUP_HOST_URL alone, with no
 *  call to the host; null when no host is preferred. */
export function newGroupUrl(): string | null {
	const url = groupHostUrl();
	return url ? new URL(NEW_GROUP_PATH, url.origin).href : null;
}

/** The did:web of an address: its host, with a port's colon encoded. */
export function groupHostDid(url: URL): string {
	return `did:web:${url.host.replace(':', '%3A')}`;
}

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

const IPV4 = /^\d+\.\d+\.\d+\.\d+$/;

/** Why `address` is not a group host this site asks anything of, or null when it is one. */
function hostRefusal(address: string | null | undefined): string | null {
	if (!address) return 'no address';
	let url: URL;
	try {
		url = new URL(address);
	} catch {
		return 'not an address';
	}
	if (url.username || url.password) return 'an address with credentials';
	if (blockedOrigins().has(url.origin)) return `${url.origin} is blocked here`;
	// The host the site names is taken as the deployment named it: a local one included.
	if (url.origin === groupHostUrl()?.origin) return null;
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && atprotoNetwork().isolated)) {
		return `${url.origin} is not https`;
	}
	if (url.port) return `${url.origin} is not at its default port`;
	const name = url.hostname;
	if (name.startsWith('[') || IPV4.test(name)) return `${url.origin} is an IP address`;
	if (name === 'localhost' || name.endsWith('.localhost')) return `${url.origin} is local`;
	if (!name.includes('.')) return `${url.origin} is not a public name`;
	return null;
}

/** Whether `address` is at an origin GROUP_HOSTS_BLOCKED lists. */
export function hostBlocked(address: string | null | undefined): boolean {
	try {
		return blockedOrigins().has(new URL(address ?? '').origin);
	} catch {
		return false;
	}
}

/** The origin of `address` when it may be a group host this site asks: https at its default port,
 *  or plain http on an isolated network; no credentials, IP address, localhost or name without a
 *  dot; not in GROUP_HOSTS_BLOCKED. The host GROUP_HOST_URL names is taken as named, unless
 *  blocked. Null otherwise. Checked before any call to a host, since the network's own check of an
 *  address is no firewall. */
export function allowedHostOrigin(address: string | null | undefined): string | null {
	return hostRefusal(address) === null ? new URL(address!).origin : null;
}

/** How long a host's answer is kept; a failure, for less, so a host that is down costs one wait a
 *  minute, not one per page. */
const DESCRIBED_TTL_MS = 10 * 60 * 1000;
const FAILED_TTL_MS = 60 * 1000;
/** Hosts kept at most; the one asked longest ago goes first. */
export const HOST_INFO_ORIGINS_KEPT = 64;

type Described = { until: number } & ({ info: GroupHostInfo } | { failure: Error });
const described = new Map<string, Described>();
const asking = new Map<string, Promise<GroupHostInfo>>();

function keep(origin: string, value: Described): void {
	described.delete(origin);
	described.set(origin, value);
	while (described.size > HOST_INFO_ORIGINS_KEPT) described.delete(described.keys().next().value!);
}

let didResolver: ReturnType<typeof createDidDocumentResolver> | undefined;

/** Whether `did`'s document names an `#atgrp` service at `origin`. A did:web is looked up only at
 *  an address that could itself be a host, and only did:plc and did:web are looked up at all. */
async function namesServiceAt(did: string, origin: string): Promise<boolean> {
	if (did.startsWith('did:web:')) {
		const host = decodeURIComponent(did.slice('did:web:'.length).split(':')[0]);
		if (allowedHostOrigin(`https://${host}`) === null) return false;
	} else if (!did.startsWith('did:plc:')) {
		return false;
	}
	didResolver ??= createDidDocumentResolver({ network: timeLimitedNetwork() });
	const document = await didResolver.resolve(did as Did<'plc'> | Did<'web'>).catch(() => null);
	return (document?.service ?? []).some((service) => {
		if (service.id !== '#atgrp' && service.id !== `${did}#atgrp`) return false;
		if (typeof service.serviceEndpoint !== 'string') return false;
		try {
			return new URL(service.serviceEndpoint).origin === origin;
		} catch {
			return false;
		}
	});
}

async function describe(origin: string): Promise<GroupHostInfo> {
	const answer = await readXrpc(
		await fetchOtherServer(new URL(`/xrpc/${DESCRIBE_SERVER}`, origin), { method: 'GET' }),
		{ limit: ANSWER_LIMIT_BYTES }
	);
	if (!answer.ok) throw answerError(DESCRIBE_SERVER, answer);
	const { did } = answer.data;
	if (typeof did !== 'string' || !did.startsWith('did:')) {
		throw new NotAGroupHost(`${DESCRIBE_SERVER} at ${origin} names no DID`);
	}
	const own = groupHostDid(new URL(origin));
	if (did.toLowerCase() === own.toLowerCase()) {
		// Every server names its own did:web; a group host's document also names its #atgrp
		// service. The host the site names is taken as the deployment named it.
		if (origin === groupHostUrl()?.origin || (await namesServiceAt(own, origin))) {
			return { origin, did: own };
		}
	} else if (await namesServiceAt(did, origin)) {
		return { origin, did };
	}
	const message = `${DESCRIBE_SERVER} at ${origin} names ${did}, whose document names no #atgrp service there: not a group host, nothing is asked of it`;
	console.error(`[groups] ${message}`);
	throw new NotAGroupHost(message);
}

/** The group host at `origin`, with its checked DID: the did:web of that origin or another DID,
 *  either way one whose document names an `#atgrp` service at that same origin (the host
 *  GROUP_HOST_URL names needs only its own did:web). Kept ten minutes per origin; a failure,
 *  one minute. Throws `NotAGroupHost`, with no request made, for an origin `allowedHostOrigin` does
 *  not take, and for a server whose DID's document names no group host service there; any other
 *  error when it does not answer at all. */
export async function groupHostInfo(origin: string): Promise<GroupHostInfo> {
	const refusal = hostRefusal(origin);
	if (refusal) throw new NotAGroupHost(`not asked as a group host: ${refusal}`);
	if (new URL(origin).origin !== origin) throw new NotAGroupHost(`not an origin: ${origin}`);
	const kept = described.get(origin);
	if (kept && kept.until > Date.now()) {
		if ('failure' in kept) throw kept.failure;
		return kept.info;
	}
	let pending = asking.get(origin);
	if (!pending) {
		pending = describe(origin).then(
			(info) => {
				keep(origin, { until: Date.now() + DESCRIBED_TTL_MS, info });
				return info;
			},
			(e: unknown) => {
				const failure = e instanceof Error ? e : new Error(String(e));
				keep(origin, { until: Date.now() + FAILED_TTL_MS, failure });
				throw failure;
			}
		);
		const settled = pending.finally(() => asking.delete(origin));
		settled.catch(() => {});
		asking.set(origin, pending);
	}
	return pending;
}

/** For tests, which change hosts between them. */
export function forgetGroupHostInfo(): void {
	described.clear();
	asking.clear();
}

/** How long a page waits on a host's check that is not kept, before it goes on without it. */
export const HOST_CHECK_WAIT_MS = 2_000;

/** What a page knows of a server as a group host: it passed `groupHostInfo`; it is no group host
 *  (`NotAGroupHost`); or it is not known now, for a host that failed, or did not answer in time. */
export type HostCheck = 'host' | 'not-a-host' | 'unknown';

/** `groupHostInfo` for a page, which offers acts at a host only once it passed: what is kept, or
 *  else at most HOST_CHECK_WAIT_MS of waiting. A check that takes longer goes on, so the next view
 *  has it, and a host that failed is not asked again for a minute (`groupHostInfo`). */
export async function groupHostCheck(origin: string): Promise<HostCheck> {
	const checked = groupHostInfo(origin).then(
		(): HostCheck => 'host',
		(e: unknown): HostCheck => (e instanceof NotAGroupHost ? 'not-a-host' : 'unknown')
	);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<'late'>((resolve) => {
		timer = setTimeout(() => resolve('late'), HOST_CHECK_WAIT_MS);
	});
	try {
		const check = await Promise.race([checked, late]);
		if (check !== 'late') return check;
		waitUntil(checked);
		return 'unknown';
	} finally {
		clearTimeout(timer);
	}
}
