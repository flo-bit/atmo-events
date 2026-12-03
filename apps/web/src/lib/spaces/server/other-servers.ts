// Calls to servers other people chose: a guest's PDS, a host's, the domain behind a did:web or a
// handle. A page waits on them together, so any one of them could hold it up for everyone.
import type { AtprotoNetwork } from '@svelte-atproto/oauth/network';
import { atprotoNetwork } from '#lib/atproto/network.js';

/** Time for a small server to wake up. A server past it costs a page this wait, not the page. */
export const TIME_LIMIT_MS = 8_000;

// Both calls below take the network's fetch out first. On the public network it is the runtime's own
// fetch, and a built Worker throws "Illegal invocation" if that runs as a method of the network.

/** For a call that carries a token or a signature, so it goes only where it was addressed: never to
 *  a redirect's target, and over https, except on an isolated network, which names its own origins. */
export async function fetchOtherServer(url: URL, init: RequestInit): Promise<Response> {
	const network = atprotoNetwork();
	network.assertUrl(url.href);
	if (!network.isolated && url.protocol !== 'https:') {
		throw new Error(`${url.origin} is not https`);
	}
	const { fetch: send } = network;
	return send(url, {
		...init,
		redirect: 'manual',
		signal: AbortSignal.timeout(TIME_LIMIT_MS)
	});
}

type SessionHandle = (pathname: string, init: RequestInit) => Promise<Response>;

/** A stored session's requests to its account's own server, held to the same two rules. That
 *  server is one the account chose, and here atmo acts for the account on someone else's request
 *  (a link's holder, a mention), so:
 *
 *  - never on to a redirect's target. Left alone, the runtime follows one, and the server could
 *    send a request that carries a token's proof, and whatever atmo then passes on as that
 *    server's answer, to any address it likes;
 *  - within the time limit, each request and what it sends back. `whole`, when given, ends every
 *    request of one use together, however many there are.
 *
 *  The OAuth library hands both options on with every request it makes for a call, its retries
 *  with a new nonce or a fresh token included (a test holds it to that). A redirect comes back as
 *  the 3xx answer it is, which no caller takes for success. */
export function guardedSession(
	session: { handle: SessionHandle },
	whole?: AbortSignal
): SessionHandle {
	return (pathname, init) => {
		const limits = [AbortSignal.timeout(TIME_LIMIT_MS)];
		if (whole) limits.push(whole);
		if (init.signal) limits.push(init.signal);
		return session.handle(pathname, {
			...init,
			redirect: 'manual',
			signal: limits.length > 1 ? AbortSignal.any(limits) : limits[0]
		});
	};
}

type Send = AtprotoNetwork['fetch'];

/** The signal a request already has, in either shape a library calls fetch in: as an option beside
 *  an address, or on a `Request` passed alone. The OAuth library's signed requests are of the
 *  second shape, and their signal is the one that matters: a stored session's whole-use limit
 *  (`guardedSession`), or the deadline of the lock a token refresh runs under. Looking only at
 *  the option would put the new limit in its place and drop it. */
function ownSignal(input: Parameters<Send>[0], init: Parameters<Send>[1]): AbortSignal | undefined {
	return init?.signal ?? (input instanceof Request ? input.signal : undefined);
}

function methodOf(input: Parameters<Send>[0], init: Parameters<Send>[1]): string {
	return (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
}

/** `send`, with every request ended after `limitOf` it, and when its own signal ends it. */
function timeLimited(
	send: Send,
	limitOf: (method: string) => number,
	extra: (method: string) => RequestInit = () => ({})
): Send {
	return (input, init) => {
		const method = methodOf(input, init);
		const limit = AbortSignal.timeout(limitOf(method));
		const own = ownSignal(input, init);
		return send(input, {
			...init,
			...extra(method),
			signal: own ? AbortSignal.any([own, limit]) : limit
		});
	};
}

/** This deployment's network with the same time limit, for the library's identity lookups. The
 *  library races DNS against https with a signal of its own, so the limit joins that signal. */
export function timeLimitedNetwork(): AtprotoNetwork {
	const network = atprotoNetwork();
	const { fetch: send } = network;
	return { ...network, fetch: timeLimited(send, () => TIME_LIMIT_MS) };
}

/** As long as the OAuth library itself gives a token refresh at most: the rest of the lease of the
 *  lock it runs under. A shorter limit here would cut a refresh off that the library would still
 *  wait for, and a refresh token is used up once it was sent. */
export const WRITE_LIMIT_MS = 20_000;

/** This deployment's network for the OAuth library, which sends everything through it: its
 *  lookups of a person's identity and of their server's OAuth metadata, pushed authorization
 *  requests, token requests (sign-in, refresh) and revocations, and every request made with a
 *  session, a signed-in person's own included. Those servers are ones other people chose. Left
 *  alone the library gives most of these requests no time limit: restoring a stored session reads
 *  the server's OAuth metadata first, and a server that never answers held whoever was waiting,
 *  which for the reply bot is the cron.
 *
 *  - Reads (GET) end after the limit every other call to such a server has, 8 seconds.
 *  - Everything else ends after 20: a write, an upload, a token request.
 *  - Nothing but a read follows a redirect. No endpoint a token or a client assertion is posted
 *    to may redirect, and followed, the post would go on to wherever that server says. The
 *    library's own reads refuse redirects themselves; a person's reads from their own server are
 *    left as they were.
 *
 *  A request keeps its own signal and ends with whichever comes first. */
export function oauthNetwork(): AtprotoNetwork {
	return withOAuthLimits(atprotoNetwork());
}

/** `oauthNetwork`, for any network profile. An isolated profile stays one: its own fetch still
 *  checks every address and refuses every redirect, underneath these limits. */
export function withOAuthLimits(network: AtprotoNetwork): AtprotoNetwork {
	const { fetch: send } = network;
	return {
		...network,
		fetch: timeLimited(
			send,
			(method) => (method === 'GET' ? TIME_LIMIT_MS : WRITE_LIMIT_MS),
			(method) => (method === 'GET' ? {} : { redirect: 'manual' })
		)
	};
}
