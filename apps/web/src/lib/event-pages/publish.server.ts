import { encode } from '@atcute/cbor';
import { CODEC_DCBOR, CODEC_RAW, create, toString } from '@atcute/cid';
import type { Client } from '@atcute/client';
import type { Did } from '@atcute/lexicons';
import { TILE_COLLECTION } from '@atmo-dev/kit/tiles-data';
import { error } from '@sveltejs/kit';
import {
	checkFolder,
	resource,
	invitationCategory,
	maxScreenshots,
	screenshotPath,
	type Folder
} from './folder';
import { pinned } from './page';
import { getProfileBlobUrl } from '../contrail';

// Use only a raster blob from this author's public record through the configured
// thumbnail service. Never follow a template-provided URL.
export function artwork(did: string, value: unknown) {
	const tile = value as {
		screenshots?: { src?: unknown }[];
		resources?: Record<string, { src?: { ref?: { $link?: unknown } }; 'content-type'?: string }>;
	} | null;
	const declared = Array.isArray(tile?.screenshots)
		? tile.screenshots.slice(0, maxScreenshots).map((shot) => shot?.src)
		: [];
	for (const path of [...declared, '/preview.webp', '/preview.png', '/cover.jpg']) {
		const image = screenshotPath(path);
		if (!image) continue;
		const file = tile?.resources?.[image.url];
		const cid = file?.src?.ref?.$link;
		if (
			typeof cid === 'string' &&
			/^b[a-z2-7]{50,120}$/.test(cid) &&
			file?.['content-type'] === image.type
		)
			return getProfileBlobUrl(did, file?.src);
	}
}

export function invitationChoice(
	repo: string,
	record: { uri: string; cid: string; value: Record<string, unknown> }
) {
	const { uri, cid, value } = record;
	const pointer = pinned({ uri, cid }, repo);
	if (pointer?.did !== repo || value?.$type !== TILE_COLLECTION) return null;
	const tile = value.tile as { categories?: unknown; name?: unknown } | null;
	if (!Array.isArray(tile?.categories) || !tile.categories.includes(invitationCategory))
		return null;
	const name =
		typeof tile.name === 'string' && tile.name.trim()
			? tile.name.trim().slice(0, 100)
			: pointer.rkey;
	return { uri, cid, name, artwork: artwork(repo, tile) };
}

// Same MASL layout as Minis: opaque uploads, actual MIME in the resource map, manifest CID
// inside the record, *record* CID in the event. Never receive event data in this operation.
export async function publishPage(client: Client, repo: Did, folder: Folder) {
	const { name, scopes, files, categories, screenshots } = checkFolder(folder);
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
	const tile = {
		name,
		categories,
		...(screenshots && { screenshots }),
		protocols: { atproto: { scopes } },
		resources
	};
	const cid = toString(await create(CODEC_DCBOR, encode(tile) as Uint8Array<ArrayBuffer>));
	const record = { $type: TILE_COLLECTION, cid, tile, createdAt: new Date().toISOString() };
	const saved = await client.post('com.atproto.repo.createRecord', {
		input: { repo, collection: TILE_COLLECTION, record }
	});
	if (
		!saved.ok ||
		pinned(saved.data, repo)?.did !== repo ||
		saved.data.cid !==
			toString(await create(CODEC_DCBOR, encode(record) as Uint8Array<ArrayBuffer>))
	)
		error(502, 'Page not published.');
	return { uri: saved.data.uri, cid: saved.data.cid, name, artwork: artwork(repo, tile) };
}
