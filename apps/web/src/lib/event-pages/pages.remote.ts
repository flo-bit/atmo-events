import { command, getRequestEvent } from '$app/server';
import { error } from '@sveltejs/kit';
import { TILE_COLLECTION } from '@atmo-dev/kit/tiles-data';
import * as v from 'valibot';
import { getAuth } from '../atproto/server/oauth';
import { pinned } from './page';
import { creatorAllowed } from './creators';
import { maxFiles, maxScreenshots, maxCategories } from './folder';
import { invitationChoice, publishPage } from './publish.server';
import { savePublicDesign } from './design.server';
import { previewChange } from './link-preview.server';
import { currentPreset, listPresets } from './presets.server';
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
		linkPreview: v.optional(previewChange),
		pin: v.nullable(v.strictObject({ uri: v.string(), cid: v.string() }))
	}),
	async ({ did, rkey, cid, privateEvent, pin, linkPreview }) => {
		const { client, repo } = account(did);
		if (linkPreview && (privateEvent || (!pin && linkPreview.mode !== 'default')))
			error(400, 'Preview unavailable.');
		if (pin) {
			const pointer = pinned(pin, repo);
			if (!pointer) error(400, 'Unsupported invitation publisher.');
			if (pointer.did !== repo) {
				if (
					privateEvent &&
					Reflect.get(await import('@atmo-dev/kit/tiles'), 'TILE_TRUSTED_PUBLISHER_VERSION') !== 1
				)
					error(403, 'Private presets unavailable.');
				if (!(await currentPreset(pin))) error(409, 'This preset has changed.');
			} else {
				const found = await client.get('com.atproto.repo.getRecord', {
					params: { repo, collection: TILE_COLLECTION, rkey: pointer.rkey }
				});
				if (
					!found.ok ||
					found.data.uri !== pin.uri ||
					found.data.cid !== pin.cid ||
					!invitationChoice(repo, { ...pin, value: found.data.value })
				)
					error(409, 'This invitation has changed.');
			}
		}
		if (privateEvent)
			return asCaller((caller) => {
				if (caller.did !== repo) error(403, 'Account changed.');
				return savePrivateDesign(caller, rkey, cid, pin);
			});
		return savePublicDesign(client, repo, rkey, cid, pin, linkPreview);
	}
);

export const presetPages = command(v.strictObject({ did: v.string() }), async ({ did }) => {
	const { repo } = account(did);
	return listPresets(repo);
});

export const ownPages = command(
	v.object({ did: v.string(), cursor: v.optional(v.string()) }),
	async ({ did, cursor }) => {
		const { client, repo } = account(did);
		const seen = new Set<string>();
		const choices = [];
		for (let i = 0; i < 4; i++) {
			if (cursor) seen.add(cursor);
			const response = await client.get('com.atproto.repo.listRecords', {
				params: { repo, collection: TILE_COLLECTION, limit: 50, cursor }
			});
			if (!response.ok) error(502, 'Pages unavailable.');
			for (const record of response.data.records) {
				const choice = invitationChoice(repo, record);
				if (choice) choices.push(choice);
			}
			cursor = response.data.cursor;
			if (cursor && seen.has(cursor)) error(502, 'Could not load more templates.');
			if (choices.length || !cursor) break;
		}
		return { choices, cursor, allowed: await canPublish() };
	}
);

export const uploadPage = command(
	v.strictObject({
		did: v.string(),
		name: v.string(),
		scopes: v.array(v.string()),
		categories: v.optional(v.pipe(v.array(v.string()), v.maxLength(maxCategories))),
		screenshots: v.optional(
			v.pipe(
				v.array(v.strictObject({ src: v.string(), sizes: v.optional(v.string()) })),
				v.maxLength(maxScreenshots)
			)
		),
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
