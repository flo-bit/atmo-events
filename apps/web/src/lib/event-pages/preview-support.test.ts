import { encode } from '@atcute/cbor';
import { CODEC_DCBOR, CODEC_RAW, create, toString } from '@atcute/cid';
import type { Client } from '@atcute/client';
import { describe, expect, it } from 'vitest';
import { pageScopes } from './folder';
import { presetPublisher, type Choice } from './page';
import { supportsLinkPreview } from './preview-support';
import { invitationChoice, publishPage } from './publish.server';

const host = 'did:plc:hosthosthosthosthosthost';
const uri = `at://${host}/ing.dasl.masl/page`;
const cid = 'bafyreiabpcmxpejxzsfqluyzlqha7p36khybyh7wkqi6xd545ghl6hknry';
const preset = `at://${presetPublisher}/ing.dasl.masl/3n4yhy4sjss23`;
const file = (path: string, text: string) => ({ path, bytes: new TextEncoder().encode(text) });
const index = file('index.html', '<main></main>');
const renderer = file('renderer.js', 'export {party as draw};\n');
const page = file(
	'page.js',
	`const {draw} = await import('./renderer.js');
if (used || type !== 'render-preview' || width !== 1200 || height !== 630 ||
    !requestId) return;
sendData({type:'preview-image', requestId, image});`
);
const folder = { name: 'Bloom', scopes: pageScopes, files: [index, page, renderer] };

describe('public link preview defaults', () => {
	it('requires both the exact publisher URI and verified record CID even with a hint', () => {
		expect(supportsLinkPreview({ uri: preset, cid }, host)).toBe(true);
		const choice: Choice = { name: 'Bloom', uri: preset, cid, supportsPreview: true };
		for (const change of [
			{ uri: preset + 'x' },
			{ uri: preset.replace('ing.dasl.masl', 'other.collection') },
			{ cid: 'bafyreib4eyokfwfsvjkalygyklmqdaxsk6pm4lgv3xiiosukbtwmfav37a' },
			{ cid: 'bafyreib7j2pgxq6o2srb2fxy4mwepp6pgli57vxazo4wiimwh4jgxcqazi' }
		])
			expect(supportsLinkPreview({ ...choice, ...change }, host)).toBe(false);
	});

	it('uses hints only on valid host-owned choices', () => {
		const choice: Choice = { name: 'Bloom', uri, cid, artwork: '/preview.webp' };
		expect(supportsLinkPreview(choice, host)).toBe(false);
		choice.supportsPreview = true;
		expect(supportsLinkPreview(choice, host)).toBe(true);
		expect(supportsLinkPreview(choice, 'did:web:other.example')).toBe(false);
		expect(supportsLinkPreview({ ...choice, cid: 'broken' }, host)).toBe(false);
	});

	it('recognizes the builder bridge and draw export together, not names, scopes or keywords', () => {
		expect(supportsLinkPreview(folder, host)).toBe(true);
		for (const files of [
			[index, page],
			[index, renderer],
			[index, page, file('renderer.js', 'draw()')],
			[index, renderer, file('page.js', 'render-preview')]
		])
			expect(supportsLinkPreview({ ...folder, files }, host)).toBe(false);
	});

	it('derives discovery hints from the known page blob and renderer without trusting tile flags', () => {
		const script = {
			'content-type': 'text/javascript',
			src: { ref: { $link: 'bafkreib5q4mx67bh2aewrto3ux6tekibc67htbcwzkyf222khmg7cfopxq' } }
		};
		const choice = (resources: unknown) =>
			invitationChoice(host, {
				uri,
				cid,
				value: {
					$type: 'ing.dasl.masl',
					tile: { categories: ['event-invitation'], supportsPreview: true, resources }
				}
			});
		expect(choice({ '/page.js': script, '/renderer.js': script })).toMatchObject({
			supportsPreview: true
		});
		for (const resources of [
			{},
			{ '/page.js': script },
			{ '/page.js': { ...script, src: undefined }, '/renderer.js': script },
			{ '/page.js': script, '/renderer.js': { ...script, 'content-type': 'text/plain' } }
		])
			expect(choice(resources)).not.toHaveProperty('supportsPreview');
	});

	it('returns a hint after publication without adding it to the record', async () => {
		const client = {
			async post(
				_method: string,
				{ input }: { input: Uint8Array<ArrayBuffer> | { record: Record<string, unknown> } }
			) {
				if (input instanceof Uint8Array)
					return {
						ok: true,
						data: {
							blob: {
								ref: { $link: toString(await create(CODEC_RAW, input)) },
								size: input.length,
								mimeType: 'application/octet-stream'
							}
						}
					};
				expect(JSON.stringify(input.record)).not.toContain('supportsPreview');
				return {
					ok: true,
					data: {
						uri,
						cid: toString(
							await create(CODEC_DCBOR, encode(input.record) as Uint8Array<ArrayBuffer>)
						)
					}
				};
			}
		} as unknown as Client;
		const saved = await publishPage(client, host, folder);
		expect(supportsLinkPreview(saved, host)).toBe(true);
	});
});
