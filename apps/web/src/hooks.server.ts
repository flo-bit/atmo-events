import { building, dev } from '$app/env';
import { env } from 'cloudflare:workers';
import type { RequestEvent } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import { getAuth } from '#lib/atproto/server/oauth.js';
import { guestResponsesAllowed } from '#lib/private-events/guest-responses.js';
import { GUEST_RESPONSE_SCOPE, HOST_SCOPE } from '#lib/private-events/scopes.js';
import { LOGOUT_PATH } from '#lib/atproto/settings.js';
import {
	clearedPendingCookie,
	RECEIPT_COOKIE,
	PENDING_COOKIE_FLAGS
} from '#lib/private-events/server/pending-cookie.js';
import { signedInDid } from '#lib/atproto/server/session-cookie.js';
import { forgetPersonTokens } from '#lib/groups/server/groups.js';

import { restoreDevTunnelOrigin } from '#lib/atproto/server/origin.js';
import { gateGroupRoutes } from '#lib/groups/reroute.js';
import { groupsEnabled } from '#lib/groups/server/enabled.js';

// With groups off, their addresses answer as ones this site never had. The reroute hook in hooks.ts
// does that; it runs in the browser too, so it is told here whether groups are on.
gateGroupRoutes(groupsEnabled);

// The library owns OAuth routes, signed cookies, and restoration. Sign-out is answered here.
export const handle: Handle = async (input) => {
	if (building) return input.resolve(input.event);
	if (dev) restoreDevTunnelOrigin(input.event.url, env.OAUTH_PUBLIC_URL);
	const { event } = input;
	// The address the library is configured with and its client posts to (LOGOUT_PATH), so its own
	// sign-out, which revokes the grant, is never reached.
	if (event.request.method === 'POST' && event.url.pathname === LOGOUT_PATH) {
		return signOut(event);
	}
	if (
		event.request.method === 'POST' &&
		(event.url.pathname === '/oauth/login' || event.url.pathname === '/oauth/permissions')
	) {
		if (!(await permittedScopes(event)))
			return Response.json({ error: 'invalid_authorization_request' }, { status: 400 });
	}
	const response = await getAuth().handle(input);
	// An invite link's page and every command's answer (a link is opened and answered by command):
	// never indexed, and no address of theirs handed on to another site.
	if (
		event.isRemoteRequest ||
		event.url.pathname.startsWith('/invite/') ||
		/^\/p\/[^/]+\/private\/[^/]+\/page\/?$/.test(event.url.pathname)
	) {
		return withHeaders(response, PRIVATE_HEADERS);
	}
	return response;
};

// Metadata is shared. Never use it as the default login request. Only an upgrade tied to
// the signed-in host can add replies. The OAuth library still verifies the live session.
async function permittedScopes({ request, url, cookies }: RequestEvent) {
	try {
		const copy = request.clone();
		const input = copy.headers.get('content-type')?.includes('application/json')
			? ((await copy.json()) as { scope?: unknown; previousScope?: unknown })
			: { scope: (await copy.formData()).getAll('scope') };
		const tokens = (value: unknown) =>
			(Array.isArray(value) ? value : [value]).join(' ').split(/\s+/);
		const scopes = tokens(input.scope);
		if (!scopes.some(Boolean) || tokens(input.previousScope).includes(GUEST_RESPONSE_SCOPE))
			return false;
		if (!scopes.includes(GUEST_RESPONSE_SCOPE)) return true;
		return (
			url.pathname === '/oauth/permissions' &&
			scopes.includes(HOST_SCOPE) &&
			guestResponsesAllowed(await signedInDid(cookies, env.COOKIE_SECRET))
		);
	} catch {
		return false;
	}
}

/**
 * Signs this browser out and nothing else: its sign-in cookies go, the grant and the stored
 * session stay. The host's invite links act with that stored session, and the library's own
 * sign-out (which revokes the grant and deletes it) would stop every one of them.
 * TODO: per-browser sessions and a "sign out everywhere" action (planning/sign-out-keeps-host-session.md).
 *
 * A pending invitation belongs to whoever opened the link in this browser, so it goes too: the
 * next person at this browser does not come by it. The group host calls' tokens kept for them
 * in this isolate go as well (@atmo-dev/groups keeps each up to 5 minutes).
 */
async function signOut(event: RequestEvent): Promise<Response> {
	// The library's check: a sign-out only from this site's own pages.
	if (crossOrigin(event)) return Response.json({ error: 'cross_origin_request' }, { status: 403 });
	const did = await signedInDid(event.cookies, env.COOKIE_SECRET);
	if (did) forgetPersonTokens(did);
	const headers = new Headers();
	// The library's sign-in cookies, cleared as it clears them. The framework adds no cookies to
	// a response returned from here, so they are written out.
	for (const name of AUTH_COOKIES) {
		headers.append('set-cookie', event.cookies.serialize(name, '', { path: '/', maxAge: 0 }));
	}
	headers.append('set-cookie', clearedPendingCookie(event.cookies));
	if (event.cookies.get(RECEIPT_COOKIE))
		headers.append(
			'set-cookie',
			event.cookies.serialize(RECEIPT_COOKIE, '', { ...PENDING_COOKIE_FLAGS, maxAge: 0 })
		);
	return Response.json({ ok: true }, { headers });
}

/** The cookies `@svelte-atproto/oauth` signs someone in with (it does not export their names). */
const AUTH_COOKIES = ['did', 'scope'];

function crossOrigin(event: RequestEvent): boolean {
	const origin = event.request.headers.get('origin');
	return (
		(origin !== null && origin !== event.url.origin) ||
		event.request.headers.get('sec-fetch-site') === 'cross-site'
	);
}

const PRIVATE_HEADERS = { 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow' };

function withHeaders(response: Response, headers: Record<string, string>): Response {
	const add = (to: Headers) => {
		for (const [name, value] of Object.entries(headers)) to.set(name, value);
	};
	try {
		add(response.headers);
		return response;
	} catch {
		// Its headers can't be changed: the same response, with headers that can.
		const copy = new Response(response.body, response);
		add(copy.headers);
		return copy;
	}
}
