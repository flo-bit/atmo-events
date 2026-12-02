// A sign-in the PDS rejects for its scopes is tried once more with the required permissions only,
// and the person is told what could not be asked for. A sign-in that failed is said so.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import { ATMO, PDS, createPerson, hasStoredSession, signIn } from './network';

const run = Date.now().toString(36);

let browser: Browser;
const contexts: BrowserContext[] = [];
beforeAll(async () => {
	browser = await chromium.launch();
});
afterAll(async () => {
	await Promise.all(contexts.map((context) => context.close().catch(() => {})));
	await browser?.close();
});

describe('a sign-in the PDS rejects for its scopes', () => {
	it('is tried once more with the required permissions only, and says what is missing', async () => {
		const who = await createPerson(`scope${run}`);
		const asked: string[] = [];
		const page = await signIn(browser, who, {
			// The first authorization request comes back as a PDS sends a rejected one: to atmo's
			// callback with the error and the request's state, which the browser knows from the
			// name of the cookie that binds the flow to it. Later requests reach the PDS.
			prepare: async (page) => {
				let rejected = false;
				await page.route(`${new URL(PDS).origin}/oauth/authorize?*`, async (route) => {
					asked.push(route.request().url());
					if (rejected) return route.continue();
					rejected = true;
					const cookies = await page.context().cookies(ATMO);
					const flow = cookies.find((cookie) => cookie.name.startsWith('atproto_oauth_'));
					const back = new URL('/oauth/callback', ATMO);
					back.searchParams.set('state', flow!.name.slice('atproto_oauth_'.length));
					back.searchParams.set('error', 'invalid_scope');
					back.searchParams.set('error_description', 'Unable to retrieve space declarations');
					await route.fulfill({ status: 303, headers: { location: back.href } });
				});
			}
		});
		contexts.push(page.context());

		// Exactly one retry, and they are in.
		expect(asked).toHaveLength(2);
		expect(await page.getByRole('status').textContent()).toContain(
			'Private events and Bluesky posts could not be requested.'
		);
		expect(new URL(page.url()).search).toBe('');
		expect(await hasStoredSession(who.did)).toBe(true);

		// The grant has no private events in it: making one asks for the permission first.
		await page.goto(`${ATMO}/create`, { waitUntil: 'networkidle' });
		expect(new URL(page.url()).pathname).toBe('/create');
		await page.getByText('Private', { exact: true }).click();
		await page.getByRole('dialog').getByTestId('grant-notice').waitFor({ timeout: 30_000 });
	});
});

describe('a sign-in that failed at the callback', () => {
	it('is said in one line, and a refusal by the person is not', async () => {
		const context = await browser.newContext({ ignoreHTTPSErrors: true });
		contexts.push(context);
		const page = await context.newPage();
		await page.goto(`${ATMO}/?error=auth_failed`, { waitUntil: 'networkidle' });
		expect(await page.getByRole('alert').textContent()).toContain('Could not sign in. Try again.');

		await page.goto(`${ATMO}/?error=auth_denied&error_code=access_denied`, {
			waitUntil: 'networkidle'
		});
		expect(await page.getByText('Could not sign in').count()).toBe(0);
	});
});
