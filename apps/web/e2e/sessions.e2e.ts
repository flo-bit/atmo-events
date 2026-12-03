// Where a sign-in is kept: in atmo's own session database (OAUTH_DB, local D1 here), through the
// OAuth library. Signing out signs out only that browser and keeps it (the host's invite links act
// with it), signing in again stores a new one, and it outlives the process that stored it.
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import {
	ATMO,
	createPerson,
	hasStoredSession,
	restartAtmo,
	signIn,
	signInAgain,
	signOut,
	type Person
} from './network';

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

/** Creating an event sends a signed-out visitor to /login, so staying on /create means signed in. */
async function signedInAt(page: Page) {
	await page.goto(`${ATMO}/create`, { waitUntil: 'networkidle' });
	return new URL(page.url()).pathname === '/create';
}

describe('a sign-in kept in the session database', () => {
	let who: Person;
	let page: Page;

	it('is stored when they sign in', async () => {
		who = await createPerson(`sess${run}`);
		expect(await hasStoredSession(who.did)).toBe(false);
		page = await signIn(browser, who);
		contexts.push(page.context());
		expect(await signedInAt(page)).toBe(true);
		expect(await hasStoredSession(who.did)).toBe(true);
	});

	it('is kept when they sign out, and the browser is signed out', async () => {
		await page.goto(ATMO, { waitUntil: 'networkidle' });
		await signOut(page);
		expect(await hasStoredSession(who.did)).toBe(true);
		expect(await signedInAt(page)).toBe(false);
		const cookies = await page.context().cookies(ATMO);
		expect(cookies.filter((cookie) => cookie.name === 'did' && cookie.value !== '')).toEqual([]);
	});

	it('is stored again when they sign in again', async () => {
		await page.goto(ATMO, { waitUntil: 'networkidle' });
		await signInAgain(page, who);
		expect(await signedInAt(page)).toBe(true);
		expect(await hasStoredSession(who.did)).toBe(true);
	});

	it('survives a restart of atmo', async () => {
		// Off atmo first: an open page's dev client reloads it when the server comes back, which
		// cuts off a navigation made at that moment.
		await page.goto('about:blank');
		await restartAtmo(inject('restartUrl'));
		expect(await hasStoredSession(who.did)).toBe(true);
		expect(await signedInAt(page)).toBe(true);
	});
});
