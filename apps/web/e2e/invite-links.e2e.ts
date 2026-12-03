// Invite links to a private event, on a PDS with spaces: the host makes a link, a signed-out
// visitor sees the event through it, a guest signs in through it and answers, which puts them on
// the event's list; the host revokes it; a link keeps working after the host signs out, and once
// the host's grant is gone a link says so. Every step
// goes through real sign-ins and consent at the PDS, and what lands there is checked at the PDS.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { P256Keypair } from '@atproto/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import {
	ATMO,
	PDS,
	authorize,
	createPerson,
	dropStoredSession,
	hasStoredSession,
	signIn,
	signInAgain,
	signOut,
	type Person
} from './network';

const run = Date.now().toString(36);
const eventName = `Invited dinner ${run}`;
const soon = { timeout: 30_000, interval: 500 };

/** Set to a folder to keep a picture of each state. */
const SCREENSHOTS = process.env.E2E_SCREENSHOT_DIR?.trim();
async function shot(page: Page, name: string) {
	if (!SCREENSHOTS) return;
	mkdirSync(SCREENSHOTS, { recursive: true });
	await page.screenshot({ path: join(SCREENSHOTS, `${name}.png`), fullPage: true });
}

let browser: Browser;
const contexts: BrowserContext[] = [];
beforeAll(async () => {
	browser = await chromium.launch();
});
afterAll(async () => {
	await Promise.all(contexts.map((context) => context.close().catch(() => {})));
	await browser?.close();
});

/** A browser nobody is signed in to. */
async function freshPage() {
	const context = await browser.newContext({ ignoreHTTPSErrors: true });
	contexts.push(context);
	return context.newPage();
}

/** What the host's PDS answers someone who asks to read the space, as atmo asks for them. */
async function mayRead(who: Person, space: string) {
	const call = async (path: string, init: { token?: string; body?: unknown } = {}) => {
		const response = await fetch(new URL(`/xrpc/${path}`, PDS), {
			method: init.body ? 'POST' : 'GET',
			headers: {
				...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
				...(init.body ? { 'content-type': 'application/json' } : {})
			},
			body: init.body ? JSON.stringify(init.body) : undefined
		});
		return { status: response.status, body: (await response.json()) as Record<string, unknown> };
	};
	const delegated = await call(
		`com.atproto.space.getDelegationToken?${new URLSearchParams({ space })}`,
		{ token: who.token }
	);
	expect(delegated.status).toBe(200);
	const key = await P256Keypair.create();
	const answer = await call('com.atproto.space.authorizeSpaceSync', {
		body: { space, credentialKey: key.did(), delegationToken: delegated.body.token }
	});
	return answer.status === 200;
}

/** The event's cover image on a link's page, once it has loaded from the link's own picture route:
 *  its address, and whether the browser drew it. */
async function coverImage(page: Page, link: string) {
	const route = `${new URL(link).pathname}/picture/`;
	const image = page.locator(`img[src^="${route}"]`).first();
	await image.waitFor({ timeout: 30_000 });
	await expect
		.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth), soon)
		.toBeGreaterThan(0);
	return (await image.getAttribute('src'))!;
}

/** Whether a browser holds a pending invitation: the cookie a link's page leaves when it shows
 *  the event (its name on the dev server, where there is no `__Host-` prefix). */
async function holdsPending(page: Page) {
	const cookies = await page.context().cookies(ATMO);
	return cookies.some((cookie) => cookie.name === 'invite_pending' && cookie.value !== '');
}

/** Every address a page asks for, from now on. */
function requestsOf(page: Page) {
	const asked: string[] = [];
	page.on('request', (request) => asked.push(request.url()));
	return asked;
}

const heading = (page: Page) => page.getByRole('heading', { name: eventName }).first();
const inviteState = (page: Page, state: string) => page.locator(`[data-invite="${state}"]`);

/** Makes a new link from the host's event page, and reads it off the page. */
async function copyInviteLink(page: Page) {
	await page.getByRole('button', { name: /^copy invite link$/i }).click();
	const shown = page.getByRole('textbox', { name: /^invite link$/i });
	await shown.waitFor({ timeout: 30_000 });
	return shown.inputValue();
}

describe('an invite link to a private event', () => {
	let host: Person;
	let guest: Person;
	let late: Person;
	let hostPage: Page;
	let guestPage: Page;
	let eventPath: string;
	let space: string;
	let link: string;
	let secondLink: string;
	/** The cover image's address on the first link's page. */
	let picture: string;

	it('is made by the host, with its secret in the fragment', async () => {
		host = await createPerson(`ihost${run}`);
		guest = await createPerson(`iguest${run}`);
		late = await createPerson(`ilate${run}`);

		hostPage = await signIn(browser, host);
		contexts.push(hostPage.context());
		await hostPage.goto(`${ATMO}/create`, { waitUntil: 'networkidle' });
		await hostPage.locator('main [contenteditable=true]').first().click();
		await hostPage.keyboard.type(eventName);
		await hostPage.getByRole('button', { name: /^start date/i }).click();
		await hostPage.keyboard.press('ArrowRight');
		await hostPage.keyboard.press('Enter');
		await hostPage.getByText('Private', { exact: true }).click();
		await hostPage
			.getByRole('dialog')
			.getByText('Only people you invite, by link or by handle, can see it.')
			.waitFor();
		await hostPage.getByRole('button', { name: /^make it private$/i }).click();
		await hostPage.getByRole('button', { name: /^publish/i }).click();
		await hostPage.waitForURL((url) => url.pathname.includes('/private/'), { timeout: 45_000 });
		await hostPage.waitForLoadState('networkidle');
		eventPath = new URL(hostPage.url()).pathname;
		await heading(hostPage).waitFor();
		const rkey = eventPath.split('/').pop()!;
		space = `at:space/${host.did}/community.lexicon.calendar.collection/${rkey}`;

		link = await copyInviteLink(hostPage);
		const url = new URL(link);
		expect(url.origin).toBe(ATMO);
		expect(url.pathname).toMatch(/^\/invite\/[A-Za-z0-9_-]{22}$/);
		expect(url.search).toBe('');
		expect(url.hash).toMatch(/^#[A-Za-z0-9_-]{43}$/);
		// The host sees that a link exists, and can revoke it. Another click copies the same link.
		const row = hostPage.locator('[data-invite-link]');
		await expect.poll(() => row.count(), soon).toBe(1);
		await row.getByRole('button', { name: /^revoke$/i }).waitFor();
		// Its row is one line beside Revoke, in the page's real sidebar.
		const date = row.locator(':scope > span').first();
		const { height, lineHeight, cut } = await date.evaluate((el) => ({
			height: el.getBoundingClientRect().height,
			lineHeight: parseFloat(getComputedStyle(el).lineHeight),
			cut: el.scrollWidth > el.clientWidth
		}));
		expect(height).toBeLessThan(lineHeight * 1.5);
		expect(cut).toBe(false);
		await shot(hostPage, '1-host-link-controls');
		await shot(hostPage, '11-host-link-row-one-line');
	});

	it('gives nothing away on a GET: the page’s own answer has no event in it', async () => {
		const response = await fetch(link.split('#')[0]);
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toContain('no-store');
		expect(response.headers.get('referrer-policy')).toBe('no-referrer');
		expect(response.headers.get('x-robots-tag')).toContain('noindex');
		const html = await response.text();
		expect(html).not.toContain(eventName);
		// A preview of no event: the same fixed picture for every link.
		expect(html).toContain(
			`<meta property="og:image" content="${new URL(link).origin}/og-invite.png"/>`
		);
		expect(html).toContain('<meta property="og:title" content="You\'re invited"/>');
		expect(html).not.toContain(host.did);
	});

	it('shows a signed-out visitor the event, and not the guest list', async () => {
		const page = await freshPage();
		const asked = requestsOf(page);
		await page.goto(link, { waitUntil: 'networkidle' });
		await heading(page).waitFor({ timeout: 30_000 });
		await page.getByText('Private event. Answering adds you to its guest list.').waitFor();
		await page.getByRole('button', { name: /^log in to rsvp$/i }).waitFor();
		expect(await page.getByTestId('guest-list').count()).toBe(0);
		expect(await page.content()).not.toContain(guest.did);
		expect(await page.locator('meta[property="og:image"]').getAttribute('content')).toMatch(
			/\/og-invite\.png$/
		);
		expect(await page.locator('meta[name=robots]').first().getAttribute('content')).toContain(
			'noindex'
		);
		// The cover image, which atmo fetched with the host's session and serves itself: the
		// visitor's browser asked the host's server for nothing.
		picture = await coverImage(page, link);
		expect(asked.filter((url) => new URL(url).origin === new URL(PDS).origin)).toEqual([]);
		expect(asked.filter((url) => url.includes(new URL(link).hash.slice(1)))).toEqual([]);
		// Shown the event, the browser holds the pending invitation that its pictures go by.
		expect(await holdsPending(page)).toBe(true);
		await shot(page, '2-invite-signed-out');
		await shot(page, '8-preview-cover-signed-out');
		// Seeing it added no one.
		expect(await mayRead(guest, space)).toBe(false);
	});

	it('serves the picture only to a browser that showed the link’s secret, and only one the event cites', async () => {
		const address = `${ATMO}${picture}`;
		// No pending invitation: a browser that never opened the link.
		const bare = await fetch(address);
		expect(bare.status).toBe(404);
		expect(bare.headers.get('cache-control')).toBe('no-store');

		// One that did: the picture, as an image that cannot run, kept by that browser alone.
		const page = await freshPage();
		await page.goto(link, { waitUntil: 'networkidle' });
		await coverImage(page, link);
		const served = await page.request.get(address);
		expect(served.status()).toBe(200);
		const headers = served.headers();
		expect(headers['content-type']).toMatch(/^image\/(png|jpeg|webp|gif|avif)$/);
		expect(headers['x-content-type-options']).toBe('nosniff');
		expect(headers['content-security-policy']).toBe("default-src 'none'; sandbox");
		expect(headers['cache-control']).toBe('private, no-cache');
		expect(headers['referrer-policy']).toBe('no-referrer');
		expect((await served.body()).length).toBeGreaterThan(100);
		// It asks again before using its copy, and is told it still may.
		const again = await page.request.get(address, {
			headers: { 'if-none-match': headers.etag }
		});
		expect(again.status()).toBe(304);

		// A blob the event does not cite, and the same picture under another link's address.
		const uncited = address.replace(
			/[^/]+$/,
			'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy'
		);
		expect((await page.request.get(uncited)).status()).toBe(404);
		const elsewhere = address.replace(/\/invite\/[^/]+/, `/invite/${'A'.repeat(22)}`);
		expect((await page.request.get(elsewhere)).status()).toBe(404);
	});

	it('lets a guest sign in through the link, without the secret in any address', async () => {
		guestPage = await freshPage();
		const visited: string[] = [];
		guestPage.on('request', (request) => visited.push(request.url()));
		await guestPage.goto(link, { waitUntil: 'networkidle' });
		await heading(guestPage).waitFor({ timeout: 30_000 });
		await signInAgain(guestPage, guest, /^log in to rsvp$/i);

		// Back on the link's page, whose address lost its fragment on the way.
		const back = new URL(guestPage.url());
		expect(back.pathname).toBe(new URL(link).pathname);
		expect(back.hash).toBe('');
		await heading(guestPage).waitFor({ timeout: 30_000 });
		await guestPage.getByRole('button', { name: /^going$/i }).waitFor();
		// Signed in, the cover image is there as well, by the pending invitation.
		await coverImage(guestPage, link);
		await shot(guestPage, '3-invite-signed-in');
		await shot(guestPage, '9-preview-cover-signed-in');

		const secret = new URL(link).hash.slice(1);
		expect(visited.filter((url) => url.includes(secret))).toEqual([]);
		// Signed in, and still not on the list: only an answer adds them.
		expect(await mayRead(guest, space)).toBe(false);
	});

	it('adds the guest when they answer, and shows them the event as any guest', async () => {
		await guestPage.getByRole('button', { name: /^going$/i }).click();
		await guestPage.waitForURL((url) => url.pathname === eventPath, { timeout: 45_000 });
		await heading(guestPage).waitFor({ timeout: 30_000 });
		await guestPage.getByText("You're Going").first().waitFor({ timeout: 30_000 });
		expect(await mayRead(guest, space)).toBe(true);

		// A fresh load reads it all from the PDS with the guest's own access: their answer, and the
		// list of who is going, which the link's page never showed.
		await guestPage.reload({ waitUntil: 'networkidle' });
		await guestPage.getByText("You're Going").first().waitFor({ timeout: 30_000 });
		await guestPage.getByText('Going', { exact: true }).first().waitFor();
		await expect.poll(() => guestPage.locator('main').textContent(), soon).toMatch(/1\s*Going/);
		await shot(guestPage, '4-guest-after-answer');
	});

	it('shows the host the answer', async () => {
		const page = await hostPage.context().newPage();
		await expect
			.poll(async () => {
				await page.goto(`${ATMO}${eventPath}`, { waitUntil: 'networkidle' });
				return page.locator(`[data-guest="${guest.did}"]`).textContent();
			}, soon)
			.toContain('Going');
		await page.close();
	});

	it('sends a guest who opens the link again to the event, where their answer is', async () => {
		await guestPage.goto(link, { waitUntil: 'networkidle' });
		await guestPage.waitForURL((url) => url.pathname === eventPath, { timeout: 30_000 });
		await heading(guestPage).waitFor({ timeout: 30_000 });
		await guestPage.getByText("You're Going").first().waitFor({ timeout: 30_000 });
		await shot(guestPage, '10-returning-guest');
		// Sent on to the event, they are left no pending invitation.
		expect(await holdsPending(guestPage)).toBe(false);

		// The host too, as before.
		const page = await hostPage.context().newPage();
		await page.goto(link, { waitUntil: 'networkidle' });
		await page.waitForURL((url) => url.pathname === eventPath, { timeout: 30_000 });
		expect(await holdsPending(page)).toBe(false);
		await page.close();
	});

	it('shows a signed-in stranger the plain preview, and adds no one', async () => {
		const stranger = await createPerson(`istr${run}`);
		const page = await signIn(browser, stranger);
		contexts.push(page.context());
		const asked = requestsOf(page);
		await page.goto(link, { waitUntil: 'networkidle' });
		await heading(page).waitFor({ timeout: 30_000 });
		await page.getByText('Private event. Answering adds you to its guest list.').waitFor();
		await page.getByRole('button', { name: /^going$/i }).waitFor();
		expect(new URL(page.url()).pathname).toBe(new URL(link).pathname);
		expect(await page.getByText("You're Going").count()).toBe(0);
		expect(await page.getByTestId('guest-list').count()).toBe(0);
		await coverImage(page, link);
		// Their browser asked the host's server for nothing, and they are on no list.
		expect(asked.filter((url) => new URL(url).origin === new URL(PDS).origin)).toEqual([]);
		expect(await mayRead(stranger, space)).toBe(false);

		// Their pending invitation goes when they sign out, so the next person at this browser
		// gets neither the event's pictures nor the link without its secret.
		const cover = `${ATMO}${picture}`;
		expect(await holdsPending(page)).toBe(true);
		expect((await page.request.get(cover)).status()).toBe(200);
		await signOut(page);
		expect(await holdsPending(page)).toBe(false);
		expect((await page.request.get(cover)).status()).toBe(404);
		await page.goto(link.split('#')[0], { waitUntil: 'networkidle' });
		await inviteState(page, 'no-fragment').waitFor({ timeout: 30_000 });
	});

	it('stops working for a new person once revoked, while the earlier guest keeps access', async () => {
		await hostPage.reload({ waitUntil: 'networkidle' });
		await hostPage
			.locator('[data-invite-link]')
			.getByRole('button', { name: /^revoke$/i })
			.click();
		await expect.poll(() => hostPage.locator('[data-invite-link]').count(), soon).toBe(0);

		const page = await signIn(browser, late);
		contexts.push(page.context());
		await page.goto(link, { waitUntil: 'networkidle' });
		await inviteState(page, 'invalid').waitFor({ timeout: 30_000 });
		expect(await page.content()).not.toContain(eventName);
		expect(await mayRead(late, space)).toBe(false);
		await shot(page, '5-revoked-link');
		// Its picture is gone with it, also for a browser that opened the link while it worked.
		const earlier = await guestPage.request.get(`${ATMO}${picture}`);
		expect(earlier.status()).toBe(404);
		// A made-up link reads the same.
		const unknown = `${ATMO}/invite/${'A'.repeat(22)}#${'A'.repeat(43)}`;
		const other = await freshPage();
		await other.goto(unknown, { waitUntil: 'networkidle' });
		await inviteState(other, 'invalid').waitFor({ timeout: 30_000 });
		expect(await other.locator('main').textContent()).toBe(
			await page.locator('main').textContent()
		);

		// The guest who answered before is still let in.
		expect(await mayRead(guest, space)).toBe(true);
		await guestPage.goto(`${ATMO}${eventPath}`, { waitUntil: 'networkidle' });
		await heading(guestPage).waitFor({ timeout: 30_000 });
	});

	it('asks a guest who signed in without private events for them, with no one named in any address', async () => {
		secondLink = await copyInviteLink(hostPage);
		expect(secondLink).not.toBe(link);
		const asker = await createPerson(`inog${run}`);
		const page = await signIn(browser, asker, { untick: [/^private events$/i] });
		contexts.push(page.context());
		const visited: string[] = [];
		page.on('request', (request) => visited.push(request.url()));
		await page.goto(secondLink, { waitUntil: 'networkidle' });
		await heading(page).waitFor({ timeout: 30_000 });
		const allow = page.getByRole('button', { name: /^allow atmo to open private events$/i });
		await allow.waitFor();
		expect(await page.getByRole('button', { name: /^going$/i }).count()).toBe(0);
		await shot(page, '6-invite-needs-permission');
		expect(await mayRead(asker, space)).toBe(false);

		// They allow it at their PDS, which may ask for the password again.
		await allow.click();
		await page.waitForURL((url) => url.origin !== ATMO, { timeout: 30_000 });
		const password = page.locator('input[name=password]');
		const consent = page.getByRole('button', { name: /^authorize$/i });
		await password.or(consent).first().waitFor({ timeout: 30_000 });
		if (await password.isVisible()) {
			await password.fill(asker.password);
			await page.locator('button[type=submit]').last().click();
			await password.waitFor({ state: 'detached', timeout: 45_000 });
		}
		await authorize(page);

		// Back on the link's page: its address is the link's and nothing else, and no address atmo
		// was asked for on the way holds the link's id beside the person.
		const back = new URL(page.url());
		expect(back.pathname).toBe(new URL(secondLink).pathname);
		expect(back.search).toBe('');
		const linkId = back.pathname.split('/').pop()!;
		const did = encodeURIComponent(asker.did);
		expect(
			visited.filter(
				(url) => url.includes(linkId) && (url.includes(asker.did) || url.includes(did))
			)
		).toEqual([]);
		await heading(page).waitFor({ timeout: 30_000 });
		await page.getByRole('button', { name: /^going$/i }).waitFor();
		// Allowing it added no one either.
		expect(await mayRead(asker, space)).toBe(false);
	});

	it('keeps working after the host signs out', async () => {
		await hostPage.goto(ATMO, { waitUntil: 'networkidle' });
		await signOut(hostPage);
		expect(await hasStoredSession(host.did)).toBe(true);

		const page = await freshPage();
		await page.goto(secondLink, { waitUntil: 'networkidle' });
		await heading(page).waitFor({ timeout: 30_000 });
		expect(await inviteState(page, 'host-away').count()).toBe(0);
	});

	it('says the host must sign in again once the host’s grant is gone', async () => {
		await dropStoredSession(host.did);
		expect(await hasStoredSession(host.did)).toBe(false);

		const page = await freshPage();
		await page.goto(secondLink, { waitUntil: 'networkidle' });
		await inviteState(page, 'host-away').waitFor({ timeout: 30_000 });
		await page
			.getByText('The host needs to sign in to atmo again before this link works.')
			.waitFor();
		expect(await page.content()).not.toContain(eventName);
		expect(await inviteState(page, 'invalid').count()).toBe(0);
		await shot(page, '7-host-must-sign-in-again');

		// Someone signed in is told the same when they answer... which they cannot reach: the
		// page shows no event to answer. And the link was not used up by any of this.
		const signedIn = await signIn(browser, late);
		contexts.push(signedIn.context());
		await signedIn.goto(secondLink, { waitUntil: 'networkidle' });
		await inviteState(signedIn, 'host-away').waitFor({ timeout: 30_000 });
		expect(await mayRead(late, space)).toBe(false);
	});

	it('works again once the host signs in again', async () => {
		await signInAgain(hostPage, host);
		expect(await hasStoredSession(host.did)).toBe(true);

		const page = await signIn(browser, late);
		contexts.push(page.context());
		await page.goto(secondLink, { waitUntil: 'networkidle' });
		await heading(page).waitFor({ timeout: 30_000 });
		await page.getByRole('button', { name: /^interested$/i }).click();
		await page.waitForURL((url) => url.pathname === eventPath, { timeout: 45_000 });
		await page.getByText("You're Interested").first().waitFor({ timeout: 30_000 });
		expect(await mayRead(late, space)).toBe(true);
	});

	it('shows someone the host took off the list the plain preview again', async () => {
		// `late` answered through the second link, and is on the list.
		const page = await hostPage.context().newPage();
		await page.goto(`${ATMO}${eventPath}`, { waitUntil: 'networkidle' });
		const row = page.locator(`[data-guest="${late.did}"]`);
		await row.waitFor({ timeout: 30_000 });
		await row.getByRole('button', { name: /^remove$/i }).click();
		await expect.poll(() => page.locator(`[data-guest="${late.did}"]`).count(), soon).toBe(0);
		await page.close();
		await expect.poll(() => mayRead(late, space), soon).toBe(false);

		const removed = await signIn(browser, late);
		contexts.push(removed.context());
		await removed.goto(secondLink, { waitUntil: 'networkidle' });
		await heading(removed).waitFor({ timeout: 30_000 });
		await removed.getByText('Private event. Answering adds you to its guest list.').waitFor();
		expect(new URL(removed.url()).pathname).toBe(new URL(secondLink).pathname);
	});
});
