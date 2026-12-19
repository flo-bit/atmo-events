import { error } from '@sveltejs/kit';
import { command, getRequestEvent } from '$app/server';
import * as v from 'valibot';
import type { Client } from '@atcute/client';
import type { Did } from '@atcute/lexicons';
import { eventPage, pinned } from '../event-pages/page';
import { isDeepStrictEqual } from 'node:util';
import { isOpenGraph, updatePreview } from '../event-pages/link-preview.server';
import { creatorAllowed } from '../event-pages/creators';
import { EVENT_COLLECTION } from '../private-events/ids';
import { allowedCollections } from './settings';
import { getAuth } from './server/oauth';

async function assertWritePermission(collection: string, action: 'create' | 'update' | 'delete') {
	if (
		collection === 'app.bsky.feed.post' &&
		!(await getAuth().api.can({ type: 'repo', collection, action }))
	) {
		error(403, 'Bluesky posting permission is required');
	}
}

const collectionSchema = v.picklist(allowedCollections);

function checkedRecord(
	input: { collection: string; record: Record<string, unknown> },
	did: string
) {
	if (input.collection !== EVENT_COLLECTION) return input.record;
	if (
		input.record.atmoLinkPreview !== undefined ||
		(Array.isArray(input.record.media) && input.record.media.some(isOpenGraph))
	)
		error(400, 'Use the invitation design page.');
	if (input.record.atmoPage === undefined) return input.record;
	if (!creatorAllowed(did)) error(403, 'Custom pages are unavailable.');
	const page = eventPage(input.record, did);
	if (!page || pinned(page, did)?.did !== did)
		error(400, 'Choose a preset on the invitation design page.');
	return { ...input.record, atmoPage: page };
}

// Only pinned or OG edits need a read. Presets and pins outside the rollout can only
// be echoed. A preview is always recovered from the guarded live version.
async function checkedPut(
	client: Client,
	repo: Did,
	input: {
		collection: string;
		rkey?: string;
		record: Record<string, unknown>;
		editing?: { cid: string };
	}
) {
	if (input.collection !== EVENT_COLLECTION) return { record: input.record };
	const submitted = Array.isArray(input.record.media) ? input.record.media.filter(isOpenGraph) : [];
	if (!submitted.length && input.record.atmoPage === undefined)
		return { record: checkedRecord(input, repo) };
	const publisher = pinned(input.record.atmoPage, repo)?.did;
	const own =
		input.record.atmoPage === undefined ||
		(creatorAllowed(repo) && (!publisher || publisher === repo));
	const record = { ...input.record };
	// Full-record editors can echo this field. Only restore it from the live record below.
	delete record.atmoLinkPreview;
	if (own && record.atmoPage !== undefined) {
		const page = eventPage(record, repo);
		if (!page) error(400, 'Choose a supported invitation.');
		record.atmoPage = page;
	}
	const key = { repo, collection: EVENT_COLLECTION, rkey: input.rkey || 'self' } as const;
	const found = await client.get('com.atproto.repo.getRecord', { params: key });
	if (!found.ok) {
		if (found.data.error === 'RecordNotFound') {
			if (own && !input.editing && !submitted.length && input.record.atmoLinkPreview === undefined)
				return { record, swapRecord: null };
			error(403, 'Custom pages are unavailable.');
		}
		error(502, 'Could not verify the current event.');
	}
	if (
		!found.data.cid ||
		found.data.uri !== `at://${repo}/${EVENT_COLLECTION}/${key.rkey}` ||
		(input.editing && input.editing.cid !== found.data.cid)
	)
		error(409, 'Reload this event.');
	const previous = eventPage(found.data.value, repo);
	const proposed = eventPage(input.record, repo);
	if (previous && previous.uri === proposed?.uri && previous.cid === proposed.cid) {
		record.atmoPage = found.data.value.atmoPage;
	} else if (!own) error(403, 'Custom pages are unavailable.');
	// Kit echoes other media, but an older editor can omit the OG slots. Restore
	// omissions from the live version; never accept an added or changed pointer.
	const stored = found.data.value;
	const media = Array.isArray(stored.media) ? stored.media : [];
	if (submitted.length && !isDeepStrictEqual(submitted, media.filter(isOpenGraph)))
		error(409, 'Reload this event.');
	if (!submitted.length && media.some(isOpenGraph)) {
		const merged = Array.isArray(record.media) ? record.media.slice() : [];
		media.forEach((item, i) => {
			if (isOpenGraph(item)) merged.splice(i, 0, item);
		});
		record.media = merged;
	}
	if (stored.atmoLinkPreview !== undefined) {
		record.atmoLinkPreview = stored.atmoLinkPreview;
		await updatePreview(client, repo, key.rkey, record);
	}
	if (Array.isArray(record.media) && record.media.length > 16) error(409, 'Too many event images.');
	return { record, swapRecord: found.data.cid };
}

// AT Protocol rkey: TID, 'self', or other valid record keys (alphanumeric, dash, underscore, dot)
const rkeySchema = v.optional(v.pipe(v.string(), v.regex(/^[a-zA-Z0-9._:~-]{1,512}$/)));

export const putRecord = command(
	v.object({
		editing: v.optional(v.object({ did: v.string(), rkey: v.string(), cid: v.string() })),
		collection: collectionSchema,
		rkey: rkeySchema,
		record: v.record(v.string(), v.unknown())
	}),
	async (input) => {
		const { locals } = getRequestEvent();
		if (!locals.client || !locals.did) error(401, 'Not authenticated');

		const { editing } = input;
		if (
			editing &&
			(editing.did !== locals.did ||
				editing.rkey !== input.rkey ||
				input.collection !== EVENT_COLLECTION)
		)
			error(409, 'Reload this event.');
		await assertWritePermission(input.collection, 'update');
		const response = await locals.client.post('com.atproto.repo.putRecord', {
			input: {
				collection: input.collection,
				repo: locals.did,
				rkey: input.rkey || 'self',
				...(await checkedPut(locals.client, locals.did, input)),
				...(editing && { swapRecord: editing.cid })
			}
		});

		if (!response.ok && editing && response.data.error === 'InvalidSwap')
			error(409, 'This event changed. Reload before editing.');
		if (!response.ok) error(response.status, 'Saving record failed');
		return response.data;
	}
);

export const createRecord = command(
	v.object({
		collection: collectionSchema,
		rkey: rkeySchema,
		record: v.record(v.string(), v.unknown())
	}),
	async (input) => {
		const { locals } = getRequestEvent();
		if (!locals.client || !locals.did) error(401, 'Not authenticated');

		await assertWritePermission(input.collection, 'create');
		const response = await locals.client.post('com.atproto.repo.createRecord', {
			input: {
				collection: input.collection,
				repo: locals.did,
				...(input.rkey ? { rkey: input.rkey } : {}),
				record: checkedRecord(input, locals.did)
			}
		});

		if (!response.ok) error(response.status, 'Creating record failed');
		return response.data;
	}
);

export const deleteRecord = command(
	v.object({
		collection: collectionSchema,
		rkey: rkeySchema
	}),
	async (input) => {
		const { locals } = getRequestEvent();
		if (!locals.client || !locals.did) error(401, 'Not authenticated');

		await assertWritePermission(input.collection, 'delete');
		const response = await locals.client.post('com.atproto.repo.deleteRecord', {
			input: {
				collection: input.collection,
				repo: locals.did,
				rkey: input.rkey || 'self'
			}
		});

		if (!response.ok) error(response.status, 'Deleting record failed');
		return { ok: true };
	}
);

export const uploadBlob = command(
	v.object({
		bytes: v.array(v.number()),
		mimeType: v.string()
	}),
	async (input) => {
		const { locals } = getRequestEvent();
		if (!locals.client || !locals.did) error(401, 'Not authenticated');

		// Page binaries go only through uploadPage, never the editor's media endpoint.
		if (!input.mimeType.toLowerCase().startsWith('image/')) error(400, 'Expected an image.');
		const blob = new Blob([new Uint8Array(input.bytes)], { type: input.mimeType });

		const response = await locals.client.post('com.atproto.repo.uploadBlob', {
			params: { repo: locals.did },
			input: blob
		});

		if (!response.ok) error(500, 'Upload failed');

		return response.data.blob as {
			$type: 'blob';
			ref: { $link: string };
			mimeType: string;
			size: number;
		};
	}
);
