// Loopback-only integration with the runtime's disposable TLS harness. No OAuth or live PDS.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build, createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';
import { CODEC_DCBOR, CODEC_RAW, create, toString } from '@atcute/cid';
import { encode } from '@atcute/cbor';

const [runtime, example] = process.argv.slice(2);
assert(runtime && example, 'Pass the runtime root and a built invitation folder.');
const { servers } = await import(resolve(runtime, 'test/servers.mjs'));
const cleanup = new AsyncDisposableStack();
const host = 'did:plc:hosthosthosthosthosthost';
const account = 'did:plc:guestguestguestguestgues';
const uri = `at://${host}/ing.dasl.masl/page`;
const eventUri = `at://${host}/community.lexicon.calendar.event/3lzzzzzzzzzzz`;
const blobs = new Map();
const hash = async (value) => toString(await create(CODEC_DCBOR, encode(value)));
let stored, tile;
const writes = [];
const client = {
	async get(method, { params }) {
		assert.equal(method, 'com.atproto.repo.getRecord');
		assert.equal(stored.uri, `at://${params.repo}/${params.collection}/${params.rkey}`);
		return { ok: true, data: stored };
	},
	async post(method, { input }) {
		if (method === 'com.atproto.repo.uploadBlob') {
			const cid = toString(await create(CODEC_RAW, input));
			blobs.set(cid, input);
			return {
				ok: true,
				data: {
					blob: { ref: { $link: cid }, mimeType: 'application/octet-stream', size: input.length }
				}
			};
		}
		if (method === 'com.atproto.repo.createRecord') {
			tile = { uri, cid: await hash(input.record), value: input.record };
			return { ok: true, data: tile };
		}
		assert.equal(input.repo, account);
		assert.equal(input.collection, 'community.lexicon.calendar.rsvp');
		assert.equal(input.swapRecord, stored?.cid ?? null);
		writes.push(method);
		if (method === 'com.atproto.repo.deleteRecord') stored = null;
		else {
			assert.equal(method, 'com.atproto.repo.putRecord');
			assert.equal(input.record.subject.uri, eventUri);
			stored = {
				uri: `at://${account}/${input.collection}/${input.rkey}`,
				cid: await hash(input.record),
				value: input.record
			};
		}
		return { ok: true, data: stored };
	}
};

try {
	const { port, pin } = await servers(cleanup, false);
	const loadDomain = `load.plus.localhost:${port}`;
	const root = process.cwd();
	const base = {
		root,
		mode: 'event-page-fixture',
		configFile: false,
		envDir: false,
		publicDir: false,
		cacheDir: '.svelte-kit/test-event-page',
		define: {
			'import.meta.env.VITE_EVENT_TILES': '"1"',
			'import.meta.env.VITE_EVENT_TILE_CREATORS': JSON.stringify(host),
			'import.meta.env.VITE_EVENT_TILE_DOMAIN': JSON.stringify(loadDomain)
		}
	};
	const server = await createServer({
		...base,
		appType: 'custom',
		server: { host: '127.0.0.1', port: 0, hmr: false }
	});
	cleanup.defer(() => server.close());
	await server.listen();
	const origin = server.resolvedUrls.local[0];
	const built = await build({
		...base,
		build: {
			write: false,
			minify: false,
			rollupOptions: { input: '/entry.js', output: { entryFileNames: 'entry.js' } }
		},
		resolve: { dedupe: ['svelte', 'bits-ui', '@internationalized/date'] },
		plugins: [
			svelte(),
			{
				name: 'event-page-fixture',
				enforce: 'pre',
				resolveId(id, importer) {
					if (
						importer?.endsWith('/PublicPage.svelte') &&
						['../contrail', './answer.remote'].includes(id)
					)
						return '\0fixture';
					if (id === '/entry.js') return resolve(root, 'entry.js');
				},
				load(id) {
					if (id === '\0fixture')
						return 'export const notifyContrailOfUpdate = () => {}; export const answerEvent = input => window.save(input);';
					if (id === resolve(root, 'entry.js'))
						return `import { mount } from 'svelte';
				import PublicPage from './src/lib/event-pages/PublicPage.svelte';
				mount(PublicPage,{target:document.body,props:{...window.fixture,onanswer:()=>{},onexit:()=>{document.body.textContent='Standard event';}}});`;
				}
			}
		]
	});
	const assets = new Map(built.output.map((item) => ['/' + item.fileName, item]));
	const { creatorAllowed } = await server.ssrLoadModule('/src/lib/event-pages/creators.ts');
	assert(creatorAllowed(host) && !creatorAllowed(account));
	const { publishPage } = await server.ssrLoadModule('/src/lib/event-pages/publish.server.ts');
	const { authorizePage, writeAnswer } = await server.ssrLoadModule(
		'/src/lib/event-pages/answer.server.ts'
	);
	const manifest = JSON.parse(await readFile(resolve(example, 'manifest.json'), 'utf8'));
	const files = await Promise.all(
		(await readdir(example))
			.filter((f) => f !== 'manifest.json')
			.map(async (path) => ({ path, bytes: await readFile(resolve(example, path)) }))
	);
	const { cid } = await publishPage(client, host, {
		name: manifest.name,
		scopes: manifest.protocols.atproto.scopes,
		files
	});
	const selection = { uri, cid };
	const value = {
		$type: 'community.lexicon.calendar.event',
		name: 'Local picnic',
		startsAt: '2030-07-12T18:00:00Z',
		atmoPage: selection
	};
	const event = { uri: eventUri, cid: await hash(value) };
	const fixture = {
		did: host,
		selection,
		value,
		event,
		account,
		initial: null,
		totals: { going: 1, interested: 3 }
	};
	server.middlewares.use((request, response) => {
		if (request.url !== '/') return response.writeHead(404).end();
		response.setHeader('content-type', 'text/html');
		response.end(
			`<!doctype html><body><script>window.fixture=${JSON.stringify(fixture)}</script><script type="module" src="/entry.js"></script>`
		);
	});
	const browser = await chromium.launch({
		chromiumSandbox: true,
		args: [
			'--no-proxy-server',
			`--ignore-certificate-errors-spki-list=${pin}`,
			'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE *.localhost, EXCLUDE 127.0.0.1'
		]
	});
	cleanup.defer(() => browser.close());
	const page = await browser.newPage();
	page.on('pageerror', (e) => console.error(e.message));
	page.on('console', (m) => {
		if (m.type() === 'error') console.error(m.text().slice(0, 300));
	});
	await page.exposeFunction('save', async (change) => {
		authorizePage(change, host, { ...event, value });
		return writeAnswer(client, account, change);
	});
	const changedValue = { ...tile.value, createdAt: '2021-01-01T00:00:00.000Z' };
	const replacement = { uri, value: changedValue, cid: await hash(changedValue) };
	let changed = false;
	let probedRestrictedProfile = false;
	await page.route('**/*', (route) => {
		const url = new URL(route.request().url());
		const headers = { 'access-control-allow-origin': '*' };
		if (url.href === origin) return route.continue();
		if (url.origin + '/' === origin) {
			const asset = assets.get(url.pathname);
			if (!asset) return route.abort();
			return route.fulfill({
				contentType: asset.type === 'chunk' ? 'text/javascript' : 'text/css',
				body: asset.code ?? asset.source
			});
		}
		if (url.pathname === '/.well-known/web-tiles/restricted.json') {
			probedRestrictedProfile = true;
			return route.abort();
		}
		if (url.hostname.endsWith('.plus.localhost') && url.port === String(port))
			return route.continue();
		if (url.href === `https://plc.directory/${host}`)
			return route.fulfill({
				headers,
				json: {
					id: host,
					service: [
						{
							id: '#atproto_pds',
							type: 'AtprotoPersonalDataServer',
							serviceEndpoint: 'https://pds.example.com'
						}
					]
				}
			});
		if (url.hostname === 'pds.example.com' && url.pathname.endsWith('.getRecord'))
			return route.fulfill({ headers, json: changed ? replacement : tile });
		if (url.hostname === 'pds.example.com' && url.pathname.endsWith('.getBlob'))
			return route.fulfill({
				headers,
				contentType: 'application/octet-stream',
				body: blobs.get(url.searchParams.get('cid'))
			});
		return route.abort();
	});
	await page.goto(origin);
	await page.waitForFunction(
		() =>
			document.body.innerText.includes('Standard view') ||
			document.body.innerText.includes('Standard event')
	);
	const deadline = Date.now() + 25000;
	let invitation;
	while (!invitation && Date.now() < deadline) {
		for (const frame of page.frames())
			if (
				await frame
					.getByText('Local picnic', { exact: true })
					.isVisible()
					.catch(() => false)
			)
				invitation = frame;
		if ((await page.locator('body').innerText()).includes('Standard event')) break;
		if (!invitation) await page.waitForTimeout(100);
	}
	assert(invitation, `Invitation unavailable: ${await page.locator('body').innerText()}`);
	for (const [label, action] of [
		['Going', 'Cancel'],
		['Going', 'Confirm'],
		['Interested', 'Confirm'],
		['Cancel RSVP', 'Confirm']
	]) {
		const before = writes.length;
		const engage = page.getByRole('button', { name: `Use ${manifest.name}` });
		if (await engage.isVisible()) await engage.click({ timeout: 5000 });
		await invitation.getByRole('button', { name: label, exact: true }).click({ timeout: 5000 });
		const dialog = page.getByRole('dialog', { name: 'Confirm change' });
		await dialog.getByRole('button', { name: action, exact: true }).click({ timeout: 5000 });
		await dialog.waitFor({ state: 'hidden', timeout: 5000 });
		await page.waitForTimeout(350);
		assert.equal(writes.length, before + Number(action === 'Confirm'));
	}
	assert.equal(stored, null);
	await page.getByRole('button', { name: 'Standard view' }).click();
	await page.getByText('Standard event').waitFor();
	changed = true;
	await page.reload();
	await page.getByText('Standard event').waitFor({ timeout: 10000 });
	assert.equal(probedRestrictedProfile, false);
	console.log(
		'Passed: standard DASL, upload, pinned playback, decline, create, update, cancel, standard view and stale pin fallback.'
	);
} finally {
	await cleanup.disposeAsync();
}
