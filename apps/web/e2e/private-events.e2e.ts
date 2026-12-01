// A private event on a PDS with spaces: the host makes it and adds a guest, the guest opens it and
// answers, the host sees the answer, and someone who wasn't added can't read it. Every step goes
// through real sign-ins and consent at the PDS, and what lands there is checked at the PDS.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { ATMO, EVENT, PDS, authorize, createPerson, records, signIn, type Person } from './network';
import { turnOnPrivateEventsBeta } from './private-events-gate';

const run = Date.now().toString(36);
const eventName = `Secret dinner ${run}`;
const soon = { timeout: 30_000, interval: 500 };

let browser: Browser;
beforeAll(async () => {
	browser = await chromium.launch();
});
afterAll(async () => {
	await browser?.close();
});

/** Asks for private event permissions from a page that offers it, and comes back with them. The
 *  PDS keeps no session from the first sign-in, so it asks for the password again. */
async function allow(page: Page, who: Person, button: RegExp) {
	await page.getByRole('button', { name: button }).first().click();
	await page.waitForURL((url) => url.origin !== ATMO, { timeout: 30_000 });
	await page.waitForLoadState('networkidle').catch(() => {});
	const password = page.locator('input[name=password]');
	if (await password.count()) {
		await password.fill(who.password);
		await page.locator('button[type=submit]').last().click();
		await password.waitFor({ state: 'detached', timeout: 45_000 });
	}
	await authorize(page);
}

describe('a private event on a PDS with spaces', () => {
	let host: Person;
	let guest: Person;
	let outsider: Person;
	let hostPage: Page;
	let eventPath: string;

	it('is made by its host, in a space on their PDS and not in their public repo', async () => {
		host = await createPerson(`phost${run}`);
		guest = await createPerson(`pguest${run}`);
		outsider = await createPerson(`pout${run}`);
		await turnOnPrivateEventsBeta(host);

		hostPage = await signIn(browser, host);
		await hostPage.goto(`${ATMO}/create`, { waitUntil: 'networkidle' });
		// Hosting asks for its own permission, at the PDS, before anything is typed.
		await allow(hostPage, host, /^allow private events$/i);
		expect(new URL(hostPage.url()).pathname).toBe('/create');
		await expect.poll(() => hostPage.getByTestId('ask-first').count()).toBe(0);

		await hostPage.locator('main [contenteditable=true]').first().click();
		await hostPage.keyboard.type(eventName);
		await hostPage.getByRole('button', { name: /^start date/i }).click();
		await hostPage.keyboard.press('ArrowRight');
		await hostPage.keyboard.press('Enter');
		await hostPage.getByText('Private', { exact: true }).click();
		await hostPage.getByRole('button', { name: /^make it private$/i }).click();
		await expect
			.poll(() => hostPage.getByText('Only people you invite can see it.').count())
			.toBeGreaterThan(0);
		await hostPage.getByRole('button', { name: /^publish/i }).click();
		await hostPage.waitForURL((url) => url.pathname.includes('/private/'), { timeout: 45_000 });
		await hostPage.waitForLoadState('networkidle');
		eventPath = new URL(hostPage.url()).pathname;
		await hostPage.getByRole('heading', { name: eventName }).first().waitFor();

		// Nothing about it in the host's public repo.
		const published = await records<{ name?: string }>(host.handle, EVENT);
		expect(published.find((r) => r.value.name === eventName)).toBeUndefined();
	});

	it('is closed to anyone without the host’s own credentials, at the PDS itself', async () => {
		const rkey = eventPath.split('/').pop()!;
		const space = `at:space/${host.did}/community.lexicon.calendar.collection/${rkey}`;
		const url = new URL('/xrpc/com.atproto.space.getRecord', PDS);
		url.search = new URLSearchParams({
			space,
			repo: host.did,
			collection: EVENT,
			rkey
		}).toString();
		// The host reads it, so the request is right and the refusals below are the space's.
		const own = await fetch(url, { headers: { authorization: `Bearer ${host.token}` } });
		expect(own.status).toBe(200);
		expect(await own.text()).toContain(eventName);
		// Signed out, and as someone who wasn't added: neither gets the record.
		for (const token of [undefined, outsider.token]) {
			const response = await fetch(url, {
				headers: token ? { authorization: `Bearer ${token}` } : {}
			});
			expect(response.ok).toBe(false);
			expect(await response.text()).not.toContain(eventName);
		}
	});

	it('lets the host add a guest by handle', async () => {
		await hostPage.getByRole('textbox', { name: /guest's handle/i }).fill(guest.handle);
		await hostPage.getByRole('button', { name: /^add$/i }).click();
		const row = hostPage.locator(`[data-guest="${guest.did}"]`);
		await row.waitFor({ timeout: 30_000 });
		await expect.poll(() => row.textContent(), soon).toContain("Added, hasn't answered");
	});

	it('shows the guest the event, and takes their answer', async () => {
		const page = await signIn(browser, guest);
		await page.goto(`${ATMO}${eventPath}`, { waitUntil: 'networkidle' });
		// A guest grants atmo access to private events once, at their own PDS.
		await allow(page, guest, /^allow atmo to open private events$/i);
		expect(new URL(page.url()).pathname).toBe(eventPath);
		await page.getByRole('heading', { name: eventName }).first().waitFor();

		await page.getByRole('button', { name: /^going$/i }).click();
		// Read again from the PDS on a fresh load: the answer is the guest's own, in the space.
		await expect
			.poll(async () => {
				await page.reload({ waitUntil: 'networkidle' });
				return page.getByText("You're Going").count();
			}, soon)
			.toBeGreaterThan(0);
		await page.context().close();
	});

	it('shows the host the guest’s answer', async () => {
		// A fresh tab, signed in as the host: the page they had open has been through a lot.
		const page = await hostPage.context().newPage();
		await expect
			.poll(async () => {
				await page.goto(`${ATMO}${eventPath}`, { waitUntil: 'networkidle' });
				return page.locator(`[data-guest="${guest.did}"]`).textContent();
			}, soon)
			.toContain('Going');
		await hostPage.context().close();
	});

	it('keeps someone who was not added out', async () => {
		const page = await signIn(browser, outsider);
		await page.goto(`${ATMO}${eventPath}`, { waitUntil: 'networkidle' });
		await allow(page, outsider, /^allow atmo to open private events$/i);
		const response = await page.reload({ waitUntil: 'networkidle' });
		expect(response?.status()).toBe(404);
		await page.getByText("This event isn't available").first().waitFor();
		expect(await page.content()).not.toContain(eventName);
		await page.context().close();
	});
});
