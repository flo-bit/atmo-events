import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CODEC_RAW, create, toString } from '@atcute/cid';

// A real 1x1 PNG, unrelated to any template artwork. TEST_COVER_FILE replaces it
// with a realistic synthetic JPEG, PNG or WebP of the same kind.
const types = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const file = process.env.TEST_COVER_FILE;
const type = file ? types[file.split('.').pop().toLowerCase()] : 'image/png';
assert(type, 'TEST_COVER_FILE must be a JPEG, PNG or WebP file');
const png = file
	? readFileSync(file)
	: Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
			'base64'
		);
export const coverCid = toString(await create(CODEC_RAW, png));
export const visuals = {
	theme: { accentColor: 'violet' },
	media: [
		{
			role: 'thumbnail',
			content: { $type: 'blob', ref: { $link: coverCid }, size: png.length, mimeType: type }
		}
	]
};

export async function picture(route, path, version) {
	const request = route.request();
	const url = new URL(request.url());
	assert.equal(decodeURIComponent(url.pathname), `${path}/picture/${coverCid}`);
	assert.equal(url.search, '');
	assert.equal(await request.headerValue('x-atmo-event-cid'), version);
	assert.equal(await request.headerValue('referer'), null);
	assert.equal(request.frame(), request.frame().page().mainFrame());
	if (path.startsWith('/invite/'))
		assert((await request.headerValue('cookie'))?.includes('fixture_pending=1'));
	return route.fulfill({ contentType: type, body: png });
}

export async function checkCover(frame) {
	const image = frame.locator('img.cover');
	await image.waitFor({ state: 'attached', timeout: 8000 });
	const bytes = await image.evaluate(async (img) => {
		if (!img.src.startsWith('blob:') || !document.documentElement.hasAttribute('data-accent'))
			return '';
		return new Uint8Array(await (await fetch(img.src)).arrayBuffer()).toBase64();
	});
	assert(Buffer.from(bytes, 'base64').equals(png), 'Cover bytes differ');
}
