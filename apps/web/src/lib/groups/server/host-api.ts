// A group host as this site asks it. The check of a host is @atmo-dev/groups': it must describe
// itself (com.atproto.server.describeServer) with a DID that is its own, one whose document names
// an `#atgrp` service at that same origin, so a host that names another's DID cannot have a
// person's server vouch for them to that other one. Which hosts are asked at all is decided
// first, before any request (`allowedHostOrigin`). What is here is the site's own: the page for
// making a group, and how long a page waits on a check.
import { waitUntil } from 'cloudflare:workers';
import type { GroupHostInfo } from '@atmo-dev/groups';
import { groupHostUrl } from './enabled';
import { groups } from './groups';

export type { GroupHostInfo };
export { hostBlocked } from './groups';

/** The path of the page for making a group in bluesky-social/group-host's console, which that host
 *  serves at its own address. It is that host's own path: the spec names no such page. */
export const NEW_GROUP_PATH = '/new';

/** The preferred group host's own page for making a group, from GROUP_HOST_URL alone, with no
 *  call to the host; null when no host is preferred. */
export function newGroupUrl(): string | null {
	const url = groupHostUrl();
	return url ? new URL(NEW_GROUP_PATH, url.origin).href : null;
}

/** The origin of `address` when it may be a group host this site asks: https at its default port;
 *  no credentials, IP address, localhost or name without a dot; not in GROUP_HOSTS_BLOCKED. The
 *  host GROUP_HOST_URL names is taken as named, unless blocked. Null otherwise. Checked before any
 *  call to a host, since the network's own check of an address is no firewall. */
export function allowedHostOrigin(address: string | null | undefined): string | null {
	return groups().allowedOrigin(address, 'group-host');
}

/** The group host at `origin`, with its checked DID: the did:web of that origin or another DID,
 *  either way one whose document names an `#atgrp` service at that same origin (the host
 *  GROUP_HOST_URL names needs only its own did:web). Kept ten minutes per origin; a failure,
 *  one minute. Throws a `GroupsError`: `not-a-group-host`, with no request made, for an origin
 *  `allowedHostOrigin` does not take, and for a server whose DID's document names no group host
 *  service there; `unavailable` when it does not answer at all. */
export function groupHostInfo(origin: string): Promise<GroupHostInfo> {
	return groups().hostInfo(origin);
}

/** How long a page waits on a host's check that is not kept, before it goes on without it. */
export const HOST_CHECK_WAIT_MS = 2_000;

/** What a page knows of a server as a group host: it passed `groupHostInfo`; it is no group host;
 *  or it is not known now, for a host that failed, or did not answer in time. */
export type HostCheck = 'host' | 'not-a-host' | 'unknown';

/** `groupHostInfo` for a page, which offers acts at a host only once it passed: what is kept, or
 *  else at most HOST_CHECK_WAIT_MS of waiting. A check that takes longer goes on, so the next view
 *  has it, and a host that failed is not asked again for a minute. */
export async function groupHostCheck(origin: string): Promise<HostCheck> {
	const checked = groups().checkHost(origin);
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
