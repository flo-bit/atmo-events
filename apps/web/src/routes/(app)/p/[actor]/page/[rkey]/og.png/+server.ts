import { env } from 'cloudflare:workers';
import { CODEC_RAW, create, toString } from '@atcute/cid';
import { getPDS } from '@svelte-atproto/oauth/helper';
import { getEventRecordFromContrail } from '#lib/contrail.js';
import { getServerClient } from '#lib/contrail/index.js';
import { allowedPublicEvent } from '#lib/event-pages/creators.js';
import { savedPreview } from '#lib/event-pages/link-preview.server.js';
import { validPreviewPng } from '#lib/event-pages/preview-png.server.js';
import { EVENT_COLLECTION } from '#lib/private-events/ids.js';
import { isPictureCid } from '#lib/private-events/pictures.js';
import { fetchOtherServer, timeLimitedNetwork } from '#lib/spaces/server/other-servers.js';
import { readUpTo, readXrpc } from '#lib/spaces/server/xrpc.js';

// The URL versions an invitation, not arbitrary blob access. Check moderation
// and the live revision before reading the one blob named by this public event.
export async function GET({ params, url }) {
	const { actor: did, rkey } = params;
	const cid = url.searchParams.get('cid');
	const uri = `at://${did}/${EVENT_COLLECTION}/${rkey}`;
	const headers = { 'cache-control': 'no-store' };
	const missing = () => new Response(null, { status: 404, headers });
	if (!isPictureCid(cid) || !allowedPublicEvent({ did, rkey, uri })) return missing();
	try {
		const event = await getEventRecordFromContrail(getServerClient(env.DB), { did, rkey });
		if (!event?.cid || event.uri !== uri || event.did !== did || event.rkey !== rkey)
			return missing();
		const preview = await savedPreview(did, rkey, event.value);
		if (preview?.cid !== cid) return missing();
		const pds = await getPDS(did, { network: timeLimitedNetwork() });
		if (!pds) return missing();
		function get(method: string, query: Record<string, string>) {
			const endpoint = new URL(`/xrpc/com.atproto.${method}`, pds);
			endpoint.search = new URLSearchParams(query).toString();
			return fetchOtherServer(endpoint, { method: 'GET', credentials: 'omit' });
		}
		const record = await get('repo.getRecord', { repo: did, collection: EVENT_COLLECTION, rkey });
		if (!record.ok) return missing();
		const live = await readXrpc(record, 2 * 1024 * 1024);
		if (!live?.ok || live.data.uri !== uri || live.data.cid !== event.cid) return missing();
		const current = await savedPreview(did, rkey, live.data.value as Record<string, unknown>);
		if (current?.cid !== cid) return missing();
		const bytes = await get('sync.getBlob', { did, cid })
			.then((blob) => (blob.ok ? readUpTo(blob, current.image.size) : null))
			.catch(() => null);
		if (
			!bytes ||
			bytes.length !== current.image.size ||
			toString(await create(CODEC_RAW, bytes)) !== cid ||
			!validPreviewPng(bytes)
		)
			return new Response(null, {
				status: 302,
				headers: {
					...headers,
					location: `/p/${encodeURIComponent(did)}/e/${encodeURIComponent(rkey)}/og.png`
				}
			});
		return new Response(bytes, {
			headers: {
				...headers,
				'content-type': 'image/png',
				'x-content-type-options': 'nosniff',
				'content-security-policy': "default-src 'none'; sandbox"
			}
		});
	} catch {
		return missing();
	}
}
