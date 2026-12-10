// A person's own PDS lists their group's calendar space, once they have answered there, among the
// calendar spaces "your private events" reads, beside private events' spaces of the same type. What
// a listed space is comes from the policy its authority publishes in it
// (`com.atproto.space.policy/self`): a group's is `org.atgrp.policy`; a private event's, as atmo
// makes it, a memberspace guest list. Never from the space's address alone.
import { GROUP_POLICY_TYPE, SPACE_POLICY_COLLECTION, spaceUri } from '@atmo-dev/groups/ids';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { credentialSpaceReader } from '#lib/spaces/server/space-read.js';
import { CALENDAR_SPACE_TYPE } from '../calendar';
import { SELF_KEY } from '../ids';
import { errorKind } from './xrpc';

/** `group`: its published policy is a group's. `not-group`: it is another kind, or not a calendar.
 *  `unknown`: no policy could be read, so neither can be shown. */
export type ListedCalendarKind = 'group' | 'not-group' | 'unknown';

/** How long an answer is kept in this isolate, so one page load asks once per space. */
const KIND_TTL_MS = 60_000;
/** Answers kept at most; the oldest goes first. */
const KIND_MAX = 256;
const kinds = new Map<string, { until: number; kind: Promise<ListedCalendarKind> }>();

/** What a calendar space listed for `caller` is, read from the policy its authority publishes in
 *  it with the caller's own space credential. Never throws: a failed read is `unknown`, and is not
 *  kept, so the next call asks again. Answers are kept per caller and space for a minute; calls
 *  made together share one read. */
export function listedCalendarKind(
	caller: CallerSession,
	space: { authority: string; type: string; key: string }
): Promise<ListedCalendarKind> {
	if (space.type !== CALENDAR_SPACE_TYPE) return Promise.resolve('not-group');
	const key = `${caller.did}\n${spaceUri(space.authority, space.type, space.key)}`;
	const kept = kinds.get(key);
	if (kept && kept.until > Date.now()) return kept.kind;
	const kind = readKind(caller, space).then((found) => {
		if (found === 'unknown' && kinds.get(key)?.kind === kind) kinds.delete(key);
		return found;
	});
	kinds.delete(key);
	kinds.set(key, { until: Date.now() + KIND_TTL_MS, kind });
	while (kinds.size > KIND_MAX) kinds.delete(kinds.keys().next().value!);
	return kind;
}

async function readKind(
	caller: CallerSession,
	space: { authority: string; type: string; key: string }
): Promise<ListedCalendarKind> {
	try {
		const found = await credentialSpaceReader(caller).get({
			space: spaceUri(space.authority, space.type, space.key),
			repo: space.authority,
			collection: SPACE_POLICY_COLLECTION,
			rkey: SELF_KEY
		});
		const policy = found?.value.policy as { $type?: unknown } | undefined;
		if (typeof policy?.$type !== 'string') return 'unknown';
		return policy.$type === GROUP_POLICY_TYPE ? 'group' : 'not-group';
	} catch (e) {
		console.info(`[groups] a listed calendar's policy unread: ${errorKind(e)}`);
		return 'unknown';
	}
}

/** Forgets every kept answer. For tests. */
export function forgetListedCalendarKinds(): void {
	kinds.clear();
}
