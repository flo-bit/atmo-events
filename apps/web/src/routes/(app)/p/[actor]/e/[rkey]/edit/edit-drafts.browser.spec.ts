import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { flushSync } from 'svelte';
import {
	draftStorageKey,
	signInAs,
	storedDraft,
	storedDraftKeys
} from '#lib/components/editor/drafts.fixture.svelte.js';
import '../../../../../../../app.css';
import EditPage from './+page.svelte';

const { mocks } = vi.hoisted(() => ({
	mocks: {
		putRecord: vi.fn(async () => ({ uri: 'at://x', cid: 'cid' }))
	}
}));
// The page's writes go through SvelteKit remote functions, which a browser test has no server for.
vi.mock('#lib/event-pages/pages.remote', () => ({ ownPages: vi.fn(), uploadPage: vi.fn() }));
vi.mock('#lib/atproto/repo.remote.js', () => ({
	putRecord: mocks.putRecord,
	createRecord: vi.fn(),
	deleteRecord: vi.fn(),
	uploadBlob: vi.fn()
}));
vi.mock('@svelte-atproto/oauth/client', () => ({ requestPermissions: vi.fn() }));
vi.mock('#lib/atproto/auth.svelte.js', async () => ({
	user: (await import('#lib/components/editor/drafts.fixture.svelte.js')).signedIn,
	login: vi.fn(),
	logout: vi.fn(),
	signup: vi.fn(),
	authorizePreferredSocialClient: vi.fn(),
	authorizeMeetings: vi.fn()
}));

const ALICE = 'did:plc:alicealicealicealicealic';
const BOB = 'did:plc:bobbobbobbobbobbobbobbob';
const uriOf = (did: string, rkey: string) => `at://${did}/community.lexicon.calendar.event/${rkey}`;

/** An event of `did`'s, as the edit page's load returns it. */
function editView(did = ALICE, rkey = '3kdinner', more: Record<string, unknown> = {}) {
	return {
		pageTitle: 'Edit Event',
		eventData: {
			name: 'Dinner',
			startsAt: '2099-01-01T18:00:00Z',
			endsAt: '2099-01-01T20:00:00Z',
			createdAt: '2029-01-01T00:00:00Z',
			did,
			rkey,
			uri: uriOf(did, rkey),
			cid: 'cid',
			...more
		},
		actorDid: did,
		rkey
	};
}

const eventName = () => page.getByRole('textbox', { name: 'Event name', exact: true });
const save = () => page.getByRole('button', { name: /^save changes/i });
const restored = () => page.getByText(/Unsaved changes restored\./);
const stale = () => page.getByText(/The event has changed since\./);
const offer = () => page.getByText(/Unsaved changes found, set to/);
const choice = (name: string) => page.getByRole('radio', { name, exact: true });
const wait = (ms = 300) => new Promise((done) => setTimeout(done, ms));

async function rename(name: string) {
	await eventName().fill(name);
}

const keyFor = (account: string, did = ALICE, rkey = '3kdinner') =>
	`${account}:${uriOf(did, rkey)}`;

beforeEach(() => {
	localStorage.clear();
	signInAs(ALICE, 'alice.example.com');
});
afterEach(() => mocks.putRecord.mockClear());

describe('drafts of an edit to your own event', () => {
	it('keeps a change under the account and the event, and brings it back', async () => {
		const first = await render(EditPage, { data: editView() } as never);
		await rename('Dinner with a band');
		await expect.poll(() => storedDraft(keyFor(ALICE))?.patch.name).toBe('Dinner with a band');
		expect(storedDraftKeys()).toEqual([keyFor(ALICE)]);
		await first.unmount();

		await render(EditPage, { data: editView() } as never);
		await expect.element(restored()).toBeVisible();
		await expect.element(eventName()).toHaveTextContent('Dinner with a band');
	});

	it('keeps each event apart', async () => {
		const first = await render(EditPage, { data: editView() } as never);
		await rename('Dinner with a band');
		await expect.poll(() => storedDraft(keyFor(ALICE))).not.toBeNull();
		await first.unmount();

		await render(EditPage, { data: editView(ALICE, '3klunch', { name: 'Lunch' }) } as never);
		await expect.element(eventName()).toHaveTextContent('Lunch');
		expect(restored().query()).toBeNull();
	});

	it('saves the change, keeps the pinned page and removes the draft', async () => {
		const atmoPage = {
			uri: `at://${ALICE}/ing.dasl.masl/page`,
			cid: 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
		};
		await render(EditPage, { data: editView(ALICE, '3kdinner', { atmoPage }) } as never);
		await rename('Dinner with a band');
		await expect.poll(() => storedDraft(keyFor(ALICE))).not.toBeNull();
		await save().click();
		await expect
			.poll(() => mocks.putRecord)
			.toHaveBeenCalledWith(
				expect.objectContaining({
					rkey: '3kdinner',
					editing: { did: ALICE, rkey: '3kdinner', cid: 'cid' },
					record: expect.objectContaining({ name: 'Dinner with a band', atmoPage })
				})
			);
		await expect.poll(storedDraftKeys).toEqual([]);
	});

	it('explains a concurrent edit and reapplies only the draft patch to the next version', async () => {
		const view = await render(EditPage, { data: editView() } as never);
		await rename('Dinner with a band');
		await expect.poll(() => storedDraft(keyFor(ALICE))?.patch.name).toBe('Dinner with a band');
		mocks.putRecord.mockRejectedValueOnce({ status: 409, body: { message: 'conflict' } });
		await save().click();
		await expect
			.element(page.getByText('This event changed. Reload before editing.'))
			.toBeVisible();
		expect(storedDraft(keyFor(ALICE))?.patch.name).toBe('Dinner with a band');
		const atmoPage = {
			uri: `at://${ALICE}/ing.dasl.masl/page`,
			cid: 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
		};
		await view.rerender({
			data: editView(ALICE, '3kdinner', { cid: 'fresh', description: 'New description', atmoPage })
		} as never);
		await expect.element(stale()).toBeVisible();
		await save().click();
		await expect
			.poll(() => mocks.putRecord)
			.toHaveBeenLastCalledWith(
				expect.objectContaining({
					editing: { did: ALICE, rkey: '3kdinner', cid: 'fresh' },
					record: expect.objectContaining({
						name: 'Dinner with a band',
						description: 'New description',
						atmoPage
					})
				})
			);
		await expect.poll(storedDraftKeys).toEqual([]);
	});

	it('says the event changed since, and keeps what changed elsewhere', async () => {
		const first = await render(EditPage, { data: editView() } as never);
		await rename('Dinner with a band');
		await expect.poll(() => storedDraft(keyFor(ALICE))).not.toBeNull();
		await first.unmount();

		await render(EditPage, {
			data: editView(ALICE, '3kdinner', { description: 'Bring snacks.' })
		} as never);
		await expect.element(stale()).toBeVisible();
		await expect.element(eventName()).toHaveTextContent('Dinner with a band');
		await save().click();
		await expect
			.poll(() => mocks.putRecord)
			.toHaveBeenCalledWith(
				expect.objectContaining({
					record: expect.objectContaining({
						name: 'Dinner with a band',
						description: 'Bring snacks.'
					})
				})
			);
	});

	it('offers a draft made under another choice without showing it', async () => {
		const first = await render(EditPage, { data: editView() } as never);
		await rename('Quiet dinner');
		await choice('Unlisted').click();
		await expect.poll(() => storedDraft(keyFor(ALICE))?.audience).toBe('unlisted');
		await first.unmount();

		await render(EditPage, { data: editView() } as never);
		await expect.element(offer()).toBeVisible();
		await expect.element(choice('Public')).toBeChecked();
		expect(eventName().element().textContent).toBe('Dinner');
	});

	it("never reads or writes another account's draft", async () => {
		const first = await render(EditPage, { data: editView() } as never);
		await rename('Alice only');
		await expect.poll(() => storedDraft(keyFor(ALICE))?.patch.name).toBe('Alice only');
		const alices = localStorage.getItem(draftStorageKey(keyFor(ALICE)));
		await first.unmount();

		// Bob signed in on the same browser, with an event of his own at the same record key.
		signInAs(BOB, 'bob.example.com');
		await render(EditPage, { data: editView(BOB) } as never);
		await expect.element(eventName()).toHaveTextContent('Dinner');
		expect(restored().query()).toBeNull();
		await rename('Bob only');
		await expect.poll(() => storedDraft(keyFor(BOB, BOB))?.patch.name).toBe('Bob only');
		expect(localStorage.getItem(draftStorageKey(keyFor(ALICE)))).toBe(alices);
	});

	it('starts a fresh editor, without the old draft, when the account changes on the page', async () => {
		await render(EditPage, { data: editView() } as never);
		await rename('Alice only');
		await expect.poll(() => storedDraft(keyFor(ALICE))?.patch.name).toBe('Alice only');
		const alices = localStorage.getItem(draftStorageKey(keyFor(ALICE)));

		signInAs(BOB, 'bob.example.com');
		flushSync();
		await expect.element(eventName()).toHaveTextContent('Dinner');
		await eventName().fill('Typed by Bob');
		await wait();
		// Not his event, so nothing is kept for him, and Alice's draft is left as it was.
		expect(storedDraftKeys()).toEqual([keyFor(ALICE)]);
		expect(localStorage.getItem(draftStorageKey(keyFor(ALICE)))).toBe(alices);
	});

	it("keeps nothing on someone else's event", async () => {
		signInAs(BOB, 'bob.example.com');
		await render(EditPage, { data: editView(ALICE) } as never);
		await rename('Not kept');
		await wait();
		expect(storedDraftKeys()).toEqual([]);
	});

	it('keeps nothing for an event the index does not have', async () => {
		await render(EditPage, {
			data: { pageTitle: 'Edit Event', eventData: null, actorDid: ALICE, rkey: '3kdinner' }
		} as never);
		await expect.element(eventName()).toBeVisible();
		await rename('Not kept');
		await wait();
		expect(storedDraftKeys()).toEqual([]);
	});
});
