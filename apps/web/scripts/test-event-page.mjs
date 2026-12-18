// Loopback-only integration with the runtime's disposable TLS harness. No OAuth or live PDS.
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

const covers = process.env.TEST_COVER === '1';
const [runtime, example, screenshots] = process.argv.slice(2);
assert(runtime && example, 'Pass the runtime root and a built invitation folder.');
const { servers } = await import(resolve(runtime, 'test/servers.mjs'));
const cleanup = new AsyncDisposableStack();
const host = 'did:plc:hosthosthosthosthosthost';
const account = 'did:plc:guestguestguestguestgues';
const publisher = process.env.TEST_PRESET === '1' ? 'did:plc:b63bmauox6z5rbibwrhxrdnw' : host;
const uri = `at://${publisher}/ing.dasl.masl/page`;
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
			'import.meta.env.VITE_PRIVATE_EVENT_TILES': '"1"',
			'import.meta.env.VITE_GUEST_RESPONSES': '"1"',
			'import.meta.env.VITE_PRIVATE_INVITATION_HOST': JSON.stringify(host),
			'import.meta.env.VITE_EVENT_TILE_CREATORS': JSON.stringify(host),
			'import.meta.env.VITE_EVENT_TILE_DOMAIN': JSON.stringify(loadDomain)
		}
	};
	const server = await createServer({
		...base,
		appType: 'custom',
		resolve: {
			alias: {
				'#lib': resolve(root, 'src/lib'),
				'$app/env/public': resolve(root, 'src/lib/atproto/test-env-public.ts')
			}
		},
		server: { host: '127.0.0.1', port: 0, hmr: false }
	});
	cleanup.defer(() => server.close());
	await server.listen();
	const origin = server.resolvedUrls.local[0];
	const eventPath = 'p/host.test/page/3lzzzzzzzzzzz?via=invite';
	const inviteId = 'a'.repeat(22);
	const inviteSecret = 's'.repeat(43);
	const invitePath = `invite/${inviteId}`;
	const paths = ['/', '/?native', '/' + eventPath, '/' + invitePath, '/' + invitePath + '/page'];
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
			tailwindcss(),
			{
				name: 'event-page-fixture',
				enforce: 'pre',
				resolveId(id, importer) {
					if (
						importer?.endsWith('/PublicPage.svelte') &&
						['../contrail', './answer.remote'].includes(id)
					)
						return '\0fixture';
					if (
						[
							'../private-events/private-events.remote',
							'../guest-responses.remote',
							'../invites.remote',
							'#lib/components/editor/adapter.js',
							'#lib/components/SpacesAccessNotice.svelte',
							'$app/navigation'
						].includes(id)
					)
						return '\0fixture';
					if (id === '$app/state' || id === '../groups/ask-access') return '\0fixture';
					if (
						id.startsWith('#lib/event-pages/') ||
						[
							'#lib/components/LoginModal.svelte',
							'#lib/atproto/auth.svelte.js',
							'#lib/atproto/settings.js',
							'#lib/groups/join-intent.js'
						].includes(id)
					)
						return resolve(root, 'src/lib', id.slice(5).replace(/\.js$/, '.ts'));
					if (id === '@atmo-dev/kit/events' && importer?.endsWith('/[rkey]/+page.svelte'))
						return '\0fixture';
					if (
						importer?.startsWith(resolve(root, 'src/routes')) &&
						(id.startsWith('#lib/') || id.startsWith('$app/'))
					)
						return '\0fixture';
					if (['/entry.js', '/Fixture.svelte', '/Native.svelte'].includes(id))
						return resolve(root, id.slice(1));
				},
				load(id) {
					// Use the actual layout and event route. Stub only the surrounding app services and native view.
					if (id === '\0fixture')
						return `
						export const page = {data:{eventViewport:location.pathname !== '/${invitePath}',did:window.fixture.account,profile:window.fixture.profile},url:new URL(location.href)};
						export const openInvite = input => fetch('/open',{method:'POST',body:JSON.stringify(input)}).then(r=>r.json());
						export const respondAsGuest = input => window.respond(input);
						export const answerInvite = input => window.join(input);
						export const goto = path => window.arrival = path;
						export const answerEvent = input => window.save(input);
						export const answerInvitationPage = input => window.savePrivate(input);
						export const resolve = () => '/';
						const noop = () => {};
						export {noop as default,noop as afterNavigate,noop as signInReturnTo,
						noop as StarterPackButton,
						noop as createInAppAdapter,noop as openStarterPack,noop as loadEventAttendees,noop as notifyContrailOfUpdate};
						export {default as EventView} from '/Native.svelte';`;
					if (id === resolve(root, 'Native.svelte')) return '<p>Standard event</p>';
					if (id === resolve(root, 'Fixture.svelte'))
						return `
						<script>
							import Layout from './src/routes/(app)/+layout.svelte';
							import { page } from '$app/state';
							let viewer = $state(page.data);
							page.data = viewer;
							window.switchAccount = did => { viewer.did = did; };
							import Event from './src/routes/(app)/p/[actor]/page/[rkey]/+page.svelte';
							import PrivatePage from './src/lib/event-pages/PrivatePage.svelte';
							import InvitePage from './src/lib/private-events/components/InvitePage.svelte';
							import { privatePresentation } from './src/lib/event-pages/private';
							const {event,did,value,totals,privateEvent,member} = window.fixture;
							let native = $state(false);
							let data = $state.raw({actorDid:did,eventData:{...event,did,rkey:event.uri.split('/').pop()},
								eventViewport:true,pageRecord:value,attendees:{goingCount:totals.going,interestedCount:totals.interested}});
							window.rerender = () => { data = {...data, starterPacksEnabled:true}; };
							window.closeEvent = (cid) => {
								data = {...data, eventData:{...data.eventData,cid}, pageRecord:{...value,rsvpExpected:false}};
							};
						</script>
						<Layout>
							{#if location.pathname.startsWith('/invite/')}
								<InvitePage id="${inviteId}" spacesServer={null} custom={location.pathname.endsWith('/page')} />
							{:else if native}<p>Native fallback</p>
							{:else if privateEvent}
								<PrivatePage presentation={privatePresentation(privateEvent,did,privateEvent.rkey)} {member} onexit={() => native = true} />
							{:else}<Event {data}/>{/if}
						</Layout>`;
					if (id === resolve(root, 'entry.js'))
						return `
						import { mount, unmount } from 'svelte';
						import './src/app.css';
						import Fixture from '/Fixture.svelte';
						const app = mount(Fixture,{target:document.body});
						window.leave = () => unmount(app);`;
				}
			}
		]
	});
	const assets = new Map(built.output.map((item) => ['/' + item.fileName, item]));
	const styles = [...assets.keys()]
		.filter((name) => name.endsWith('.css'))
		.map((name) => `<link rel="stylesheet" href="${name}">`)
		.join('');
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
	const { cid } = await publishPage(client, publisher, {
		name: manifest.name,
		scopes: manifest.protocols.atproto.scopes,
		files
	});
	const selection = { uri, cid };
	const value = {
		$type: 'community.lexicon.calendar.event',
		name: 'Local picnic',
		description: 'Bring something to share. Meet by the apple trees. '.repeat(16),
		startsAt: '2030-07-12T18:00:00Z',
		atmoPage: selection,
		...(covers && visuals)
	};
	const event = { uri: eventUri, cid: await hash(value) };
	const fixture = {
		did: host,
		selection,
		value,
		event,
		account: null,
		initial: null,
		totals: { going: 1, interested: 3 }
	};
	server.middlewares.use((request, response) => {
		if (!paths.includes(request.url)) return response.writeHead(404).end();
		response.setHeader('content-type', 'text/html');
		if (request.url.startsWith('/invite/')) response.setHeader('referrer-policy', 'no-referrer');
		response.end(
			`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">${styles}<body class="atmo min-h-dvh"><script>window.fixture=${JSON.stringify(fixture)}</script><script type="module" src="/entry.js"></script>`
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
	const logins = [];
	const pending = Promise.withResolvers();
	await page.exposeFunction('save', async (change) => {
		authorizePage(change, host, { ...event, value });
		const result = await writeAnswer(client, account, change);
		if (writes.length === 1) await pending.promise;
		return result;
	});
	const changedValue = { ...tile.value, createdAt: '2021-01-01T00:00:00.000Z' };
	const replacement = { uri, value: changedValue, cid: await hash(changedValue) };
	let changed = false;
	let guestEnabled = true,
		savedGuest = null,
		pendingFailure = null;
	let probedRestrictedProfile = false;
	let transfers = 0;
	let memberReads = 0;
	const delayed = Promise.withResolvers();
	await page.route('**/*', async (route) => {
		const url = new URL(route.request().url());
		const headers = { 'access-control-allow-origin': '*' };
		if (url.origin + '/' === origin && paths.includes(url.pathname + url.search))
			return route.continue();
		if (
			covers &&
			url.origin + '/' === origin &&
			url.pathname.includes('/picture/') &&
			(await route.request().headerValue('x-atmo-event-cid'))
		) {
			// Hold the first member load until the confirmed RSVP replaces its context.
			if (fixture.member && ++memberReads === 1) {
				await delayed.promise;
				return route.abort();
			}
			transfers++;
			const path = fixture.privateEvent
				? fixture.member
					? `/p/${host}/private/${key}`
					: `/${invitePath}`
				: `/p/${host}/e/${eventUri.split('/').pop()}`;
			return picture(route, path, fixture.privateEvent?.cid ?? fixture.event.cid);
		}
		if (url.href === origin + 'open') {
			const input = route.request().postDataJSON();
			const custom = input.presentation === true;
			assert.deepEqual(
				input,
				custom
					? { id: inviteId, secret: inviteSecret, presentation: true }
					: { id: inviteId, secret: null }
			);
			if (custom) headers['set-cookie'] = 'fixture_pending=1; HttpOnly; SameSite=Lax; Path=/';
			else assert((await route.request().headerValue('cookie'))?.includes('fixture_pending=1'));
			if (!custom && pendingFailure) return route.fulfill({ headers, json: pendingFailure });
			const eventData = fixture.privateEvent;
			return route.fulfill({
				headers,
				json: {
					state: 'event',
					eventData,
					actorDid: host,
					rkey: eventData.rkey,
					hostProfile: { did: host },
					granted: fixture.account ? true : null,
					...(!custom &&
						guestEnabled && { guestOffer: { cid: eventData.cid, hasReceipt: !!savedGuest } })
				}
			});
		}
		if (url.href === origin + 'oauth/login' && route.request().method() === 'POST') {
			// Simulate the provider returning the signed-in guest to the host's requested URL.
			const request = route.request().postDataJSON();
			logins.push(request);
			fixture.account = account;
			fixture.profile = { did: account, handle: 'guest.test' };
			return route.fulfill({ json: { url: request.returnTo } });
		}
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
		if (url.href === `https://plc.directory/${publisher}`)
			return route.fulfill({
				headers,
				json: {
					id: publisher,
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
	async function waitForInvitation() {
		const deadline = Date.now() + 30000;
		let invitation;
		while (!invitation && Date.now() < deadline) {
			// Playwright evaluations can activate a new document. Never evaluate in a
			// starting dock: only inspect the invitation's own content frame.
			for (const frame of page.frames())
				if (
					frame.url().startsWith('https://') &&
					new URL(frame.url()).host !== loadDomain &&
					(await frame
						.getByText('Local picnic', { exact: true })
						.isVisible()
						.catch(() => false))
				)
					invitation = frame;
			if (!invitation) await page.waitForTimeout(100);
		}
		assert(invitation, `Invitation unavailable: ${await page.locator('body').innerText()}`);
		return invitation;
	}
	async function assertViewport(width, height) {
		await page.setViewportSize({ width, height });
		await page.waitForFunction(
			([w, h]) => {
				const box = document.querySelector('iframe')?.getBoundingClientRect();
				return box && box.left === 0 && box.top === 0 && box.width === w && box.height === h;
			},
			[width, height],
			{ timeout: 5000 }
		);
		assert.equal(await page.locator('header,nav,footer,#event-navigation').count(), 0);
		assert.equal(
			await page
				.locator('body')
				.innerText()
				.then((s) => s.trim()),
			''
		);
		assert.equal(await page.getByRole('button').count(), 0);
		assert.equal(await page.evaluate(() => document.documentElement.scrollHeight), height);
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
	}
	async function hidden(value) {
		await page.evaluate((hidden) => {
			Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
			document.dispatchEvent(new Event('visibilitychange'));
		}, value);
	}
	for (const closed of [
		{ rsvpExpected: false },
		{ status: 'community.lexicon.calendar.event#cancelled' },
		{ additionalData: { externalSource: { rsvpMode: 'external_only' } } }
	]) {
		fixture.value = { ...value, ...closed };
		fixture.event = { ...event, cid: await hash(fixture.value) };
		await page.goto(origin + eventPath);
		const closedInvitation = await waitForInvitation();
		if (covers) await checkCover(closedInvitation);
		assert.equal(await closedInvitation.getByRole('button').count(), 0);
		assert.equal(await page.getByRole('dialog').count(), 0);
	}
	Object.assign(fixture, { value, event });
	await page.goto(origin + eventPath);
	let invitation = await waitForInvitation();
	if (covers) await checkCover(invitation);
	await assertViewport(390, 844);
	const handle = page.getByRole('combobox', { name: 'Your handle' });
	const rsvp = () => invitation.getByRole('button', { name: 'RSVP', exact: true });
	await invitation.evaluate(() => {
		window.responses = [];
		window.addEventListener('message', ({ source, data }) => {
			if (source === parent && data?.action === 'tiles-protocol-down-atproto-access-result')
				window.responses.push(data.payload.result);
		});
	});
	await rsvp().click();
	await handle.waitFor();
	await handle.fill('retry.test');
	await page.evaluate(() => window.rerender());
	await page.setViewportSize({ width: 430, height: 900 });
	assert.equal(await handle.inputValue({ timeout: 2000 }), 'retry.test');
	await page.keyboard.press('Escape');
	await handle.waitFor({ state: 'hidden' });
	await invitation.locator('button[value=signin]:not([aria-disabled])').waitFor();
	assert.deepEqual(await invitation.evaluate(() => window.responses), ['declined']);
	assert.equal(await invitation.locator('#message').textContent(), '');
	assert.deepEqual(logins, []);
	// A genuine second click after leaving a text field, still within Kit's six-second cooldown.
	await page.waitForTimeout(1200);
	await rsvp().click();
	await invitation.locator('button[value=signin]:not([aria-disabled])').waitFor({ timeout: 2000 });
	assert.equal(await page.getByRole('dialog').count(), 0);
	assert.deepEqual(await invitation.evaluate(() => window.responses), ['declined', 'deferred']);
	// Exercise a normal cancel and retry separately from the rapid repeat above.
	await page.reload();
	invitation = await waitForInvitation();
	await rsvp().click();
	await handle.waitFor();
	await page.keyboard.press('Escape');
	await handle.waitFor({ state: 'hidden' });
	await page.waitForTimeout(6200);
	await rsvp().click();
	await handle.waitFor({ timeout: 5000 });
	const closedCid = await hash({ ...value, rsvpExpected: false });
	fixture.event = { ...event, cid: closedCid };
	await Promise.all([
		page.waitForEvent('framedetached', (frame) => frame === invitation),
		page.evaluate((cid) => window.closeEvent(cid), closedCid)
	]);
	await handle.waitFor({ state: 'hidden' });
	invitation = await waitForInvitation();
	assert.equal(await invitation.getByRole('button').count(), 0);
	assert.equal(await page.getByRole('dialog').count(), 0);
	assert.deepEqual(logins, []);
	if (covers) await checkCover(invitation);
	fixture.event = event;
	await page.reload();
	invitation = await waitForInvitation();
	await rsvp().click();
	await handle.fill('guest.test');
	await page.getByRole('button', { name: 'Log in', exact: true }).click();
	await Promise.all([
		page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame()),
		page.getByRole('button', { name: 'Continue to log in', exact: true }).click()
	]);
	assert.equal(logins.length, 1);
	assert.equal(logins[0].handle, 'guest.test');
	assert(logins[0].scope.includes('include:community.lexicon.calendar.authFull'));
	assert.equal(logins[0].returnTo, '/' + eventPath);
	assert.equal(page.url(), origin + eventPath);
	invitation = await waitForInvitation();
	await invitation.getByRole('button', { name: 'Going', exact: true }).waitFor();
	assert.equal(await rsvp().count(), 0);
	assert.deepEqual(writes, []);
	await assertViewport(1440, 900);
	await assertViewport(390, 844);
	await assertViewport(390, 620);
	await invitation.waitForFunction(() => document.body.scrollHeight > innerHeight);
	await invitation.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
	await invitation.waitForFunction(() => window.scrollY > 0);
	assert.equal(await page.evaluate(() => window.scrollY), 0);
	await assertViewport(1440, 900);
	for (const [label, title, cancel, confirm, accept] of [
		['Going', 'Are you going?', 'Not now', 'I’m going', false],
		['Going', 'Are you going?', 'Not now', 'I’m going', true],
		['Interested', 'Interested in this event?', 'Not now', 'Interested', true],
		['Cancel RSVP', 'Cancel your RSVP?', 'Keep RSVP', 'Cancel RSVP', true]
	]) {
		const before = writes.length;
		const choice = invitation.getByRole('button', { name: label, exact: true });
		await choice.scrollIntoViewIfNeeded();
		await choice.click({ timeout: 15000 });
		const dialog = page.getByRole('dialog', { name: title, exact: true });
		try {
			await dialog.waitFor({ timeout: 15000 });
			assert.equal(
				(await dialog.innerText()).replace(/\s+/g, ' '),
				`${title} Local picnic @guest.test · Public ${cancel} ${confirm}`
			);
			if (screenshots && accept) {
				await dialog.getByRole('button', { name: confirm, exact: true, disabled: false }).waitFor();
				const original = page.viewportSize();
				for (const [size, width, height] of [
					['desktop', 1440, 900],
					['mobile', 390, 844]
				]) {
					await page.setViewportSize({ width, height });
					await page.screenshot({
						path: resolve(screenshots, `${label}-${size}.png`),
						animations: 'disabled'
					});
				}
				await page.setViewportSize(original);
			}
			await dialog
				.getByRole('button', { name: accept ? confirm : cancel, exact: true })
				.click({ timeout: 15000 });
		} catch (error) {
			console.error(
				'No confirmation for',
				label,
				await invitation.locator('#message').textContent({ timeout: 1000 })
			);
			throw error;
		}
		await dialog.waitFor({ state: 'hidden', timeout: 10000 });
		if (accept && label === 'Going') {
			// The PDS has written, but the result arrives after the hidden player disconnected.
			await page.waitForTimeout(350);
			assert.equal(writes.length, 1);
			await hidden(true);
			await page.locator('iframe').first().waitFor({ state: 'detached', timeout: 45000 });
			pending.resolve();
			await page.waitForTimeout(350);
			await hidden(false);
			invitation = await waitForInvitation();
			await invitation.locator('button[value=going][aria-pressed=true]').waitFor();
			await assertViewport(390, 844);
		}
		await page.waitForTimeout(350);
		assert.equal(writes.length, before + Number(accept));
	}
	assert.equal(stored, null);
	await page.evaluate(() => window.leave());
	// DASL tears down the worker frame asynchronously after removing the content.
	await page
		.locator('iframe,.event-viewport')
		.first()
		.waitFor({ state: 'detached', timeout: 10000 });
	assert.notEqual(
		await page.evaluate(() => getComputedStyle(document.documentElement).overflow),
		'clip'
	);
	await page.goto(origin + '?native');
	await page.getByText('Standard event').waitFor();
	assert.equal(await page.locator('iframe').count(), 0);
	changed = true;
	await page.goto(origin);
	await page.getByText('Standard event').waitFor({ timeout: 10000 });
	assert.equal(await page.locator('header').count(), 1);
	await page
		.locator('iframe,.event-viewport')
		.first()
		.waitFor({ state: 'detached', timeout: 10000 });
	changed = false;
	const key = '3lzzzzzzzzzzz';
	const space = `at:space/${host}/community.lexicon.calendar.collection/${key}`;
	fixture.privateEvent = {
		...value,
		did: host,
		rkey: key,
		uri: `${space}/${host}/${value.$type}/${key}`,
		cid: event.cid
	};
	const privateWrites = [];
	await page.exposeFunction('savePrivate', async (input) => {
		assert.equal(input.account, account);
		assert.equal(input.host, host);
		assert.equal(input.uri, fixture.privateEvent.uri);
		assert.equal(input.space, space);
		assert.equal(input.rkey, key);
		assert.deepEqual(input.page, selection);
		assert.equal(input.existing, privateWrites.length > 0);
		privateWrites.push(input.status);
		return input.status
			? {
					uri: `${space}/${account}/community.lexicon.calendar.rsvp/${key}`,
					cid: await hash(input)
				}
			: null;
	});
	// Real template, layout and native invite UI, with synthetic pending proof and commands.
	const guestReplies = [],
		joins = [];
	await page.exposeFunction('respond', (input) => {
		guestReplies.push(input);
		const { action, name, status } = input.reply;
		if (action === 'save') savedGuest = { name, status };
		if (action === 'cancel') savedGuest = null;
		return { state: 'ok', reply: savedGuest };
	});
	await page.exposeFunction('join', (input) => {
		joins.push(input);
		return { state: 'answered', href: `/p/host.test/private/${key}` };
	});
	await page.addInitScript(() => {
		window.contexts = [];
		addEventListener('message', ({ data }) => {
			if (data?.action === 'tiles-protocol-down-atproto-context')
				window.contexts.push(data.payload);
		});
	});
	const customUrl = `${origin}${invitePath}/page#${inviteSecret}`;
	const button = (name) => page.getByRole('button', { name, exact: true });
	const dialog = page.getByRole('dialog', { name: 'RSVP', exact: true });
	const nameOnly = button('RSVP with name only');
	const nameInput = page.getByRole('textbox', { name: 'Your name' });
	async function proof(stage) {
		if (!screenshots) return;
		for (const [size, width, height] of [
			['desktop', 1440, 900],
			['mobile', 390, 844]
		]) {
			await page.setViewportSize({ width, height });
			if (page.url() === customUrl) {
				await invitation.waitForFunction((w) => innerWidth === w, width, { timeout: 5000 });
			}
			await page.screenshot({
				path: resolve(screenshots, `Guest-${stage}-${size}.png`),
				animations: 'disabled'
			});
		}
	}
	fixture.account = null;
	await page.goto(customUrl);
	invitation = await waitForInvitation();
	if (covers) await checkCover(invitation);
	await assertViewport(390, 844);
	const sameInvitation = async () => {
		assert.equal(page.url(), customUrl);
		assert(!invitation.isDetached());
		assert.deepEqual(joins, []);
		assert.deepEqual(privateWrites, []);
		const contexts = await invitation.evaluate(() => window.contexts);
		assert(contexts.length);
		for (const forbidden of [
			inviteId,
			inviteSecret,
			account,
			'guestOffer',
			'hasReceipt',
			'Alex',
			'Sam'
		])
			assert(!JSON.stringify(contexts).includes(forbidden));
	};
	await rsvp().click();
	await nameOnly.waitFor({ timeout: 5000 });
	await button('Sign in to RSVP').waitFor();
	assert.deepEqual(guestReplies, []);
	await proof('choice');
	await nameOnly.click();
	await nameInput.waitFor();
	assert(await nameInput.evaluate((el) => el === document.activeElement));
	await nameInput.fill('Alex');
	// The access request is already over. Losing visibility must not discard the host draft.
	await invitation.locator('button[value=signin]:not([aria-disabled])').waitFor({ timeout: 2000 });
	await hidden(true);
	await hidden(false);
	assert.equal(await nameInput.inputValue(), 'Alex');
	assert.equal(await dialog.count(), 1);
	assert.deepEqual(guestReplies, []);
	await proof('form');
	await button('Save RSVP').click();
	await page.getByText('RSVP saved for Alex: Going').waitFor({ timeout: 5000 });
	await proof('saved');
	await sameInvitation();
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'hidden' });
	await assertViewport(390, 844);
	await sameInvitation();
	await page.waitForFunction(() => document.activeElement?.tagName === 'IFRAME', undefined, {
		timeout: 3000
	});
	// The cooldown starts at the tile request, not when the host dialog closes.
	await page.waitForTimeout(6200);
	await rsvp().click();
	await nameOnly.click({ timeout: 5000 });
	await page.getByText('RSVP saved for Alex: Going').waitFor();
	await button('Change').click();
	await nameInput.fill('Sam');
	await page.getByRole('radio', { name: 'Not going' }).click();
	await button('Save RSVP').click();
	await page.getByText('RSVP saved for Sam: Not going').waitFor();
	await button('Cancel RSVP').click();
	await page.getByText('RSVP cancelled.').waitFor();
	await button('Close dialog').click();
	await dialog.waitFor({ state: 'hidden' });
	await sameInvitation();
	assert.deepEqual(
		guestReplies,
		[
			{ action: 'save', name: 'Alex', status: 'going' },
			{ action: 'read' },
			{ action: 'save', name: 'Sam', status: 'notgoing' },
			{ action: 'cancel' }
		].map((reply) => ({ id: inviteId, secret: null, cid: event.cid, reply }))
	);
	assert.equal(logins.length, 1);
	for (const failure of [
		{ state: 'invalid' },
		{
			state: 'event',
			actorDid: host,
			rkey: key,
			eventData: { ...fixture.privateEvent, cid: replacement.cid }
		}
	]) {
		pendingFailure = failure;
		await page.reload();
		invitation = await waitForInvitation();
		await rsvp().click();
		await dialog.getByRole('alert').waitFor({ timeout: 5000 });
		assert.equal(await nameOnly.count(), 0);
		await sameInvitation();
	}
	pendingFailure = { state: 'unavailable' };
	await page.reload();
	invitation = await waitForInvitation();
	await rsvp().click();
	await button('Try again').waitFor({ timeout: 5000 });
	pendingFailure = null;
	await button('Try again').click();
	await nameOnly.waitFor({ timeout: 5000 });
	await nameOnly.click();
	await nameInput.fill('Draft');
	await hidden(true);
	await hidden(false);
	assert.equal(await nameInput.inputValue(), 'Draft');
	await sameInvitation();
	await page.evaluate(() => window.leave());
	await dialog.waitFor({ state: 'detached', timeout: 5000 });
	assert.equal(guestReplies.length, 4);
	await page.reload();
	invitation = await waitForInvitation();
	await rsvp().click();
	await button('Sign in to RSVP').click({ timeout: 5000 });
	await handle.waitFor({ timeout: 5000 });
	await page.keyboard.press('Escape');
	await handle.waitFor({ state: 'hidden' });
	await sameInvitation();
	for (const viewer of [null, account]) {
		guestEnabled = !!viewer;
		await page.context().clearCookies();
		fixture.account = viewer;
		if (page.url() === customUrl) await page.reload();
		else await page.goto(customUrl);
		invitation = await waitForInvitation();
		await assertViewport(390, 844);
		const contexts = await invitation.evaluate(() => window.contexts);
		assert(contexts.length);
		for (const forbidden of [inviteId, inviteSecret, account, 'guestOffer', 'hasReceipt', 'Alex'])
			assert(!JSON.stringify(contexts).includes(forbidden));
		await rsvp().click({ timeout: 5000 });
		await page.waitForURL(origin + invitePath, { timeout: 5000 });
		await button(viewer ? 'Going' : 'Log in to RSVP').waitFor({ timeout: 5000 });
		assert.equal(await page.locator('iframe').count(), 0);
		assert.deepEqual(privateWrites, []);
		assert.deepEqual(joins, []);
		if (!viewer) {
			assert.equal(await nameOnly.count(), 0);
			assert.equal(await button('RSVP').count(), 0);
			assert.equal(logins.length, 1);
			guestEnabled = true;
			await page.reload();
			await button('RSVP').waitFor({ timeout: 5000 });
			assert.equal(await button('RSVP').count(), 1);
			assert.equal(await button('Log in to RSVP').count(), 0);
			assert.equal(await button('RSVP with a name').count(), 0);
			await proof('native');
			await button('RSVP').click();
			await nameOnly.waitFor();
			await proof('native-choice');
			await nameOnly.click();
			await nameInput.waitFor();
			await page.keyboard.press('Escape');
			await dialog.waitFor({ state: 'hidden' });
			assert(await button('RSVP').evaluate((el) => el === document.activeElement));
			assert.equal(page.url(), origin + invitePath);
			await button('RSVP').click();
			await nameOnly.click();
			await nameInput.fill('Draft');
			await page.evaluate((did) => window.switchAccount(did), account);
			await dialog.waitFor({ state: 'detached', timeout: 5000 });
			assert.equal(guestReplies.length, 4);
		} else {
			await button('Going').click();
			await page.waitForFunction(() => window.arrival, undefined, { timeout: 5000 });
			assert.deepEqual(joins, [{ id: inviteId, secret: null, cid: event.cid, status: 'going' }]);
			assert.equal(guestReplies.length, 4);
		}
	}
	fixture.member = { account, initial: null };
	const beforeMember = transfers;
	const firstRead =
		covers &&
		page.waitForRequest((request) => request.url().includes('/picture/'), { timeout: 10000 });
	await page.goto(origin);
	invitation = await waitForInvitation();
	if (covers) await firstRead;
	for (const [label, confirm] of [
		['Going', 'I’m going'],
		['Interested', 'Interested'],
		['Cancel RSVP', 'Cancel RSVP']
	]) {
		await invitation.getByRole('button', { name: label, exact: true }).click({ timeout: 5000 });
		const dialog = page.getByRole('dialog');
		await dialog.waitFor({ timeout: 5000 });
		assert((await dialog.innerText()).includes(space));
		await dialog.getByRole('button', { name: confirm, exact: true }).click();
		await invitation
			.getByText(label === 'Cancel RSVP' ? 'RSVP cancelled.' : 'RSVP saved.', { exact: true })
			.waitFor({ timeout: 5000 });
		if (covers) {
			delayed.resolve();
			await checkCover(invitation);
			assert.equal(memberReads, 2, 'One cancelled read and one retry across RSVP refreshes');
		}
	}
	assert.deepEqual(privateWrites, ['going', 'interested', null]);
	if (covers) assert.equal(transfers - beforeMember, 1, 'No repeated member cover on RSVP updates');
	assert.equal(writes.length, 3);
	assert.equal(probedRestrictedProfile, false);
	console.log(
		'Passed: private invitation chooser, name-only save, edit, cancel, draft retention and teardown, stale and revoked prompts, native fallback, signed-in join and member RSVP, standard DASL, upload, guest sign-in dismissal, retry, teardown, mocked OAuth return without write, pinned edge-to-edge desktop and mobile, inner scroll, decline, create across hidden return, update, cancel, cleanup, ?native and stale pin fallback.'
	);
} finally {
	await cleanup.disposeAsync();
}
