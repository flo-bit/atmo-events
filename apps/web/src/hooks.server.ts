import { building, dev } from '$app/env';
import { env } from 'cloudflare:workers';
import type { Handle } from '@sveltejs/kit/hooks';
import { getAuth } from '#lib/atproto/server/oauth.js';

import { restoreDevTunnelOrigin } from '#lib/atproto/server/origin.js';

// The library owns OAuth routes, signed cookies, restoration, and revocation.
export const handle: Handle = async (input) => {
	if (building) return input.resolve(input.event);
	if (dev) restoreDevTunnelOrigin(input.event.url, env.OAUTH_PUBLIC_URL);
	const response = await getAuth().handle(input);
	// An invite link's page and every command's answer (a link is opened and answered by command):
	// never indexed, and no address of theirs handed on to another site.
	if (input.event.isRemoteRequest || input.event.url.pathname.startsWith('/invite/')) {
		return withHeaders(response, PRIVATE_HEADERS);
	}
	return response;
};

const PRIVATE_HEADERS = { 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow' };

function withHeaders(response: Response, headers: Record<string, string>): Response {
	try {
		for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
		return response;
	} catch {
		// Its headers can't be changed: the same response, with headers that can.
		const copy = new Response(response.body, response);
		for (const [name, value] of Object.entries(headers)) copy.headers.set(name, value);
		return copy;
	}
}
