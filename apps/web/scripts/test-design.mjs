// Disposable TLS + intercepted public reads, no OAuth or external PDS requests.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build, createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { CODEC_DCBOR, CODEC_RAW, create, toString } from '@atcute/cid';
import { encode } from '@atcute/cbor';

import { checkCover, picture, visuals } from './cover-fixture.mjs';
import { designPreviewFixture } from './design-preview-fixture.mjs';

const covers = process.env.TEST_COVER === '1';
const fullGallery = process.env.TEST_GALLERY === '1';
const folderPreview = process.env.TEST_FOLDER_PREVIEW;
if (folderPreview) assert.match(folderPreview, /^[a-z0-9-]+$/);
const renderer = process.env.TEST_LINK_PREVIEW;
if (renderer) assert.match(renderer, /^[a-z0-9-]+$/);
const [runtime, dist, proof] = process.argv.slice(2);
const { servers } = await import(resolve(runtime, 'test/servers.mjs'));
const cleanup = new AsyncDisposableStack();
const host = 'did:plc:hosthosthosthosthosthost';
const publisher = 'did:plc:b63bmauox6z5rbibwrhxrdnw';
const hash = async (value) => toString(await create(CODEC_DCBOR, encode(value)));
const tiles = new Map(),
	blobs = new Map(),
	choices = [];
try {
	const { port, pin } = await servers(cleanup, false);
	const domain = `load.plus.localhost:${port}`;
	const root = process.cwd();
	const config = {
		root,
		mode: 'event-page-fixture',
		configFile: false,
		envDir: false,
		publicDir: false,
		cacheDir: '.svelte-kit/test-design',
		define: {
			'import.meta.env.VITE_EVENT_TILES': '"1"',
			'import.meta.env.VITE_PRIVATE_EVENT_TILES': '"1"',
			'import.meta.env.VITE_GUEST_RESPONSES': '"1"',
			'import.meta.env.VITE_PRIVATE_INVITATION_HOST': JSON.stringify(host),
			'import.meta.env.VITE_EVENT_TILE_CREATORS': JSON.stringify(host),
			'import.meta.env.VITE_EVENT_TILE_DOMAIN': JSON.stringify(domain)
		}
	};
	const server = await createServer({
		...config,
		appType: 'custom',
		server: { host: '127.0.0.1', port: 0, hmr: false },
		resolve: {
			alias: {
				'#lib': resolve('src/lib'),
				'$app/env/public': resolve('src/lib/atproto/test-env-public.ts')
			}
		}
	});
	cleanup.defer(() => server.close());
	await server.listen();
	const origin = server.resolvedUrls.local[0];
	const { publishPage, invitationChoice } = await server.ssrLoadModule(
		'/src/lib/event-pages/publish.server.ts'
	);
	const { readFolder } = await server.ssrLoadModule('/src/lib/event-pages/folder.ts');
	const gallery = folderPreview
		? []
		: fullGallery
			? ['bloom', 'liquid', 'postcard', 'signal', 'confetti', 'magazine', 'lucid', 'trace']
			: ['orchard', renderer || 'phase', 'wish', 'cipher'];
	const presetCount = fullGallery ? gallery.length : 2;
	for (const key of gallery) {
		const author = choices.length < presetCount ? publisher : host;
		const path = resolve(dist, key);
		const files = await Promise.all(
			(await readdir(path)).map(
				async (name) => new File([await readFile(resolve(path, name))], name)
			)
		);
		const folder = await readFolder(files, (file) => key + '/' + file.name);
		const saved = await publishPage(
			{
				async post(method, { input }) {
					if (method === 'com.atproto.repo.uploadBlob') {
						const cid = toString(await create(CODEC_RAW, input));
						blobs.set(cid, input);
						return {
							ok: true,
							data: {
								blob: {
									ref: { $link: cid },
									mimeType: 'application/octet-stream',
									size: input.length
								}
							}
						};
					}
					assert.equal(method, 'com.atproto.repo.createRecord');
					const record = {
						uri: `at://${author}/ing.dasl.masl/${key}`,
						cid: await hash(input.record),
						value: input.record
					};
					tiles.set(key, record);
					return { ok: true, data: record };
				}
			},
			author,
			folder
		);
		const choice = invitationChoice(author, tiles.get(key));
		assert.equal(choice.cid, saved.cid);
		assert(choice.artwork);
		choices.push({ ...choice, artwork: `/${key}.webp` });
	}
	const built = await build({
		...config,
		build: {
			write: false,
			minify: false,
			rollupOptions: { input: '/entry.js', output: { entryFileNames: 'entry.js' } }
		},
		resolve: { dedupe: ['svelte', 'bits-ui'] },
		plugins: [
			svelte(),
			tailwindcss(),
			{
				name: 'mock-services',
				enforce: 'pre',
				resolveId(id) {
					if (['../contrail', './pages.remote', '@svelte-atproto/oauth/client'].includes(id))
						return '\0services';
					if (id === '/entry.js') return resolve('entry.js');
				},
				load(id) {
					if (id === '\0services')
						return `import {stringify_command_arg} from '/node_modules/@sveltejs/kit/src/runtime/shared.js';
							export const presetPages=async()=>${JSON.stringify(choices.slice(0, presetCount))};
							export const ownPages=async()=>({choices:${JSON.stringify(choices.slice(presetCount))},allowed:true});
							export const saveDesign=async input=>window.saveFixture(await stringify_command_arg(input));
							export const notifyContrailOfUpdate=()=>{};
							export const uploadPage=()=>{window.unexpectedPublish=true;throw Error('Unexpected publish')};
							export {uploadPage as requestPermissions};`;
					if (id === resolve('entry.js'))
						return `import {mount} from 'svelte';import './src/app.css';import Design from './src/lib/event-pages/InvitationDesign.svelte';mount(Design,{target:document.body,props:window.fixture});`;
				}
			}
		]
	});
	const assets = new Map(built.output.map((item) => ['/' + item.fileName, item]));
	const css = [...assets.keys()]
		.filter((name) => name.endsWith('.css'))
		.map((name) => `<link rel="stylesheet" href="${name}">`)
		.join('');
	const browser = await chromium.launch({
		chromiumSandbox: true,
		args: [
			'--no-proxy-server',
			`--ignore-certificate-errors-spki-list=${pin}`,
			'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE *.localhost, EXCLUDE 127.0.0.1'
		]
	});
	cleanup.defer(() => browser.close());
	let body = '';
	server.middlewares.use((request, response) => {
		response.setHeader('content-type', 'text/html');
		response.end(body);
	});
	for (const privateEvent of [false, true]) {
		const page = await browser.newPage({ viewport: { width: 1152, height: 1024 } });
		const rkey = 'dinner',
			collection = 'community.lexicon.calendar.event';
		const space = `at:space/${host}/community.lexicon.calendar.collection/${rkey}`;
		const uri = privateEvent
			? `${space}/${host}/${collection}/${rkey}`
			: `at://${host}/${collection}/${rkey}`;
		const value = {
			$type: collection,
			name: 'Autumn Social',
			startsAt: '2030-10-12T18:00:00Z',
			description: 'Join us for dinner and live music.',
			locations: [{ name: 'The Loft', locality: 'Berlin' }],
			...(covers && visuals)
		};
		const fixture = {
			did: host,
			rkey,
			cid: await hash(value),
			privateEvent,
			pin: fullGallery ? { uri: choices[0].uri, cid: choices[0].cid } : null,
			details: { uri, value, ...(privateEvent && { space }) }
		};
		const store =
			!folderPreview && renderer && !privateEvent
				? await designPreviewFixture(server, fixture, tiles.get(renderer), hash)
				: null;
		const requests = [];
		const errors = [];
		await page.exposeBinding('saveFixture', async ({ frame }, payload) => {
			try {
				assert(frame === page.mainFrame() && store);
				return await store.save(payload);
			} catch (e) {
				errors.push(String(e));
				throw e;
			}
		});
		await page.exposeFunction('observeRequest', (payload) => requests.push(payload));
		await page.addInitScript(() => {
			window.contexts = [];
			addEventListener('message', ({ data }) => {
				if (
					data?.action === 'tiles-protocol-down-data-payload' &&
					data.payload?.type === 'render-preview' &&
					document.querySelector('main')
				)
					void window.observeRequest(data.payload);
			});
			addEventListener('message', ({ data }) => {
				if (data?.action === 'tiles-protocol-down-atproto-context')
					window.contexts.push(data.payload);
			});
		});
		const firstRecord = Promise.withResolvers();
		const release = Promise.withResolvers();
		let loads = 0;
		let transfers = 0;
		page.on('pageerror', (e) => {
			errors.push(e.message);
			console.error(e.message);
		});
		const documentBody = () =>
			`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">${css}<body class="atmo zinc pink light"><script>window.fixture=${JSON.stringify(fixture)}</script><script type="module" src="/entry.js"></script>`;
		body = documentBody();
		await page.route('**/*', async (route) => {
			const url = new URL(route.request().url());
			const headers = { 'access-control-allow-origin': '*' };
			if (url.href === origin) return route.continue();
			if (url.origin + '/' === origin) {
				if (store && url.pathname + url.search === fixture.linkPreview?.url)
					return route.fulfill({ contentType: 'image/png', body: store.uploads.at(-1) });
				if (covers && url.pathname.includes('/picture/')) {
					if (
						!privateEvent &&
						(await route.request().headerValue('if-none-match')) ===
							`"${visuals.media[0].content.ref.$link}"`
					)
						return route.fulfill({ status: 304 });
					transfers++;
					return picture(
						route,
						`/p/${host}/${privateEvent ? 'private' : 'e'}/${rkey}`,
						fixture.cid
					);
				}
				const asset = assets.get(url.pathname);
				if (asset)
					return route.fulfill({
						contentType: asset.type === 'chunk' ? 'text/javascript' : 'text/css',
						body: asset.code ?? asset.source
					});
				const name = url.pathname.slice(1, -5);
				if (tiles.has(name))
					return route.fulfill({
						contentType: 'image/webp',
						body: await readFile(resolve(dist, name, 'preview.webp'))
					});
			}
			if (url.hostname.endsWith('.plus.localhost') && url.port === String(port))
				return route.continue();
			if ([host, publisher].some((did) => url.href === `https://plc.directory/${did}`))
				return route.fulfill({
					headers,
					json: {
						id: url.pathname.slice(1),
						service: [
							{
								id: '#atproto_pds',
								type: 'AtprotoPersonalDataServer',
								serviceEndpoint: 'https://pds.example.com'
							}
						]
					}
				});
			if (url.hostname === 'pds.example.com' && url.pathname.endsWith('.getRecord')) {
				loads++;
				if (loads === 1 && !privateEvent) {
					firstRecord.resolve();
					await release.promise;
				}
				return route.fulfill({ headers, json: tiles.get(url.searchParams.get('rkey')) });
			}
			if (url.hostname === 'pds.example.com' && url.pathname.endsWith('.getBlob'))
				return route.fulfill({
					headers,
					contentType: 'application/octet-stream',
					body: Buffer.from(blobs.get(url.searchParams.get('cid')))
				});
			return route.abort();
		});
		await page.goto(origin);
		if (folderPreview) {
			const label = privateEvent ? 'private' : 'public';
			const button = (name) => page.getByRole('button', { name, exact: true });
			await page.getByText('No templates yet.').waitFor();
			const launched =
				process.env.TEST_STATIC_PREVIEW === '1'
					? null
					: page.waitForEvent('framenavigated', (frame) => {
							const url = new URL(frame.url());
							return (
								url.protocol === 'https:' &&
								url.hostname.endsWith('.plus.localhost') &&
								url.host !== domain &&
								url.pathname === '/'
							);
						});
			const picker = page.waitForEvent('filechooser');
			await page.getByRole('button', { name: /Drop a folder/ }).click();
			await (await picker).setFiles(resolve(dist, folderPreview));
			await button('Publish template').waitFor();
			if (privateEvent) {
				const proof = page.locator('iframe[title="Static folder preview"]');
				assert.equal(await proof.getAttribute('sandbox'), '');
				assert.equal(await page.locator('[inert] iframe').count(), 0);
				assert.equal(transfers, 0);
				await button('Preview with private details').click();
			}
			if (!launched) {
				await button('Retry live preview').waitFor();
				const fallback = page.locator('iframe[title="Static folder preview"]');
				assert.equal(await fallback.getAttribute('sandbox'), '');
				assert.match(await fallback.getAttribute('srcdoc'), /data:image\/webp;base64/);
				assert.equal(transfers + loads + requests.length, 0);
				assert.deepEqual(errors, []);
				await button('Cancel').click();
				console.log(`${label}: ${folderPreview} static fallback, no reads or render requests`);
				await page.close();
				continue;
			}
			const frame = await launched;
			await frame.getByText(value.name, { exact: false }).first().waitFor({ timeout: 8000 });
			assert.equal(await page.locator('[inert] iframe').count(), 1);
			if (covers) await checkCover(frame);
			const contexts = await frame.evaluate(() => window.contexts);
			assert(contexts.length);
			for (const context of contexts) {
				assert.deepEqual(context.scopes, []);
				assert.deepEqual(context.spaces, {});
				assert.equal(context.author, undefined);
				assert.deepEqual(context.params, {
					record: uri,
					cid: fixture.cid,
					value,
					...(privateEvent && { space })
				});
			}
			assert.deepEqual(requests, []);
			if (!privateEvent) {
				await button('Generate').click();
				const preview = page.getByRole('img', { name: 'Invitation link preview' });
				await preview.or(page.getByRole('alert')).first().waitFor({ timeout: 20000 });
				assert(await preview.isVisible(), await page.locator('body').innerText());
				assert.deepEqual(
					await preview.evaluate(async (img) => {
						await img.decode();
						return [img.naturalWidth, img.naturalHeight];
					}),
					[1200, 630]
				);
				assert.equal(requests.length, 1);
				assert.deepEqual(requests[0], {
					type: 'render-preview',
					requestId: requests[0].requestId,
					width: 1200,
					height: 630
				});
			} else assert.equal(await button('Generate').count(), 0);
			if (proof)
				await page.screenshot({
					path: resolve(proof, `${folderPreview}-folder-${label}.png`),
					fullPage: true
				});
			await button('Cancel').click();
			await page.getByText('No templates yet.').waitFor();
			// The loader's separate dock stays alive briefly to wipe the isolated origin.
			await page.locator('iframe').first().waitFor({ state: 'detached', timeout: 10000 });
			assert(frame.isDetached());
			assert.equal(loads, 0);
			assert.equal(await page.evaluate(() => !!window.unexpectedPublish), false);
			assert.deepEqual(errors, []);
			console.log(
				`${label}: ${folderPreview} memory preview, ${transfers} cover transfers, ${requests.length} render requests, canceled without publishing`
			);
			await page.close();
			continue;
		}
		const button = (name) => page.getByRole('button', { name, exact: true });
		const artwork = page.locator('img.artwork');
		const thumbnail = (index) => button(choices[index].name).locator('..').locator('img.artwork');
		const opacity = (index) => thumbnail(index).evaluate((img) => getComputedStyle(img).opacity);
		await button(choices[0].name).hover();
		await button(choices.at(-1).name).scrollIntoViewIfNeeded();
		await artwork.evaluateAll((images) => Promise.all(images.map((image) => image.decode())));
		assert.equal(await artwork.count(), gallery.length);
		assert.equal(await page.locator('iframe').count(), 0);
		assert.equal(loads + transfers + requests.length, 0);
		const started = Date.now();
		await button(choices[0].name).click();
		if (!privateEvent) {
			try {
				await Promise.race([firstRecord.promise, page.waitForTimeout(5000)]);
				assert.equal(loads, 1);
				assert.equal(await opacity(0), '1');
				if (proof) await page.screenshot({ path: resolve(proof, 'pending.png') });
			} finally {
				release.resolve();
			}
		}
		if (privateEvent) {
			await page.getByRole('button', { name: 'Preview', exact: true }).click();
			await page.getByText('This atmo.rsvp preset can send', { exact: false }).waitFor();
			assert.equal(loads, 0);
			assert.equal(transfers, 0);
			await page.getByRole('button', { name: 'Preview with private details' }).click();
		}
		const target = 1;
		const deadline = Date.now() + 30000;
		let rendered = [];
		while (Date.now() < deadline) {
			rendered = [];
			for (const f of page.frames())
				if (
					f.url().startsWith('https://') &&
					new URL(f.url()).host !== domain &&
					(await f
						.getByText(value.name, { exact: false })
						.first()
						.isVisible()
						.catch(() => false))
				)
					rendered.push(f);
			if (rendered.length >= target) break;
			await page.waitForTimeout(100);
		}
		console.log(`Event visible after ${Date.now() - started} ms`);
		await page.waitForTimeout(450);
		console.log(
			'Preview viewports:',
			await Promise.all(
				rendered.map((frame) =>
					frame.evaluate(() => [innerWidth, innerHeight, document.documentElement.scrollHeight])
				)
			)
		);
		const label = privateEvent ? 'private' : 'public';
		for (const [width, height] of [
			[1152, 1024],
			[390, 844]
		]) {
			await page.setViewportSize({ width, height });
			if (!privateEvent) {
				await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
				await page.waitForTimeout(200);
				await page.evaluate(() => window.scrollTo(0, 0));
			}
			await page.waitForTimeout(300);
			if (!privateEvent) {
				const cards = await page.locator('.small.ready .screen').evaluateAll((screens) =>
					screens.map((screen) => {
						const { width, height } = screen.getBoundingClientRect();
						return Math.abs(width - height * 2) < 1 && getComputedStyle(screen).opacity === '1';
					})
				);
				assert.deepEqual(cards, [true]);
				assert.equal(await opacity(0), '0');
				assert.equal(await opacity(1), '1');
			}
			if (proof) await page.screenshot({ path: resolve(proof, `${label}-${width}.png`) });
		}
		assert.equal(
			rendered.length,
			target,
			`${label} live frames, ${loads} loads; ${await page.locator('body').innerText()}`
		);
		assert.equal(loads, target);
		if (covers) {
			for (const frame of rendered) {
				await checkCover(frame);
				const contexts = await frame.evaluate(() => window.contexts);
				assert(contexts.length);
				for (const context of contexts) {
					assert.deepEqual(context.scopes, []);
					assert.deepEqual(context.spaces, {});
					assert.equal(context.describe.scopes[`repo:${collection}?action=read`], 'ready');
					assert.deepEqual(context.params, {
						record: uri,
						cid: fixture.cid,
						value,
						...(privateEvent && { space })
					});
				}
			}
			assert.equal(transfers, 1, 'One cover transfer for the entire gallery');
		}
		assert.deepEqual(errors, []);
		assert.equal(await page.locator('[inert] iframe').count(), target);
		assert.deepEqual(requests, []);
		assert.equal(store?.writes.length ?? 0, 0);
		console.log(`${label}: one pinned live preview, no writes`);
		if (fullGallery && !privateEvent) {
			await button('Preview').click();
			await page.locator('.stage.ready:not(.small) iframe').waitFor();
			assert.equal(await page.locator('.stage iframe').count(), 2);
			await button('Close preview').click();
			await page.locator('.stage:not(.small) iframe').waitFor({ state: 'detached' });
			assert(rendered.every((frame) => !frame.isDetached()));
			await page.emulateMedia({ reducedMotion: 'reduce' });
			for (const [index, choice] of choices.entries()) {
				if (!index) continue;
				await button(choice.name).click();
				assert.equal(await button(choice.name).getAttribute('aria-pressed'), 'true', choice.name);
				assert.equal(await opacity(index - 1), '1', choice.name);
				assert.equal(await opacity(index), '1');
				await page.waitForFunction(
					(img) => getComputedStyle(img).opacity === '0',
					await thumbnail(index).elementHandle()
				);
				assert.equal(await page.locator('.stage iframe').count(), 1);
				const active = page
					.frames()
					.filter(
						(frame) =>
							frame.url().startsWith('https://') &&
							new URL(frame.url()).host !== domain &&
							new URL(frame.url()).pathname === '/'
					);
				assert.equal(active.length, 1, choice.name);
				await active[0].getByText(value.name, { exact: false }).first().waitFor({ timeout: 5000 });
			}
			assert(rendered[0].isDetached());
			assert.deepEqual(requests, []);
			assert.deepEqual(errors, []);
			console.log('Switched through all eight previews, one live card at a time');
		}
		if (privateEvent) {
			assert.equal(await button('Generate').count(), 0);
			assert.equal(await button('Upload image').count(), 0);
		} else if (store) {
			await button(choices[1].name).click();
			const preview = page.getByRole('img', { name: 'Invitation link preview' });
			const saved = page.getByText('Invitation saved.');
			async function save(name) {
				await button(name).press('Enter');
				await saved.or(page.getByRole('alert')).first().waitFor({ timeout: 10000 });
				assert.deepEqual(errors, []);
				assert(await saved.isVisible(), await page.locator('body').innerText());
			}
			async function capture(stage) {
				if (!proof) return;
				for (const [width, height] of [
					[1152, 1024],
					[390, 844]
				]) {
					await page.setViewportSize({ width, height });
					await preview.evaluate((img) => img.scrollIntoView({ block: 'center' }));
					await page.waitForTimeout(300);
					await page.screenshot({ path: resolve(proof, `${renderer}-${stage}-${width}.png`) });
				}
			}
			for (const mode of ['generated', 'uploaded']) {
				const before = store.writes.length;
				if (mode === 'generated') {
					await button('Generate').click();
					await preview.or(page.getByRole('alert')).first().waitFor({ timeout: 20000 });
					assert(await preview.isVisible(), await page.locator('body').innerText());
					const previous = await preview.getAttribute('src');
					await button('Generate').press('Enter');
					await page.waitForFunction(
						(old) =>
							document.querySelector('img[alt="Invitation link preview"]')?.src !== old ||
							document.querySelector('[role=alert]'),
						previous
					);
					assert.notEqual(
						await preview.getAttribute('src'),
						previous,
						await page.locator('body').innerText()
					);
				} else {
					const portrait = await preview.evaluate((img) => {
						const canvas = document.createElement('canvas');
						canvas.width = 700;
						canvas.height = 900;
						canvas.getContext('2d').drawImage(img, 0, 265, 700, 370);
						return canvas.toDataURL('image/jpeg').split(',')[1];
					});
					await page.locator('input[accept="image/jpeg,image/png"]').setInputFiles({
						name: 'manual.jpg',
						mimeType: 'image/jpeg',
						buffer: Buffer.from(portrait, 'base64')
					});
				}
				await page
					.getByText('Saving makes this image public.')
					.or(page.getByRole('alert'))
					.first()
					.waitFor({ timeout: 20000 });
				assert(await preview.isVisible(), await page.locator('body').innerText());
				const reviewed = await preview.evaluate(async (img) => {
					await img.decode();
					if (img.naturalWidth !== 1200 || img.naturalHeight !== 630)
						throw Error('Wrong preview size');
					return new Uint8Array(await (await fetch(img.src)).arrayBuffer()).toBase64();
				});
				assert.equal(store.uploads.length, before);
				assert.equal(store.writes.length, before);
				if (mode === 'generated') await capture('review');
				await save(before ? 'Save preview' : 'Save design');
				assert.equal(store.writes.length, before + 1);
				assert.equal(store.uploads.length, before + 1);
				assert(store.uploads[before].equals(Buffer.from(reviewed, 'base64')));
				assert.equal(fixture.linkPreview.mode, mode);
				if (mode === 'generated') {
					body = documentBody();
					await page.reload();
					await preview.evaluate((img) => img.decode());
					assert.equal(await preview.getAttribute('src'), fixture.linkPreview.url);
					await capture('saved');
				}
				console.log(
					`${renderer} ${mode}: reviewed and saved ${store.uploads[before].length} PNG bytes`
				);
			}
			await button('Use default').press('Enter');
			assert.equal(store.writes.length, 2);
			await save('Save preview');
			assert.equal(store.writes.length, 3);
			assert.equal(store.uploads.length, 2);
			assert.equal(requests.length, 2);
			assert.notEqual(requests[0].requestId, requests[1].requestId);
			for (const request of requests)
				assert.deepEqual(request, {
					type: 'render-preview',
					requestId: request.requestId,
					width: 1200,
					height: 630
				});
		}
		await page.close();
	}
} finally {
	await cleanup.disposeAsync();
}
