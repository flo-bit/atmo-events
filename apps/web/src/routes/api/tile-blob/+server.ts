import { text } from '@sveltejs/kit';
import { atprotoNetwork, serviceUrl } from '#lib/atproto/network.js';
import { creatorAllowed } from '#lib/event-pages/creators.js';
import { presetPublisher } from '#lib/event-pages/page.js';
import { anonymous, publicBlob } from '#lib/event-pages/tile-fetch.js';
import type { RequestHandler } from './$types';

// Keep this pinned to the same PDS as currentPreset in presets.server.ts.
const presetShard = 'stropharia.us-west';

// Header-only resolver. Never fetch the signed URL or forward viewer headers.
export const GET: RequestHandler = async ({ url, request }) => {
	const headers = { 'cache-control': 'private, no-store' };
	const blob = publicBlob(url.searchParams);
	if (!blob || request.headers.get('X-Tile-Blob') !== '1')
		return text('', { status: 400, headers });
	const site = request.headers.get('Sec-Fetch-Site');
	if (site !== null && site !== 'same-origin') return text('', { status: 403, headers });
	// Public invitations work signed out. Authorize the template publisher, not the viewer.
	const allowed =
		blob.did === presetPublisher ? blob.shard === presetShard : creatorAllowed(blob.did);
	if (!allowed) return text('', { status: 403, headers });
	try {
		const network = atprotoNetwork();
		if (network.isolated || serviceUrl('plc') !== 'https://plc.directory')
			return text('', { status: 403, headers });
		network.assertUrl(blob.url);
		const { fetch: send } = network;
		const response = await send(blob.url, {
			...anonymous,
			redirect: 'manual',
			signal: AbortSignal.timeout(5000)
		});
		await response.body?.cancel();
		if (response.status === 200) return new Response(null, { status: 204, headers });
		const location = response.headers.get('location');
		if (response.status === 307 && location && blob.accepts(location))
			return text(location, { headers });
	} catch {
		// Provider errors can contain signed URLs.
	}
	return text('', { status: 502, headers });
};
