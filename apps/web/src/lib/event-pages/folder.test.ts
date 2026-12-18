import { describe, expect, it, vi } from 'vitest';
import type { Client } from '@atcute/client';
import { CODEC_DCBOR, CODEC_RAW, create, toString } from '@atcute/cid';
import { encode } from '@atcute/cbor';
import { checkFolder, pageScopes, readFolder } from './folder';
import { artwork, invitationChoice, publishPage } from './publish.server';

const repo = 'did:plc:hosthosthosthosthosthost';
const uri = `at://${repo}/ing.dasl.masl/page`;
const bytes = new TextEncoder().encode('<p>Party</p>');
const folder = { name: 'Party', scopes: pageScopes, files: [{ path: 'index.html', bytes }] };

describe('public folder publication', () => {
	it('accepts the exact optional event read declaration without changing RSVP scopes', () => {
		const read = 'repo:community.lexicon.calendar.event?action=read';
		expect(pageScopes[2]).toBe(read);
		for (const scopes of [[], pageScopes.slice(0, 2), [read], pageScopes])
			expect(checkFolder({ ...folder, scopes }).scopes).toEqual(scopes);
		for (const scopes of [
			[read, read],
			['blob:image/*'],
			['repo:community.lexicon.calendar.event?action=read_self']
		])
			expect(() => checkFolder({ ...folder, scopes })).toThrow();
	});
	it('extracts manifest declarations, strips the chosen directory and rejects accidental files', async () => {
		function file(name: string, body: string) {
			return Object.assign(new File([body], name.split('/').pop()!), {
				webkitRelativePath: `demo/${name}`
			});
		}
		const files = [
			file('.DS_Store', 'metadata'),
			file('subfolder/.DS_Store', 'metadata'),
			file('Thumbs.db', 'metadata'),
			file('desktop.ini', 'metadata'),
			file('index.html', '<p>Party</p>'),
			file(
				'manifest.json',
				JSON.stringify({ name: 'Party', protocols: { atproto: { scopes: pageScopes } } })
			)
		];
		expect(await readFolder(files as unknown as FileList)).toEqual({
			...folder,
			categories: ['event-invitation']
		});
		await expect(
			readFolder([...files, file('.env', 'secret')] as unknown as FileList)
		).rejects.toThrow();
		for (const path of [
			'.DS_Store',
			'.env',
			'../x.js',
			'node_modules/a.js',
			'index.html',
			'secret.txt',
			'/etc/passwd',
			'x?name.js'
		]) {
			expect(() => checkFolder({ ...folder, files: [...folder.files, { path, bytes }] })).toThrow();
		}
		expect(() => checkFolder({ ...folder, scopes: ['repo:other.any.write'] })).toThrow();
	});
	it('preserves local screenshots, auto-tags and rejects unsupported paths and metadata', () => {
		const shot = { src: '/preview.webp', sizes: '640x320' };
		const input = {
			...folder,
			files: [...folder.files, { path: 'preview.webp', bytes }],
			categories: ['art'],
			screenshots: [shot]
		};
		expect(checkFolder(input)).toMatchObject({
			categories: ['art', 'event-invitation'],
			screenshots: [shot]
		});
		for (const src of [
			'//other/preview.webp',
			'https://other/preview.webp',
			'/%2e%2e/preview.webp',
			'/preview.webp?x',
			'/missing.webp',
			'/index.html'
		])
			expect(() => checkFolder({ ...input, screenshots: [{ src }] })).toThrow();
		expect(() => checkFolder({ ...input, screenshots: [{ ...shot, sizes: '640x0' }] })).toThrow();
	});
	it('only lists the exact invitation category, not requested permissions', async () => {
		const cid = toString(await create(CODEC_DCBOR, bytes));
		const choice = (categories: unknown) =>
			invitationChoice(repo, {
				uri,
				cid,
				value: {
					$type: 'ing.dasl.masl',
					tile: { name: 'Dinner', categories, protocols: { atproto: { scopes: pageScopes } } }
				}
			});
		for (const tags of [
			undefined,
			'event-invitation',
			['Event-invitation'],
			['event-invitations'],
			['event-invitation ']
		])
			expect(choice(tags)).toBeNull();
		expect(choice(['art', 'event-invitation'])).toMatchObject({ name: 'Dinner', uri, cid });
	});
	it('uses a public preview.webp blob for the gallery, never a remote screenshot URL', async () => {
		const cid = toString(await create(CODEC_RAW, bytes));
		const tile = { screenshots: [{ src: 'https://example.invalid/preview.webp' }] };
		expect(artwork(repo, tile)).toBeUndefined();
		const preview = { src: { ref: { $link: cid } }, 'content-type': 'image/webp' };
		expect(artwork(repo, { ...tile, resources: { '/preview.webp': preview } })).toContain(
			`/img/feed_thumbnail/plain/${repo}/${cid}@webp`
		);
	});
	it('uses blob, manifest and record CIDs in their respective positions', async () => {
		const raw = toString(await create(CODEC_RAW, bytes));
		let cid = '';
		const blob = {
			$type: 'blob',
			ref: { $link: raw },
			mimeType: 'application/octet-stream',
			size: bytes.length
		};
		const post = vi
			.fn()
			.mockResolvedValueOnce({ ok: true, data: { blob } })
			.mockImplementationOnce(async (_method, { input }) => {
				cid = toString(await create(CODEC_DCBOR, encode(input.record) as Uint8Array<ArrayBuffer>));
				return { ok: true, data: { uri, cid } };
			});
		const saved = await publishPage({ post } as unknown as Client, repo, folder);
		expect(saved).toEqual({
			uri,
			cid,
			name: folder.name
		});
		const input = post.mock.calls[1][1].input;
		expect(input.collection).toBe('ing.dasl.masl');
		expect(input.record.tile).toEqual({
			name: 'Party',
			categories: ['event-invitation'],
			protocols: { atproto: { scopes: pageScopes } },
			resources: { '/': { src: blob, 'content-type': 'text/html' } }
		});
		expect(input.record.cid).toEqual(
			toString(await create(CODEC_DCBOR, encode(input.record.tile) as Uint8Array<ArrayBuffer>))
		);
		expect(input.record.cid).not.toEqual(cid);
		post.mockResolvedValueOnce({ ok: true, data: { blob: { ...blob, size: 0 } } });
		await expect(publishPage({ post } as unknown as Client, repo, folder)).rejects.toThrow();
		expect(post).toHaveBeenCalledTimes(3);
	});
});
