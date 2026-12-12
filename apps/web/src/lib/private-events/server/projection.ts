// Private events read from @atmo-dev/contrail-spaces' private projection, kept in a D1 of its own
// (SPACES_DB), instead of one live read per writer per page view. Writes still go straight to the
// writer's PDS (events.ts); after one, their own repo is synced back so their next read sees it.
//
// Off unless PRIVATE_EVENTS_PROJECTION is "on", and then only with SPACES_DB and
// SPACES_CREDENTIAL_ENCRYPTION_KEY set; otherwise every read is the live one in events.ts.
import { env, waitUntil } from 'cloudflare:workers';
import { PUBLIC_DOH_URL, PUBLIC_PLC_URL } from '$app/env/public';
import { resolveProfiles } from '@atmo-dev/contrail';
import {
	authorizeSpaceSync,
	getPublishedSpacePolicy,
	SpaceIdentityResolver,
	SpaceProtocolError
} from '@atmo-dev/contrail-spaces';
import { getDelegationToken } from '@atmo-dev/contrail-spaces/consumer';
import { GROUP_POLICY_TYPE } from '@atmo-dev/groups/ids';
import {
	createSpacesWorker,
	SpacesRuntimeError,
	type IntegratedSpacesRuntime
} from '@atmo-dev/contrail-spaces/worker';
import { ensureInit } from '#lib/contrail/index.js';
import { ttlCache } from '#lib/groups/server/limits.js';
import { errorKind } from '#lib/spaces/server/xrpc.js';
import { parseSpaceUri } from '#lib/spaces/uri.js';
import eventLexicon from '../../../../lexicons/pulled/community/lexicon/calendar/event.json';
import rsvpLexicon from '../../../../lexicons/pulled/community/lexicon/calendar/rsvp.json';
import addressLexicon from '../../../../lexicons/pulled/community/lexicon/location/address.json';
import fsqLexicon from '../../../../lexicons/pulled/community/lexicon/location/fsq.json';
import geoLexicon from '../../../../lexicons/pulled/community/lexicon/location/geo.json';
import hthreeLexicon from '../../../../lexicons/pulled/community/lexicon/location/hthree.json';
import { DEV_PORT } from '#lib/atproto/settings.js';
import { EVENT_COLLECTION, PRIVATE_CALENDAR_TYPE, RSVP_COLLECTION } from '../ids';
import type { CallerSession } from './caller';
import { eventForProjection } from './projection-record';

/** The RSVP's subject. Not in lexicons/pulled, which only has what atmo's own codegen needs. */
const strongRefLexicon = {
	lexicon: 1,
	id: 'com.atproto.repo.strongRef',
	defs: {
		main: {
			type: 'object',
			required: ['uri', 'cid'],
			properties: {
				uri: { type: 'string', format: 'at-uri' },
				cid: { type: 'string', format: 'cid' }
			}
		}
	}
};

const protocol = PUBLIC_PLC_URL ? { plcUrl: PUBLIC_PLC_URL } : {};

/** Made on first use, not on import: a prerendered page imports this module too, and may not read
 *  the Worker's env. */
function makeWorker() {
	const origin = env.OAUTH_PUBLIC_URL || `http://127.0.0.1:${DEV_PORT}`;
	return createSpacesWorker({
		projection: {
			// Its own namespace and its own database: nothing here shares a table with the public index.
			namespace: 'rsvp.atmo.private',
			profiles: [],
			constellation: false,
			collections: {
				// A record the lexicon refuses is left out whole (as a delete). An event is first given to
				// `eventForProjection` below, which takes out the pictures the lexicon refuses.
				event: { collection: EVENT_COLLECTION, validate: true },
				rsvp: { collection: RSVP_COLLECTION, validate: true }
			},
			validation: { verifyCid: true, strict: true }
		},
		lexicons: [
			eventLexicon,
			rsvpLexicon,
			addressLexicon,
			fsqLexicon,
			geoLexicon,
			hthreeLexicon,
			strongRefLexicon
		],
		prepareRecord: { [EVENT_COLLECTION]: eventForProjection },
		bindings: { database: 'SPACES_DB' },
		service: {
			endpoint: origin,
			// Unused by memberspaces (no checkAccess); a loopback origin is not a valid did:web name.
			audience: origin.startsWith('https://')
				? `did:web:${new URL(origin).hostname}#private_events`
				: 'did:web:localhost#private_events'
		},
		spaceTypes: {
			[PRIVATE_CALENDAR_TYPE]: {
				collections: [EVENT_COLLECTION, RSVP_COLLECTION],
				policy: { $type: 'com.atproto.memberspace.policy' }
			}
		},
		...(PUBLIC_PLC_URL ? { protocol } : {}),
		// No webhooks and no Queue: a copy is brought up to date by its own people's writes, and by a
		// page view that finds it more than a minute old (./event-page-projection.ts).
		notificationRegistration: 'disabled',
		people: {
			// Names the public index already holds, read without fetching or writing anything there.
			lookup: async (dids) => {
				const contrail = await ensureInit(env.DB);
				const found = await resolveProfiles(env.DB, contrail.config, [...dids], {
					indexedOnly: true
				});
				return Object.fromEntries(
					Object.entries(found).map(([did, [entry]]) => {
						const value = entry?.value as
							| { displayName?: string; avatar?: { ref?: { $link?: string }; mimeType?: string } }
							| undefined;
						const cid = value?.avatar?.ref?.$link;
						return [
							did,
							{
								handle: entry?.handle ?? undefined,
								displayName: value?.displayName,
								...(cid && value?.avatar?.mimeType
									? { avatar: { cid, mimeType: value.avatar.mimeType } }
									: {})
							}
						];
					})
				);
			},
			...(PUBLIC_DOH_URL ? { dohUrl: PUBLIC_DOH_URL } : {})
		}
	});
}

let worker: ReturnType<typeof makeWorker> | undefined;

let warned = false;

/** Whether reads go to the projection. A flag set without its database or key is a mistake in the
 *  deployment, said once in the log; reads stay live rather than fail. */
export function projectionOn(): boolean {
	if (env.PRIVATE_EVENTS_PROJECTION !== 'on') return false;
	if (env.SPACES_DB && env.SPACES_CREDENTIAL_ENCRYPTION_KEY) return true;
	if (!warned) {
		warned = true;
		console.error(
			'[private-events] PRIVATE_EVENTS_PROJECTION is on without SPACES_DB and its key; reads stay live'
		);
	}
	return false;
}

const background = {
	waitUntil(task: Promise<unknown>) {
		waitUntil(task.catch(() => {}));
	},
	passThroughOnException() {}
} as unknown as ExecutionContext;

export function projection(): IntegratedSpacesRuntime {
	worker ??= makeWorker();
	return worker.integrated(env as never, background);
}

/** This person may not read the space, or it isn't there, or it isn't a single event's: one answer
 *  for all of them. */
export class NotLetIn extends Error {}

function refusal(cause: unknown): boolean {
	if (cause instanceof SpacesRuntimeError) {
		return cause.outcome === 'refused' || cause.status === 404 || cause.status === 410;
	}
	// The space's own PDS, asked for its published policy.
	if (cause instanceof SpaceProtocolError) {
		return cause.outcome === 'refused' || cause.notFound || cause.deleted;
	}
	// Their own PDS, asked for a delegation for this space.
	const status = (cause as { status?: number } | null)?.status;
	return status === 403 || status === 404;
}

const noCredential = (cause: unknown) =>
	cause instanceof SpacesRuntimeError && cause.code === 'CredentialMissing';

const identities = new SpaceIdentityResolver(protocol);

/** Spaces whose published policy is a group's, kept in this isolate for a few minutes so a group's
 *  calendar listed on someone's PDS costs its three requests once, not on every Your events load.
 *  Kept by space alone: the policy is the authority's own record, checked against its key, and the
 *  same for every reader. Only "a group's" is kept; another kind or a failed read asks again. */
const groupCalendars = ttlCache<true>(5 * 60_000, 256);

/** Whether the space's published policy says it is not a single private event's, though it has the
 *  same type. A group's calendar: its members-only events are read live by the groups code, and it
 *  is never let into or synced here. A memberspace that shows its people to everyone (the package
 *  checks publicRead and publicWrite only; `policyRefusal` in ./events.ts): another app made it.
 *  Read with the caller's own credential, since only the owner may call getSpace. */
async function notASingleEvent(caller: CallerSession, space: string): Promise<boolean> {
	const authority = parseSpaceUri(space)?.authority;
	if (!authority) return true;
	if (groupCalendars.get(space)) return true;
	const authorityPds = await identities.resolvePds(authority);
	const transport = await authorizeSpaceSync({
		authorityPds,
		spaceUri: space,
		delegationToken: await getDelegationToken(caller, space)
	});
	const kemDidKey = await identities.resolveKemKey(authority);
	const policy = await getPublishedSpacePolicy(transport, authorityPds, space, { kemDidKey });
	const found = policy as { $type?: unknown; publishMembers?: unknown } | null;
	if (found?.$type === GROUP_POLICY_TYPE) {
		groupCalendars.set(space, true);
		return true;
	}
	return found?.publishMembers === true;
}

/** Asks the space's PDS whether this person may read it, with their own delegation, and starts or
 *  renews their read grant on the projection. */
async function confirmAccess(caller: CallerSession, space: string) {
	const ask = async (rediscover: boolean) =>
		projection().authorizeSpace({
			userDid: caller.did,
			space,
			delegation: await getDelegationToken(caller, space),
			wait: true,
			...(rediscover ? { rediscover } : {})
		});
	try {
		if (await notASingleEvent(caller, space)) throw new NotLetIn();
		try {
			return await ask(false);
		} catch (cause) {
			if ((cause as { code?: string }).code !== 'RediscoveryRequired') throw cause;
			return await ask(true);
		}
	} catch (cause) {
		if (cause instanceof NotLetIn || refusal(cause)) throw new NotLetIn();
		throw cause;
	}
}

/** A read on the projection for this person; their access is confirmed at the PDS only when they
 *  hold no current grant. Throws NotLetIn. */
export async function inSpace<T>(
	caller: CallerSession,
	space: string,
	read: (runtime: IntegratedSpacesRuntime) => Promise<T>
): Promise<T> {
	const runtime = projection();
	let confirmed = false;
	if (!(await runtime.getAccess({ userDid: caller.did, space })).read) {
		await confirmAccess(caller, space);
		confirmed = true;
	}
	try {
		return await read(runtime);
	} catch (cause) {
		if (confirmed || !(refusal(cause) || noCredential(cause))) throw cause;
		await confirmAccess(caller, space);
		return read(projection());
	}
}

/** After the caller's own write: their repo is read back into the projection before the reply. */
export async function syncOwnWrite(caller: CallerSession, space: string): Promise<void> {
	await inSpace(caller, space, (runtime) =>
		runtime.syncSpace({ userDid: caller.did, space, repo: caller.did, wait: true })
	);
}

/** Reads `repo` in the space again in the background, not awaited; a failure is only logged. */
export function syncInBackground(caller: CallerSession, space: string, repo: string): void {
	projection()
		.syncSpace({ userDid: caller.did, space, repo })
		.catch((e) => console.info(`[private-events] background sync not started: ${errorKind(e)}`));
}

/** After the host changed who is on the list: the stored member list is read again. */
export async function refreshMembers(caller: CallerSession, space: string): Promise<void> {
	await projection().listSpaceMembers({ session: caller, space, maxAgeMs: 0 });
}

/** A guest the host took off: their grant on the projection ends now, not when it lapses. */
export async function revokeGuest(space: string, did: string): Promise<void> {
	await projection().revokeAccess({ userDid: did, space });
}

/** After the host cancelled: the projection's copy goes now, once the PDS confirms the space is gone. */
export async function forgetSpace(space: string): Promise<void> {
	await projection().confirmSpaceDeleted({ space });
}
