import { isCid, isDid } from '@atcute/lexicons/syntax';
import { CODEC_RAW, create, toString } from '@atcute/cid';
import { getPDS } from '@svelte-atproto/oauth/helper';
import { allowedPublicEvent } from '#lib/event-pages/creators.js';
import { EVENT_COLLECTION } from '#lib/private-events/ids.js';
import { currentCover, isPictureCid } from '#lib/private-events/pictures.js';
import { fetchOtherServer, timeLimitedNetwork } from '#lib/spaces/server/other-servers.js';
import { readUpTo, readXrpc } from '#lib/spaces/server/xrpc.js';

// A CDN thumbnail has different bytes. Read the original from the event author's
// PDS, never from a template publisher, a poster URL or a redirected location.
export async function GET({ params, request }) {
	const { actor: did, rkey, cid } = params;
	const version = request.headers.get('x-atmo-event-cid');
	const uri = `at://${did}/${EVENT_COLLECTION}/${rkey}`;
	const headers = { 'cache-control': 'no-store', 'cross-origin-resource-policy': 'same-origin' };
	const missing = () => new Response(null, { status: 404, headers });
	if (
		!version ||
		!isCid(version) ||
		!version.startsWith('bafyrei') ||
		!isDid(did) ||
		!allowedPublicEvent({ did, uri, rkey }) ||
		!isPictureCid(cid)
	)
		return missing();
	try {
		const pds = await getPDS(did, { network: timeLimitedNetwork() });
		if (!pds) return missing();
		function get(method: string, query: Record<string, string>) {
			const url = new URL(`/xrpc/com.atproto.${method}`, pds);
			url.search = new URLSearchParams(query).toString();
			return fetchOtherServer(url, { method: 'GET', credentials: 'omit' });
		}
		const record = await get('repo.getRecord', { repo: did, collection: EVENT_COLLECTION, rkey });
		if (!record.ok) return missing();
		const result = await readXrpc(record, 2 * 1024 * 1024);
		if (!result?.ok || result.data.uri !== uri || typeof result.data.cid !== 'string')
			return missing();
		const value = result.data.value as Record<string, unknown> | undefined;
		if (value?.$type !== EVENT_COLLECTION || value.visibility === 'private') return missing();
		const cover = currentCover(value.media, cid, result.data.cid, version);
		if (!cover) return missing();
		// Sharing bytes between previews never skips checking the live event.
		if (request.headers.get('if-none-match') === `"${cid}"`)
			return new Response(null, { status: 304, headers });
		const blob = await get('sync.getBlob', { did, cid });
		if (!blob.ok) return missing();
		const bytes = await readUpTo(blob, cover.content.size);
		if (bytes?.length !== cover.content.size || toString(await create(CODEC_RAW, bytes)) !== cid)
			return missing();
		return new Response(bytes, {
			headers: {
				...headers,
				'content-type': cover.content.mimeType,
				'x-content-type-options': 'nosniff',
				'content-security-policy': "default-src 'none'; sandbox"
			}
		});
	} catch {
		return missing();
	}
}
