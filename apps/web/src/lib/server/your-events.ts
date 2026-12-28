import { env, waitUntil } from 'cloudflare:workers';
import { getServerClient } from '#lib/contrail/index.js';
import { withD1Retry } from '#lib/contrail.js';
import { groupsEnabled } from '#lib/groups/server/enabled.js';
import { holdsGuestGrant, holdsHostGrant } from '#lib/private-events/scopes.js';
import { callerSession, type CallerSession } from '#lib/private-events/server/caller.js';
import { myPrivateEvents, type MyPrivateEvent } from '#lib/private-events/server/events.js';
import { errorKind } from '#lib/spaces/server/xrpc.js';
import { getPersonalEvents } from './personal-events.js';

const PRIVATE_EVENTS_WAIT_MS = 4000;
const GROUP_EVENTS_MARGIN_MS = 500;

/** A slow PDS must not delay the public list or leave a session lock behind. */
async function ownPrivateEvents(
	caller: CallerSession
): Promise<{ events: MyPrivateEvent[]; incomplete: boolean }> {
	const deadline = Date.now() + PRIVATE_EVENTS_WAIT_MS - GROUP_EVENTS_MARGIN_MS;
	const reading = myPrivateEvents(caller, {
		groups: groupsEnabled() && holdsGuestGrant(caller.scope),
		groupsBy: deadline,
		keepGoing: (group) => waitUntil(group.catch(() => {}))
	});
	waitUntil(reading.catch(() => {}));
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<'late'>((resolve) => {
		timer = setTimeout(() => resolve('late'), PRIVATE_EVENTS_WAIT_MS);
	});
	try {
		const found = await Promise.race([reading, late]);
		if (found !== 'late') return { events: found.events, incomplete: found.incomplete };
		return { events: [], incomplete: true };
	} catch (e) {
		console.error(`[private-events] private events unread: ${errorKind(e)}`);
		return { events: [], incomplete: true };
	} finally {
		clearTimeout(timer);
	}
}

/** Never put this in the public discovery cache. Stream only the granted private read. */
export async function yourEvents(
	locals: App.Locals,
	setHeaders: (headers: Record<string, string>) => void,
	home = false
) {
	const did = locals.did;
	if (!did) return { myUpcoming: [], myPast: [], privateEvents: null };
	setHeaders({ 'cache-control': 'private, no-store' });
	const client = getServerClient(env.DB);
	const [mine, caller] = await Promise.all([
		withD1Retry(() => getPersonalEvents(client, did, home)),
		callerSession(locals.session ?? null)
	]);
	const reader =
		caller &&
		caller.did === did &&
		(holdsGuestGrant(caller.scope) || holdsHostGrant(caller.scope, did));
	return {
		myUpcoming: mine.upcoming,
		myPast: home ? [] : mine.past,
		privateEvents: reader ? ownPrivateEvents(caller) : null
	};
}
