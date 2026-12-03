import { Client } from '@atcute/client';
import type { Did } from '@atcute/lexicons';
import type { ResourceUri } from '@atcute/lexicons/syntax';
import { needsPermissions } from '@svelte-atproto/oauth/permissions';
import { getAuth } from '#lib/atproto/server/oauth.js';
import { getRsvpStatus, getViewerRsvpFromContrail } from '#lib/contrail.js';
import { guardedSession } from '#lib/spaces/server/other-servers.js';
import { RSVP_COLLECTION, RSVP_GOING_STATUS } from './config';
import type { ResolvedEvent } from './resolve-event';

/**
 * - `ok`: RSVP exists/created as going — the bot should like the reply.
 * - `no-token`: the user's session is gone or lacks RSVP scope — nudge them.
 * - `error`: transient failure — leave unprocessed so the next tick retries.
 */
export type RsvpResult = 'ok' | 'no-token' | 'error';

const RSVP_NSID = RSVP_COLLECTION as `${string}.${string}.${string}`;

const errorName = (e: unknown) => (e instanceof Error ? e.name : typeof e);

/** What the reference PDS answers a write the grant has no scope for: 403 with this error name. */
const SCOPE_MISSING = 'ScopeMissingError';

/**
 * What a refused write means. `no-token` makes the bot tell the person, in public, to sign in
 * again, and drops their RSVP, so it needs proof: the grant is gone, or their server says the
 * scope is missing. Anything else is retried on the next tick.
 */
async function writeRefusal(
	userDid: Did,
	response: { status: number; data?: unknown; headers?: Headers }
): Promise<Exclude<RsvpResult, 'ok'>> {
	if (needsPermissions(response)) return 'no-token';
	if (response.status === 401) {
		// A 401 also comes back when the token could not be refreshed just now (busy lock, storage
		// or network), or when they signed in again since the restore, which leaves this session
		// behind. When the grant is really gone, the session was deleted from storage on the way.
		try {
			return (await getAuth().api.getGrantInfo(userDid)) ? 'error' : 'no-token';
		} catch {
			return 'error';
		}
	}
	if (
		response.status === 403 &&
		(response.data as { error?: unknown } | null | undefined)?.error === SCOPE_MISSING
	) {
		return 'no-token';
	}
	return 'error';
}

/**
 * RSVP `userDid` to `event` as "going", using their stored OAuth token.
 * Idempotent: if they're already going we no-op; if they previously RSVP'd
 * interested/notgoing we flip the existing record to going.
 */
export async function rsvpOnBehalf(
	serverClient: Client,
	userDid: Did,
	event: ResolvedEvent
): Promise<RsvpResult> {
	// The library's own restore, under the same refresh lock as the person's own requests. The
	// mention is what authorizes acting for them: they asked the bot to RSVP.
	let restored;
	try {
		restored = await getAuth().api.restoreSession(userDid);
	} catch (e) {
		// Not known whether the grant is gone (network, storage, busy lock): try again next tick.
		console.error('[bot] session restore failed (transient):', errorName(e));
		return 'error';
	}
	// Never signed in, signed out, revoked or expired ⇒ nudge them (don't retry).
	if (!restored) return 'no-token';
	// Their server is one they chose, and a mention is all it takes to send the bot there. So the
	// write follows no redirect, which would send the record on to any address their server names,
	// and has a time limit, since the cron's other jobs wait on this one. The session's own client
	// has neither.
	const client = new Client({ handler: guardedSession(restored.session) });

	// Look up any existing RSVP so we don't duplicate, and can flip status.
	let existing = null;
	try {
		existing = await getViewerRsvpFromContrail(serverClient, {
			eventUri: event.uri,
			actor: userDid
		});
	} catch {
		// Index miss is fine — we'll just create a fresh record.
	}

	if (existing && getRsvpStatus(existing.value?.status) === 'going') return 'ok';

	const record = {
		$type: RSVP_COLLECTION,
		createdAt: new Date().toISOString(),
		status: RSVP_GOING_STATUS,
		subject: { uri: event.uri, cid: event.cid }
	};

	let response;
	try {
		response = existing
			? await client.post('com.atproto.repo.putRecord', {
					input: { repo: userDid, collection: RSVP_NSID, rkey: existing.rkey, record }
				})
			: await client.post('com.atproto.repo.createRecord', {
					input: { repo: userDid, collection: RSVP_NSID, record }
				});
	} catch (e) {
		// The session could not be used after all (they signed in again since the restore, the
		// lock was busy, the network failed). Nothing was written: try again next tick.
		console.error('[bot] RSVP write did not go out:', errorName(e));
		return 'error';
	}

	if (!response.ok) {
		const refusal = await writeRefusal(userDid, response);
		if (refusal === 'error') console.error('[bot] RSVP write failed:', response.status);
		return refusal;
	}

	const createdUri = (response.data as { uri?: string })?.uri;
	if (createdUri) {
		// Best-effort: nudge contrail to re-index now instead of waiting for the firehose.
		try {
			await serverClient.post('rsvp.atmo.notifyOfUpdate', {
				input: { uris: [createdUri as ResourceUri] }
			});
		} catch {
			// Harmless — the next ingest tick will pick it up.
		}
	}

	return 'ok';
}
