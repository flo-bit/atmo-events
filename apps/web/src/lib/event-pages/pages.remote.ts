import { command, getRequestEvent } from '$app/server';
import { error } from '@sveltejs/kit';
import { TILE_COLLECTION } from '@atmo-dev/kit/tiles-data';
import * as v from 'valibot';
import { getAuth } from '../atproto/server/oauth';
import { pinned } from './page';
import { creatorAllowed } from './creators';
import { maxFiles } from './folder';
import { artwork, publishPage } from './publish.server';
import { savePublicDesign } from './design.server';
import { savePrivateDesign } from '../private-events/server/events';
import { asCaller } from '../private-events/server/command';
import { isRecordKey } from '@atcute/lexicons/syntax';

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

export const saveDesign = command(
	v.strictObject({
		did: v.string(),
		rkey: v.pipe(
			v.string(),
			v.check((key) => isRecordKey(key))
		),
		cid: v.string(),
		privateEvent: v.boolean(),
		pin: v.nullable(v.strictObject({ uri: v.string(), cid: v.string() }))
	}),
	async ({ did, rkey, cid, privateEvent, pin }) => {
		const { client, repo } = account(did);
		if (privateEvent)
			return asCaller((caller) => {
				if (caller.did !== repo) error(403, 'Account changed.');
				return savePrivateDesign(caller, rkey, cid, pin);
			});
		return savePublicDesign(client, repo, rkey, cid, pin);
	}
);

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
			return [
				{
					uri,
					cid,
					artwork: artwork(repo, value.tile),
					name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 100) : pointer.rkey
				}
			];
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
