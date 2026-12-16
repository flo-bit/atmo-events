import { encode } from '@atcute/cbor';
import { CODEC_DCBOR, CODEC_RAW, create, toString } from '@atcute/cid';
import type { Client } from '@atcute/client';
import type { Did } from '@atcute/lexicons';
import { TILE_COLLECTION } from '@atmo-dev/kit/tiles-data';
import { error } from '@sveltejs/kit';
import { checkFolder, resource, type Folder } from './folder';
import { pinned } from './page';

// Same MASL layout as Minis: opaque uploads, actual MIME in the resource map, manifest CID
// inside the record, *record* CID in the event. Never receive event data in this operation.
export async function publishPage(client: Client, repo: Did, folder: Folder) {
	const { name, scopes, files } = checkFolder(folder);
	const resources: Record<string, unknown> = {};
	for (const { path, bytes } of files) {
		const { url, type } = resource(path);
		const cid = toString(await create(CODEC_RAW, bytes as Uint8Array<ArrayBuffer>));
		const uploaded = await client.post('com.atproto.repo.uploadBlob', {
			input: bytes,
			headers: { 'content-type': 'application/octet-stream' }
		});
		if (!uploaded.ok) error(502, 'File upload failed.');
		const blob = uploaded.data.blob as { ref: { $link?: string }; size: number; mimeType: string };
		if (
			(blob.ref.$link ?? String(blob.ref)) !== cid ||
			blob.size !== bytes.length ||
			!blob.mimeType
		)
			error(502, 'File verification failed.');
		resources[url] = {
			src: { $type: 'blob', ref: { $link: cid }, size: blob.size, mimeType: blob.mimeType },
			'content-type': type
		};
	}
	const tile = { name, protocols: { atproto: { scopes } }, resources };
	const cid = toString(await create(CODEC_DCBOR, encode(tile) as Uint8Array<ArrayBuffer>));
	const record = { $type: TILE_COLLECTION, cid, tile, createdAt: new Date().toISOString() };
	const saved = await client.post('com.atproto.repo.createRecord', {
		input: { repo, collection: TILE_COLLECTION, record }
	});
	if (!saved.ok || !pinned(saved.data, repo)) error(502, 'Page not published.');
	return { uri: saved.data.uri, cid: saved.data.cid, name };
}
