// Exercise the web app's real save, including its PNG validator and CAS, with an
// in-memory host repository. SvelteKit's own encoder runs in the browser fixture.
import assert from 'node:assert/strict';
import { CODEC_RAW, create, toString } from '@atcute/cid';
import { parse_remote_arg } from '../node_modules/@sveltejs/kit/src/runtime/shared.js';
import { parse } from 'valibot';

export async function designPreviewFixture(server, fixture, tile, hash) {
	const { savePublicDesign } = await server.ssrLoadModule('/src/lib/event-pages/design.server.ts');
	const { linkPreview, previewChange } = await server.ssrLoadModule(
		'/src/lib/event-pages/link-preview.server.ts'
	);
	const {
		did,
		rkey,
		details: { uri, value }
	} = fixture;
	let record = value;
	const writes = [],
		uploads = [];
	const client = {
		async get(method, { params }) {
			assert.equal(method, 'com.atproto.repo.getRecord');
			assert.deepEqual(params, { repo: did, rkey, collection: value.$type });
			return { ok: true, data: { uri, cid: fixture.cid, value: record } };
		},
		async post(method, { input }) {
			if (method === 'com.atproto.repo.uploadBlob') {
				assert(input instanceof File && input.name === 'preview.png' && input.type === 'image/png');
				const bytes = Buffer.from(await input.arrayBuffer());
				const cid = toString(await create(CODEC_RAW, bytes));
				uploads.push(bytes);
				return {
					ok: true,
					data: {
						blob: { $type: 'blob', mimeType: input.type, ref: { $link: cid }, size: bytes.length }
					}
				};
			}
			assert.equal(method, 'com.atproto.repo.putRecord');
			assert.equal(input.swapRecord, fixture.cid);
			record = input.record;
			fixture.cid = await hash(record);
			writes.push(record);
			return { ok: true, data: { uri, cid: fixture.cid } };
		}
	};
	return {
		writes,
		uploads,
		async save(payload) {
			const input = parse_remote_arg(payload);
			assert(!input.privateEvent && !fixture.privateEvent);
			assert.equal(input.did, did);
			assert.equal(input.rkey, rkey);
			assert.deepEqual(input.pin, { uri: tile.uri, cid: tile.cid });
			const change = parse(previewChange, input.linkPreview);
			const cid = await savePublicDesign(client, did, rkey, input.cid, input.pin, change);
			const preview = await linkPreview(did, rkey, record);
			fixture.pin = record.atmoPage;
			fixture.linkPreview = preview;
			if (change.mode === 'default') {
				assert.equal(preview, null);
				assert.deepEqual(record.media, value.media);
			} else {
				assert.equal(preview.mode, change.mode);
				const media = record.media.filter((item) => item.role === 'opengraph');
				assert.equal(media.length, 1);
				assert(preview.url.endsWith(`?cid=${media[0].content.ref.$link}`));
			}
			return cid;
		}
	};
}
