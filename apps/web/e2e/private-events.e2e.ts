// A private event on a PDS with spaces: the host makes it and adds a guest, the guest opens it and
// answers, the host sees the answer, and someone who wasn't added can't read it. Every step goes
// through real sign-ins and consent at the PDS, and what lands there is checked at the PDS.
import { P256Keypair } from '@atproto/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import {
	ATMO,
	EVENT,
	PDS,
	PDS2,
	authorize,
	createPerson,
	records,
	signIn,
	type Person
} from './network';

const run = Date.now().toString(36);
const eventName = `Secret dinner ${run}`;
const soon = { timeout: 30_000, interval: 500 };

let browser: Browser;
/** Each person's browser, closed at the end whatever happened. */
const contexts: BrowserContext[] = [];
beforeAll(async () => {
	// E2E_CHROMIUM_ARGS, split on |, e.g. --host-resolver-rules for a network on another loopback address.
	const args = process.env.E2E_CHROMIUM_ARGS?.split('|').filter(Boolean) ?? [];
	browser = await chromium.launch({ args });
});
afterAll(async () => {
	await Promise.all(contexts.map((context) => context.close().catch(() => {})));
	await browser?.close();
});

/** Signed in, with the browser kept to be closed at the end. */
async function signedIn(who: Person, options?: Parameters<typeof signIn>[2]) {
	const page = await signIn(browser, who, options);
	contexts.push(page.context());
	return page;
}

async function xrpc(path: string, init: { token?: string; body?: unknown; pds?: string } = {}) {
	const response = await fetch(new URL(`/xrpc/${path}`, init.pds ?? PDS), {
		method: init.body ? 'POST' : 'GET',
		headers: {
			...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
			...(init.body ? { 'content-type': 'application/json' } : {})
		},
		body: init.body ? JSON.stringify(init.body) : undefined
	});
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** What the host's PDS answers someone who asks to read the space, as atmo asks for them: a
 *  delegation token from their own PDS, exchanged at the space's for a credential. */
async function askToRead(who: Person, space: string) {
	const delegated = await xrpc(
		`com.atproto.space.getDelegationToken?${new URLSearchParams({ space })}`,
		{ token: who.token, pds: who.pds }
	);
	expect(delegated.status).toBe(200);
	const key = await P256Keypair.create();
	return xrpc('com.atproto.space.authorizeSpaceSync', {
		body: { space, credentialKey: key.did(), delegationToken: delegated.body.token }
	});
}

/** Asks for private event permissions from a page that offers it, and comes back with them. The
 *  PDS may keep no session from the first sign-in, and ask for the password again. */
async function allow(page: Page, who: Person, button: RegExp) {
	await page.getByRole('button', { name: button }).first().click();
	await page.waitForURL((url) => url.origin !== ATMO, { timeout: 30_000 });
	const password = page.locator('input[name=password]');
	const consent = page.getByRole('button', { name: /^authorize$/i });
	// Whichever the PDS shows first, once it has drawn.
	await password.or(consent).first().waitFor({ timeout: 30_000 });
	if (await password.isVisible()) {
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
	let guestPage: Page;
	let eventPath: string;

	it('is made by its host, in a space on their PDS and not in their public repo', async () => {
		host = await createPerson(`phost${run}`);
		// On the second PDS when there is one, so reads cross servers as a real guest's do.
		guest = await createPerson(`pguest${run}`, PDS2);
		outsider = await createPerson(`pout${run}`);

		// Private events are asked for at login, by default, so hosting needs no further step.
		hostPage = await signedIn(host);
		await hostPage.goto(`${ATMO}/create`, { waitUntil: 'networkidle' });

		await hostPage.locator('main [contenteditable=true]').first().click();
		await hostPage.keyboard.type(eventName);
		await hostPage.getByRole('button', { name: /^start date/i }).click();
		await hostPage.keyboard.press('ArrowRight');
		await hostPage.keyboard.press('Enter');
		await hostPage.getByText('Private', { exact: true }).click();
		// Granted at login, so the dialog has nothing to ask.
		expect(await hostPage.getByRole('dialog').getByTestId('grant-notice').count()).toBe(0);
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

	it('lets the host add a guest by handle', async () => {
		await hostPage.getByRole('textbox', { name: /guest's handle/i }).fill(guest.handle);
		await hostPage.getByRole('button', { name: /^add$/i }).click();
		const row = hostPage.locator(`[data-guest="${guest.did}"]`);
		await row.waitFor({ timeout: 30_000 });
		await expect.poll(() => row.textContent(), soon).toContain("Added, hasn't answered");
	});

	it('is let in by the PDS for the guest alone: the space’s list decides', async () => {
		const rkey = eventPath.split('/').pop()!;
		const space = `at:space/${host.did}/community.lexicon.calendar.collection/${rkey}`;
		// Both ask the same way; only the guest is on the list.
		const asGuest = await askToRead(guest, space);
		expect(asGuest.status).toBe(200);
		expect(typeof asGuest.body.credential).toBe('string');
		const asOutsider = await askToRead(outsider, space);
		expect(asOutsider).toMatchObject({ status: 400, body: { error: 'SpaceNotFound' } });

		// And without any credential, the record itself is not given out.
		const query = new URLSearchParams({ space, repo: host.did, collection: EVENT, rkey });
		const signedOut = await xrpc(`com.atproto.space.getRecord?${query}`);
		expect(signedOut).toMatchObject({ status: 401, body: { error: 'AuthMissing' } });
		expect(JSON.stringify(signedOut.body)).not.toContain(eventName);
	});

	it('shows the guest the event, and takes their answer', async () => {
		const page = (guestPage = await signedIn(guest));
		await page.goto(`${ATMO}${eventPath}`, { waitUntil: 'networkidle' });
		await page.getByRole('heading', { name: eventName }).first().waitFor();

		await page.getByRole('button', { name: /^going$/i }).click();
		// Saved once the page says so; a reload before that would cut the save off.
		await page.getByText("You're Going").first().waitFor({ timeout: 30_000 });
		// Read again from the PDS on a fresh load: the answer is the guest's own, in the space.
		await page.reload({ waitUntil: 'networkidle' });
		await page.getByText("You're Going").first().waitFor({ timeout: 30_000 });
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
	});

	it('still shows an event that another app rewrote with pictures the lexicon refuses', async () => {
		const rkey = eventPath.split('/').pop()!;
		const space = `at:space/${host.did}/community.lexicon.calendar.collection/${rkey}`;
		const renamed = `${eventName}, moved`;
		// As another app would write it: straight to the host's PDS, which checks nothing in a
		// space record. An image link that is no link, and a picture that is no blob.
		const put = await xrpc('com.atproto.space.putRecord', {
			token: host.token,
			body: {
				space,
				repo: host.did,
				collection: EVENT,
				rkey,
				record: {
					$type: EVENT,
					name: renamed,
					createdAt: new Date().toISOString(),
					startsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
					uris: [
						{ name: 'Event Image', uri: 'not a link' },
						{ name: 'Menu', uri: 'https://example.com/menu' }
					],
					media: [{ role: 'thumbnail', content: 'https://images.example.com/a.jpg' }]
				}
			}
		});
		expect(put.status).toBe(200);

		// Read live, the guest sees it at once. From the projection, once a view finds its copy a
		// minute old and reads the host's repo again; never "not available" in between.
		const seen = async () => {
			await guestPage.reload({ waitUntil: 'networkidle' });
			if ((await guestPage.getByText("This event isn't available").count()) > 0) return 'gone';
			return (await guestPage.getByRole('heading', { name: renamed }).count()) > 0
				? 'rewritten'
				: 'as before';
		};
		const states: string[] = [];
		await expect
			.poll(
				async () => {
					states.push(await seen());
					return states.at(-1);
				},
				{ timeout: 150_000, interval: 5000 }
			)
			.toBe('rewritten');
		expect(states).not.toContain('gone');
	}, 200_000);

	it('keeps someone who was not added out, also once they allow private events', async () => {
		// They untick private events at login, so the event's page asks first, and they allow it
		// there, at their PDS.
		const page = await signedIn(outsider, { untick: [/^private events$/i] });
		await page.goto(`${ATMO}${eventPath}`, { waitUntil: 'networkidle' });
		await allow(page, outsider, /^allow atmo to open private events$/i);
		expect(new URL(page.url()).pathname).toBe(eventPath);
		const response = await page.reload({ waitUntil: 'networkidle' });
		expect(response?.status()).toBe(404);
		await page.getByText("This event isn't available").first().waitFor();
		expect(await page.content()).not.toContain(eventName);
	});
});
