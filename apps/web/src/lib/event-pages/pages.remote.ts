import { command, getRequestEvent } from '$app/server';
import { error } from '@sveltejs/kit';
import { TILE_COLLECTION } from '@atmo-dev/kit/tiles-data';
import * as v from 'valibot';
import { getAuth } from '../atproto/server/oauth';
import { pinned } from './page';
import { creatorAllowed } from './creators';
import { maxFiles } from './folder';
import { publishPage } from './publish.server';

function account(did: string) {
	const { locals } = getRequestEvent();
	if (!locals.client || !locals.did || locals.did !== did || !creatorAllowed(locals.did))
		error(403, 'Page publishing unavailable.');
	return { client: locals.client, repo: locals.did };
}
async function canPublish() {
	const { api } = getAuth();
	return (
		(await api.can({ type: 'repo', collection: TILE_COLLECTION, action: 'create' })) &&
		(await api.can({ type: 'blob', mimeType: 'application/octet-stream' }))
	);
}

export const ownPages = command(
	v.object({ did: v.string(), cursor: v.optional(v.string()) }),
	async ({ did, cursor }) => {
		const { client, repo } = account(did);
		const response = await client.get('com.atproto.repo.listRecords', {
			params: { repo, collection: TILE_COLLECTION, limit: 50, cursor }
		});
		if (!response.ok) error(502, 'Pages unavailable.');
		const choices = response.data.records.flatMap(({ uri, cid, value }) => {
			const pointer = pinned({ uri, cid }, repo);
			if (!pointer || value.$type !== TILE_COLLECTION) return [];
			const name = (value.tile as { name?: unknown })?.name;
			return [{ uri, cid, name: typeof name === 'string' ? name.slice(0, 100) : pointer.rkey }];
		});
		return { choices, cursor: response.data.cursor, allowed: await canPublish() };
	}
);

export const uploadPage = command(
	v.strictObject({
		did: v.string(),
		name: v.string(),
		scopes: v.array(v.string()),
		files: v.pipe(
			v.array(v.strictObject({ path: v.string(), bytes: v.instance(Uint8Array) })),
			v.maxLength(maxFiles)
		)
	}),
	async (input) => {
		const { client, repo } = account(input.did);
		if (!(await canPublish())) error(403, 'Allow publishing first.');
		return publishPage(client, repo, input);
	}
);
