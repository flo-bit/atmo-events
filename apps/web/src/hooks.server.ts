import { building, dev } from '$app/env';
import { env } from 'cloudflare:workers';
import type { Handle } from '@sveltejs/kit/hooks';
import { getAuth } from '#lib/atproto/server/oauth.js';
import { clearedPendingCookie } from '#lib/private-events/server/pending-cookie.js';

import { restoreDevTunnelOrigin } from '#lib/atproto/server/origin.js';

// The library owns OAuth routes, signed cookies, restoration, and revocation.
export const handle: Handle = async (input) => {
	if (building) return input.resolve(input.event);
	if (dev) restoreDevTunnelOrigin(input.event.url, env.OAUTH_PUBLIC_URL);
	const response = await getAuth().handle(input);
	// A pending invitation belongs to whoever opened the link in this browser. It goes when they
	// sign out, so the next person at this browser does not come by it. The library answers the
	// sign-out itself, and the framework adds no cookies to such an answer, so it is added here.
	if (
		input.event.request.method === 'POST' &&
		input.event.url.pathname === SIGN_OUT_PATH &&
		response.ok
	) {
		return withHeaders(response, {}, clearedPendingCookie(input.event.cookies));
	}
	// An invite link's page and every command's answer (a link is opened and answered by command):
	// never indexed, and no address of theirs handed on to another site.
	if (input.event.isRemoteRequest || input.event.url.pathname.startsWith('/invite/')) {
		return withHeaders(response, PRIVATE_HEADERS);
	}
	return response;
};

/** Where the OAuth library takes a sign-out: its default, which this app does not change. */
const SIGN_OUT_PATH = '/oauth/logout';

const PRIVATE_HEADERS = { 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow' };

function withHeaders(
	response: Response,
	headers: Record<string, string>,
	cookie?: string
): Response {
	const add = (to: Headers) => {
		for (const [name, value] of Object.entries(headers)) to.set(name, value);
		if (cookie) to.append('set-cookie', cookie);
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
