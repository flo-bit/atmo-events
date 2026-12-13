// A group host as this site's pages ask it. The check of a host is @atmo-dev/groups': it must
// describe itself (com.atproto.server.describeServer) with a DID that is its own, one whose
// document names an `#atgrp` service at that same origin. Which hosts are asked at all is decided
// first, before any request (`groups().allowedOrigin`, ./groups.ts). What is here is the site's
// own: the page for making a group, and how long a page waits on a check.
import { waitUntil } from 'cloudflare:workers';
import { groupHostUrl } from './enabled';
import { groups } from './groups';
import { within } from './limits';

/** The path of the page for making a group in bluesky-social/group-host's console, which that host
 *  serves at its own address. It is that host's own path: the spec names no such page. */
export const NEW_GROUP_PATH = '/new';

/** The preferred group host's own page for making a group, from GROUP_HOST_URL alone, with no
 *  call to the host; null when no host is preferred. */
export function newGroupUrl(): string | null {
	const url = groupHostUrl();
	return url ? new URL(NEW_GROUP_PATH, url.origin).href : null;
}

/** How long a page waits on a host's check that is not kept, before it goes on without it. */
export const HOST_CHECK_WAIT_MS = 2_000;

/** What a page knows of a server as a group host: it passed the package's check (`hostInfo`); it
 *  is no group host; or it is not known now, for a host that failed, or did not answer in time. */
export type HostCheck = 'host' | 'not-a-host' | 'unknown';

/** The package's check of a host for a page, which offers acts at a host only once it passed: what
 *  is kept (ten minutes; a failure, one minute), or else at most HOST_CHECK_WAIT_MS of waiting. A
 *  check that takes longer goes on, so the next view has it. */
export async function groupHostCheck(origin: string): Promise<HostCheck> {
	const checked = groups().checkHost(origin);
	const check = await within(checked, HOST_CHECK_WAIT_MS, () => 'late' as const);
	if (check !== 'late') return check;
	waitUntil(checked);
	return 'unknown';
}
