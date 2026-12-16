import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { flushSync } from 'svelte';
import { page as appPage } from '$app/state';
import {
	draftStorageKey,
	signInAs,
	signedIn,
	storedDraft,
	storedDraftKeys
} from '#lib/components/editor/drafts.fixture.svelte.js';
import '../../../app.css';
import CreatePage from './+page.svelte';

const { mocks } = vi.hoisted(() => ({
	mocks: {
		savePrivateEvent: vi.fn(async () => ({ uri: 'at://x', cid: 'cid' })),
		putRecord: vi.fn(async () => ({ uri: 'at://x', cid: 'cid' }))
	}
}));
// The page's writes go through SvelteKit remote functions, which a browser test has no server for.
vi.mock('#lib/private-events/private-events.remote', () => ({
	savePrivateEvent: mocks.savePrivateEvent,
	cancelPrivateEvent: vi.fn()
}));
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

function data(actorDid = signedIn.did) {
	return {
		pageTitle: 'Create Event',
		actorDid,
		rkey: `3k${Math.random().toString(36).slice(2, 10)}`,
		hostAccess: null,
		spacesServer: null
	};
}

const eventName = () => page.getByRole('textbox', { name: 'Event name', exact: true });
const choice = (name: string) => page.getByRole('radio', { name, exact: true });
const publish = () => page.getByRole('button', { name: /^publish/i });
const restored = () => page.getByText(/Unsaved changes restored\./);
const offer = () => page.getByText(/Unsaved changes found, set to/);
const restore = () => page.getByRole('button', { name: 'Restore', exact: true });
const dialog = () => page.getByRole('dialog', { name: 'Make this event private?' });

async function typeName(name: string) {
	await eventName().click();
	await userEvent.keyboard(name);
}

/** What the page's editor kept for an account's new event. */
const newDraft = (did: string) => storedDraft(`${did}:new`);

beforeEach(() => {
	localStorage.clear();
	sessionStorage.clear();
	appPage.url = new URL('https://atmo.rsvp/create');
	signInAs(ALICE, 'alice.example.com');
});
afterEach(() => {
	mocks.savePrivateEvent.mockClear();
	mocks.putRecord.mockClear();
});

describe('drafts of a new event on /create', () => {
	it("keeps what was typed for the signed-in account's new event, and brings it back", async () => {
		const first = await render(CreatePage, { data: data() } as never);
		await typeName('Picnic');
		await expect.poll(() => newDraft(ALICE)?.patch.name).toBe('Picnic');
		expect(storedDraftKeys()).toEqual([`${ALICE}:new`]);
		await first.unmount();

		// A new visit has a new record key, and finds the same draft.
		render(CreatePage, { data: data() } as never);
		await expect.element(restored()).toBeVisible();
		await expect.element(eventName()).toHaveTextContent('Picnic');
	});

	it('removes the draft once the event is published', async () => {
		render(CreatePage, { data: data() } as never);
		await typeName('Picnic');
		await expect.poll(() => newDraft(ALICE)).not.toBeNull();
		await publish().click();
		await expect.poll(() => mocks.putRecord).toHaveBeenCalled();
		await expect.poll(storedDraftKeys).toEqual([]);
	});

	it('keeps the draft when publishing fails', async () => {
		mocks.putRecord.mockRejectedValueOnce(new Error('offline'));
		render(CreatePage, { data: data() } as never);
		await typeName('Picnic');
		await expect.poll(() => newDraft(ALICE)).not.toBeNull();
		await publish().click();
		await expect.poll(() => mocks.putRecord).toHaveBeenCalled();
		await expect.element(publish()).toBeEnabled();
		expect(newDraft(ALICE)?.patch.name).toBe('Picnic');
	});

	it("never shows or changes another account's draft", async () => {
		const first = await render(CreatePage, { data: data() } as never);
		await typeName('Alice only');
		await expect.poll(() => newDraft(ALICE)?.patch.name).toBe('Alice only');
		const alices = localStorage.getItem(draftStorageKey(`${ALICE}:new`));
		await first.unmount();

		signInAs(BOB, 'bob.example.com');
		render(CreatePage, { data: data() } as never);
		await expect.element(publish()).toBeVisible();
		expect(eventName().element().textContent).not.toContain('Alice only');
		expect(restored().query()).toBeNull();
		await typeName('Bob only');
		await expect.poll(() => newDraft(BOB)?.patch.name).toBe('Bob only');
		expect(localStorage.getItem(draftStorageKey(`${ALICE}:new`))).toBe(alices);
	});

	it('starts a fresh editor when the account changes on the page', async () => {
		signInAs(BOB, 'bob.example.com');
		render(CreatePage, { data: data() } as never);
		await typeName('Bob only');
		await expect.poll(() => newDraft(BOB)?.patch.name).toBe('Bob only');
		const bobs = localStorage.getItem(draftStorageKey(`${BOB}:new`));

		signInAs(ALICE, 'alice.example.com');
		flushSync();
		await expect.element(eventName()).not.toHaveTextContent('Bob only');
		await typeName('Alice only');
		await expect.poll(() => newDraft(ALICE)?.patch.name).toBe('Alice only');
		expect(newDraft(ALICE)?.patch.name).not.toContain('Bob');
		expect(localStorage.getItem(draftStorageKey(`${BOB}:new`))).toBe(bobs);
	});

	it('keeps nothing while signed out', async () => {
		signInAs(null);
		render(CreatePage, { data: data(null) } as never);
		await expect.element(page.getByText('Log in to create an event.')).toBeVisible();
		expect(storedDraftKeys()).toEqual([]);
	});

	it('takes an import over an older draft, and keeps that draft until the import is edited', async () => {
		const first = await render(CreatePage, { data: data() } as never);
		await typeName('Older draft');
		await expect.poll(() => newDraft(ALICE)?.patch.name).toBe('Older draft');
		await first.unmount();

		sessionStorage.setItem(
			'atmo:event-import-prefill',
			JSON.stringify({
				name: 'Imported',
				startsAt: '2099-01-01T18:00:00.000Z',
				endsAt: '2099-01-01T20:00:00.000Z',
				timezone: 'UTC',
				additionalData: { source: 'import' }
			})
		);
		render(CreatePage, { data: data() } as never);
		await expect.element(eventName()).toHaveTextContent('Imported');
		expect(restored().query()).toBeNull();
		expect(newDraft(ALICE)?.patch.name).toBe('Older draft');

		await typeName(' dinner');
		await expect.poll(() => newDraft(ALICE)?.patch.name).toBe('Imported dinner');
		expect(newDraft(ALICE)?.additionalData).toEqual({ source: 'import' });
	});
});

describe('who can see a drafted event on /create', () => {
	it('keeps one draft across the switch, under the choice it was made with', async () => {
		render(CreatePage, { data: data() } as never);
		await typeName('Picnic');
		await expect.poll(() => newDraft(ALICE)?.audience).toBe('public');
		await choice('Unlisted').click();
		await expect.poll(() => newDraft(ALICE)?.audience).toBe('unlisted');
		expect(storedDraftKeys()).toEqual([`${ALICE}:new`]);
	});

	it('restores a draft under the same choice the page starts on', async () => {
		const first = await render(CreatePage, { data: data() } as never);
		await choice('Unlisted').click();
		await typeName('Picnic');
		await choice('Public').click();
		await expect.poll(() => newDraft(ALICE)?.audience).toBe('public');
		await first.unmount();

		render(CreatePage, { data: data() } as never);
		await expect.element(eventName()).toHaveTextContent('Picnic');
		await expect.element(choice('Public')).toBeChecked();
	});

	it('offers a private draft without showing it, and asks the private dialog before restoring', async () => {
		const first = await render(CreatePage, { data: data() } as never);
		await choice('Private').click();
		await page.getByRole('button', { name: 'Make it private' }).click();
		await typeName('Secret supper');
		await expect.poll(() => newDraft(ALICE)?.audience).toBe('private');
		await first.unmount();

		render(CreatePage, { data: data() } as never);
		await expect.element(offer()).toBeVisible();
		await expect.element(choice('Public')).toBeChecked();
		expect(eventName().element().textContent).not.toContain('Secret supper');

		await restore().click();
		await expect.element(dialog()).toBeVisible();
		await page.getByRole('button', { name: 'Keep it public' }).click();
		await expect.element(choice('Public')).toBeChecked();
		await expect.element(offer()).toBeVisible();
		expect(eventName().element().textContent).not.toContain('Secret supper');

		await restore().click();
		await page.getByRole('button', { name: 'Make it private' }).click();
		await expect.element(choice('Private')).toBeChecked();
		await expect.element(eventName()).toHaveTextContent('Secret supper');

		await publish().click();
		await expect.poll(() => mocks.savePrivateEvent).toHaveBeenCalled();
		expect(mocks.putRecord).not.toHaveBeenCalled();
	});

	it('restores a private draft at once when the page comes back from the permission step', async () => {
		const first = await render(CreatePage, { data: data() } as never);
		await choice('Private').click();
		await page.getByRole('button', { name: 'Make it private' }).click();
		await typeName('Secret supper');
		await expect.poll(() => newDraft(ALICE)?.audience).toBe('private');
		await first.unmount();

		appPage.url = new URL('https://atmo.rsvp/create?audience=private');
		render(CreatePage, { data: data() } as never);
		await expect.element(choice('Private')).toBeChecked();
		await expect.element(eventName()).toHaveTextContent('Secret supper');
	});
});
