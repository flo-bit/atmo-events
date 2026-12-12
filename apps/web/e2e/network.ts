// What the e2e tests know about the local network (snowglobe.yml, app e2e), and how they act on
// it: make accounts and write records at its PDS, run atmo's cron, and walk a browser through
// sign-up and sign-in at the PDS.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from 'playwright';
import { localD1File, localDatabaseId } from '../scripts/backfill-local.mjs';

/** atmo's dev server. Its loopback OAuth client returns here (DEV_PORT in src/lib/atproto/settings.ts). */
export const ATMO = process.env.E2E_ATMO || 'http://127.0.0.1:5454';

export const EVENT = 'community.lexicon.calendar.event';
export const RSVP = 'community.lexicon.calendar.rsvp';
export const POST = 'app.bsky.feed.post';
export const STARTER_PACK = 'app.bsky.graph.starterpack';
export const LIST_ITEM = 'app.bsky.graph.listitem';

function required(name: string) {
	const value = process.env[name]?.trim();
	if (!value) throw new Error(`${name} is not set. Run the e2e tests with pnpm test:e2e.`);
	return value;
}

export const PDS = required('E2E_PDS');
/** A second PDS, when the network has one (E2E_PDS2), for a guest on another server. */
export const PDS2 = process.env.E2E_PDS2?.trim() || PDS;
export const BOT_HANDLE = required('E2E_BOT_HANDLE');
/** The network's image CDN, which atmo's PUBLIC_CDN_URL names. */
export const CDN = required('E2E_CDN');
/** atmo's local database on this network, relative to apps/web (LOCAL_STATE_DIR in snowglobe.yml). */
export const ATMO_STATE_DIR = required('E2E_ATMO_STATE_DIR');

const webRoot = fileURLToPath(new URL('..', import.meta.url));

/** The file local D1 keeps atmo's session database in: OAUTH_DB of wrangler.jsonc, under the ID
 *  local dev uses for it. */
let sessionDatabase: Promise<string> | undefined;
function sessionDatabaseFile() {
	return (sessionDatabase ??= (async () => {
		const { unstable_readConfig } = await import('wrangler');
		const database = unstable_readConfig({
			config: join(webRoot, 'wrangler.jsonc')
		}).d1_databases.find((db) => db.binding === 'OAUTH_DB');
		const id = database && localDatabaseId(database);
		if (!id) throw new Error('wrangler.jsonc has no D1 database bound as OAUTH_DB');
		return localD1File(resolve(webRoot, ATMO_STATE_DIR), id);
	})());
}

const isBusy = (error: unknown) =>
	/SQLITE_(BUSY|LOCKED)|database is locked/i.test(
		`${(error as { code?: unknown })?.code ?? ''} ${error instanceof Error ? error.message : ''}`
	);

/** Whether atmo's own session database holds a session for the account, read from its file on
 *  disk, apart from atmo. Never the session itself. */
export async function hasStoredSession(did: string): Promise<boolean> {
	const file = await sessionDatabaseFile();
	if (!existsSync(file)) return false;
	// atmo has the file open and writes to it: wait for a lock rather than fail on it, and try
	// once more if it was still held (a checkpoint right after a restart).
	for (let attempt = 0; ; attempt++) {
		const db = new DatabaseSync(file, { readOnly: true, timeout: 2000 });
		try {
			const row = db
				.prepare('SELECT 1 AS found FROM oauth_sessions WHERE did = ? AND session_json IS NOT NULL')
				.get(did);
			return row?.found === 1;
		} catch (error) {
			if (attempt >= 2 || !isBusy(error)) throw error;
			await new Promise((done) => setTimeout(done, 500));
		} finally {
			db.close();
		}
	}
}

/** Deletes the account's stored session from atmo's session database, as if its grant had ended
 *  (expired, or revoked at the PDS): signing out no longer removes it. */
export async function dropStoredSession(did: string): Promise<void> {
	const db = new DatabaseSync(await sessionDatabaseFile(), { timeout: 5000 });
	try {
		db.prepare('DELETE FROM oauth_sessions WHERE did = ?').run(did);
	} finally {
		db.close();
	}
}

/** Restarts atmo's dev server, keeping its database and its secrets. */
export async function restartAtmo(restartUrl: string) {
	const response = await fetch(restartUrl, { method: 'POST' });
	if (!response.ok) throw new Error(`atmo's restart: ${response.status} ${await response.text()}`);
}

async function xrpc<T>(
	nsid: string,
	init: { params?: Record<string, string>; body?: unknown; token?: string; pds?: string } = {}
): Promise<T> {
	const url = new URL(`/xrpc/${nsid}`, init.pds ?? PDS);
	for (const [key, value] of Object.entries(init.params ?? {})) url.searchParams.set(key, value);
	const response = await fetch(url, {
		method: init.body ? 'POST' : 'GET',
		headers: {
			...(init.body ? { 'content-type': 'application/json' } : {}),
			...(init.token ? { authorization: `Bearer ${init.token}` } : {})
		},
		body: init.body ? JSON.stringify(init.body) : undefined
	});
	if (!response.ok) throw new Error(`${nsid}: ${response.status}`);
	return response.json() as Promise<T>;
}

export interface RepoRecord<T = Record<string, unknown>> {
	uri: string;
	cid: string;
	value: T;
}

/** A collection in a repo on the PDS. */
export async function records<T = Record<string, unknown>>(repo: string, collection: string) {
	const { records } = await xrpc<{ records: RepoRecord<T>[] }>('com.atproto.repo.listRecords', {
		params: { repo, collection, limit: '100' }
	});
	return records;
}

/** A handle the PDS gives out, for a name (3 to 18 letters, digits or hyphens). */
export async function handleFor(name: string, pds = PDS) {
	const { availableUserDomains } = await xrpc<{ availableUserDomains: string[] }>(
		'com.atproto.server.describeServer',
		{ pds }
	);
	return `${name}${availableUserDomains[0]}`;
}

export interface Person {
	handle: string;
	password: string;
	did: string;
	token: string;
	pds: string;
}

/** A new account on the PDS, made directly: someone who is already on the network. */
export async function createPerson(name: string, pds = PDS): Promise<Person> {
	const handle = await handleFor(name, pds);
	const password = crypto.randomUUID();
	const { did, accessJwt } = await xrpc<{ did: string; accessJwt: string }>(
		'com.atproto.server.createAccount',
		{ body: { handle, email: `${name}@example.com`, password }, pds }
	);
	return { handle, password, did, token: accessJwt, pds };
}

/** Writes a record to the person's repo without atmo. */
export async function createRecord(who: Person, collection: string, record: object) {
	return xrpc<{ uri: string; cid: string }>('com.atproto.repo.createRecord', {
		body: { repo: who.did, collection, record: { $type: collection, ...record } },
		token: who.token
	});
}

/** One run of atmo's cron, which takes new records from the network's Jetstream. */
export async function runCron(secret: string) {
	const response = await fetch(`${ATMO}/api/cron`, {
		method: 'POST',
		headers: { 'X-Cron-Secret': secret }
	});
	if (!response.ok) throw new Error(`atmo's cron: ${response.status}`);
}

/** An event as atmo has it, or undefined while atmo does not. */
export async function atmoEvent(actor: string, rkey: string) {
	const response = await fetch(`${ATMO}/p/${actor}/e/${rkey}/data.json`);
	if (response.status === 404) return undefined;
	if (!response.ok) throw new Error(`atmo's event data: ${response.status}`);
	return (await response.json()) as {
		value?: { name?: string };
		rsvps?: { going?: { did: string }[] };
	};
}

export const rkeyOf = (uri: string) => uri.split('/').pop() ?? '';

const settle = (page: Page) => page.waitForLoadState('networkidle').catch(() => {});

async function leftAtmo(page: Page) {
	await page.waitForURL((url) => url.origin !== ATMO, { timeout: 30_000 });
	await settle(page);
}

/** The PDS's consent page, then back at atmo. */
export async function authorize(page: Page) {
	await page.getByRole('button', { name: /^authorize$/i }).click();
	await page.waitForURL((url) => url.origin === ATMO, { timeout: 45_000 });
	await settle(page);
}

async function newBrowser(browser: Browser, prepare?: (page: Page) => Promise<void>) {
	// The network's certificates come from its own authority, which Chromium does not know.
	const context = await browser.newContext({ ignoreHTTPSErrors: true });
	const page = await context.newPage();
	await prepare?.(page);
	await page.goto(ATMO, { waitUntil: 'networkidle' });
	await page
		.getByRole('button', { name: /^log in$/i })
		.first()
		.click();
	return page;
}

/** A fresh browser that makes a new account through atmo's Sign up, at the PDS. */
export async function signUp(browser: Browser, name: string) {
	const page = await newBrowser(browser);
	await page
		.getByRole('dialog')
		.getByRole('button', { name: /^sign up$/i })
		.click();
	await page.getByRole('button', { name: /^continue to sign up/i }).click();
	// Signing up asks for the same permissions as logging in, in a dialog of its own.
	await page
		.getByRole('dialog', { name: /^requested permissions$/i })
		.getByRole('button', { name: /^continue$/i })
		.click();
	await leftAtmo(page);
	await page.locator('input[name=handle]').fill(name);
	await page.locator('button[type=submit]').click();
	await page.locator('input[name=email]').fill(`${name}@example.com`);
	await page.locator('input[name=password]').fill(crypto.randomUUID());
	await page.locator('button[type=submit]').click();
	await authorize(page);
	return { page, handle: await handleFor(name) };
}

/** The login dialog's own steps, up to leaving for the person's PDS. */
async function askToSignIn(page: Page, who: Person, untick: RegExp[]) {
	await page.locator('input[name=handle]').fill(who.handle);
	await page
		.getByRole('button', { name: /^log in/i })
		.last()
		.click();
	for (const name of untick) {
		const box = page.getByRole('dialog').getByRole('checkbox', { name });
		await box.uncheck();
	}
	await page.getByRole('button', { name: /^continue to log in/i }).click();
	await leftAtmo(page);
}

/** A fresh browser, signed in to atmo through the person's PDS. Every permission the login dialog
 *  offers is asked for, as it is by default, except those named in `untick`. `prepare` gets the
 *  page before anything is clicked. */
export async function signIn(
	browser: Browser,
	who: Person,
	{ untick = [], prepare }: { untick?: RegExp[]; prepare?: (page: Page) => Promise<void> } = {}
) {
	const page = await newBrowser(browser, prepare);
	await askToSignIn(page, who, untick);
	await page.locator('input[name=password]').fill(who.password);
	await page.locator('button[type=submit]').last().click();
	await page.locator('input[name=password]').waitFor({ state: 'detached', timeout: 45_000 });
	await authorize(page);
	return page;
}

/** Signs out through atmo's account menu, and lands on the home page signed out. */
export async function signOut(page: Page) {
	await page.getByRole('button', { name: /^account menu$/i }).click();
	await page.getByRole('menuitem', { name: /^sign out$/i }).click();
	await page
		.getByRole('button', { name: /^log in$/i })
		.first()
		.waitFor({ timeout: 30_000 });
	await settle(page);
}

/** Signs in from the page a browser is on, also one that signed in before: the PDS may still know
 *  the browser, and then asks for consent or for the account without the password. `opener` names
 *  the button that opens the login dialog. */
export async function signInAgain(page: Page, who: Person, opener: RegExp = /^log in$/i) {
	await page.getByRole('button', { name: opener }).first().click();
	await askToSignIn(page, who, []);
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
