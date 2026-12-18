import { readInvitePicture } from '#lib/private-events/server/invites.js';

// One of an event's pictures, for the page of an invite link to it. Its bytes are kept in the
// event's space on the host's server, which no public CDN can read. atmo reads them there with the
// host's session and passes them on itself, so the browser of whoever opened the link never
// contacts the host's server. Only to a browser that showed the link's secret a short while ago
// (its pending invitation), and only a picture the event's own record cites.

const TEXT = { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' };

/** One answer for anyone who must not tell why: no pending invitation, or one for another link;
 *  a link that is unknown, revoked or malformed; a CID the event doesn't cite. */
function notFound(): Response {
	return new Response('Not found', {
		status: 404,
		headers: { ...TEXT, 'cache-control': 'no-store' }
	});
}

function notNow(status: 429 | 503): Response {
	return new Response('This picture could not be read right now.', {
		status,
		headers: { ...TEXT, 'cache-control': 'no-store' }
	});
}

/** For the picture and for "you have it already" alike. The browser's own copy only, and asked
 *  about again before each use (`no-cache`): a copy must not go on showing once the link is
 *  revoked or the pending invitation is over. Asking again costs the host's server nothing. The
 *  hook adds `referrer-policy: no-referrer` and `x-robots-tag` to everything under /invite/. */
function pictureHeaders(cid: string): Record<string, string> {
	return {
		'cache-control': 'private, no-cache',
		etag: `"${cid}"`,
		// A page of another site cannot show it, whatever cookies its request carried.
		'cross-origin-resource-policy': 'same-origin'
	};
}

export async function GET(event) {
	const { id, cid } = event.params;
	// A CID names its bytes, so a browser that holds this one holds the picture.
	const held = event.request.headers.get('if-none-match') === `"${cid}"`;
	const eventCid = event.request.headers.get('x-atmo-event-cid') ?? undefined;
	const uri = event.request.headers.get('x-atmo-event-uri') ?? undefined;
	const found = await readInvitePicture(event, { id, cid, held, eventCid, uri });
	if (found.state === 'none') return notFound();
	if (found.state === 'busy') return notNow(429);
	if (found.state === 'unchanged') {
		return new Response(null, { status: 304, headers: pictureHeaders(cid) });
	}
	if (found.state !== 'picture') return notNow(503);
	return new Response(found.bytes, {
		headers: {
			...pictureHeaders(cid),
			...(eventCid !== undefined && { 'cache-control': 'private, no-store' }),
			// The record's, from the image types a browser shows and never runs; never SVG, and
			// never what the host's server said.
			'content-type': found.type,
			'x-content-type-options': 'nosniff',
			// Bytes the host's server chose, so nothing in them may run if opened on their own.
			'content-security-policy': "default-src 'none'; sandbox"
		}
	});
}
