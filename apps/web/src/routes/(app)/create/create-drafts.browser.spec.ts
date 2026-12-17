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
import {
	importButton,
	importDialog,
	importFrom,
	imported,
	linkInput,
	stubImportService,
	submitImport
} from '#lib/components/import.fixture.js';
import '../../../app.css';
import CreatePage from './+page.svelte';

const { mocks } = vi.hoisted(() => ({
	mocks: {
		savePrivateEvent: vi.fn(async () => ({ uri: 'at://x', cid: 'cid' })),
		putRecord: vi.fn(async () => ({ uri: 'at://x', cid: 'cid' }))
	}
}));
// The page's writes go through SvelteKit remote functions, which a browser test has no server for.
vi.mock('#lib/event-pages/pages.remote', () => ({ ownPages: vi.fn(), uploadPage: vi.fn() }));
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
});

describe('importing an event on /create', () => {
	let service: ReturnType<typeof stubImportService>;
	beforeEach(() => {
		service = stubImportService();
	});
	afterEach(() => service.restore());

	const warning = () => importDialog().getByText('This replaces what you’ve written so far.');

	it('fills an untouched event in at once, without a warning, and keeps it as the draft once edited', async () => {
		render(CreatePage, { data: data() } as never);
		await importButton().click();
		await expect.element(linkInput()).toHaveFocus();
		expect(warning().elements()).toHaveLength(0);
		await expect.element(submitImport()).toHaveTextContent('Import event');
		service.answer(imported({ name: 'Imported' }));
		await linkInput().fill('https://lu.ma/dinner');
		await submitImport().click();
		await expect.element(importDialog()).not.toBeInTheDocument();
		await expect.element(eventName()).toHaveTextContent('Imported');

		await typeName(' dinner');
		await expect.poll(() => newDraft(ALICE)?.patch.name).toBe('Imported dinner');
		expect(newDraft(ALICE)?.additionalData).toEqual({
			externalSource: { url: 'https://lu.ma/dinner', rsvpMode: 'atmo_too' }
		});
	});

	it('warns before replacing what was typed, and Cancel keeps it and its draft', async () => {
		render(CreatePage, { data: data() } as never);
		await typeName('Mine');
		await expect.poll(() => newDraft(ALICE)?.patch.name).toBe('Mine');
		const before = localStorage.getItem(draftStorageKey(`${ALICE}:new`));

		await importButton().click();
		await expect.element(warning()).toBeVisible();
		await expect.element(submitImport()).toHaveTextContent('Replace event details');
		await importDialog().getByRole('button', { name: 'Cancel' }).click();
		await expect.element(importDialog()).not.toBeInTheDocument();
		await expect.element(eventName()).toHaveTextContent('Mine');
		expect(localStorage.getItem(draftStorageKey(`${ALICE}:new`))).toBe(before);
		expect(service.requests).toEqual([]);
	});

	it('replaces what was typed once the host asks to', async () => {
		render(CreatePage, { data: data() } as never);
		await typeName('Mine');
		await expect.poll(() => newDraft(ALICE)?.patch.name).toBe('Mine');
		service.answer(imported({ name: 'Imported' }));
		await importFrom();
		await expect.element(importDialog()).not.toBeInTheDocument();
		await expect.element(eventName()).toHaveTextContent('Imported');
		expect(eventName().element().textContent).not.toContain('Mine');
	});

	it('warns over a restored draft too', async () => {
		const first = await render(CreatePage, { data: data() } as never);
		await typeName('Older draft');
		await expect.poll(() => newDraft(ALICE)?.patch.name).toBe('Older draft');
		await first.unmount();

		render(CreatePage, { data: data() } as never);
		await expect.element(restored()).toBeVisible();
		await importButton().click();
		await expect.element(warning()).toBeVisible();
	});

	it('changes nothing when the import fails', async () => {
		render(CreatePage, { data: data() } as never);
		await typeName('Mine');
		await expect.poll(() => newDraft(ALICE)?.patch.name).toBe('Mine');
		const before = localStorage.getItem(draftStorageKey(`${ALICE}:new`));
		service.answer({ error: 'That page has no event.' }, 422);
		await importFrom();
		await expect
			.element(importDialog().getByRole('alert'))
			.toHaveTextContent('That page has no event.');
		await expect.element(eventName()).toHaveTextContent('Mine');
		expect(localStorage.getItem(draftStorageKey(`${ALICE}:new`))).toBe(before);
	});

	it('keeps a newer draft from another tab, and says what to do, when it refuses to replace', async () => {
		render(CreatePage, { data: data() } as never);
		await typeName('Mine');
		await expect.poll(() => newDraft(ALICE)?.patch.name).toBe('Mine');
		await importButton().click();
		await expect.element(warning()).toBeVisible();

		// Another tab keeps a newer draft of the same new event meanwhile.
		const theirs = { ...newDraft(ALICE), rev: 'another-tab' };
		theirs.patch = { ...theirs.patch, name: 'From another tab' };
		localStorage.setItem(draftStorageKey(`${ALICE}:new`), JSON.stringify(theirs));
		const stored = localStorage.getItem(draftStorageKey(`${ALICE}:new`));

		service.answer(imported({ name: 'Imported' }));
		await linkInput().fill('https://lu.ma/dinner');
		await submitImport().click();
		const alert = importDialog().getByRole('alert');
		await expect
			.element(alert)
			.toHaveTextContent(
				'Your event can’t be replaced right now. What you wrote is kept. Close this, check your event, then try again.'
			);
		expect(alert.element().textContent).not.toMatch(/reload|refresh/i);
		expect(eventName().element().textContent).toContain('Mine');
		expect(localStorage.getItem(draftStorageKey(`${ALICE}:new`))).toBe(stored);
	});

	it('drops a cancelled import that answers late, and applies only the next one', async () => {
		render(CreatePage, { data: data() } as never);
		await typeName('Mine');
		await expect.poll(() => newDraft(ALICE)?.patch.name).toBe('Mine');
		const releaseFirst = service.defer(imported({ name: 'First' }));
		await importFrom('https://lu.ma/first');
		await importDialog().getByRole('button', { name: 'Cancel' }).click();
		await expect.element(importDialog()).not.toBeInTheDocument();

		const releaseSecond = service.defer(imported({ name: 'Second' }));
		await importFrom('https://lu.ma/second');
		releaseFirst();
		await new Promise((done) => setTimeout(done, 100));
		await expect.element(eventName()).toHaveTextContent('Mine');
		await expect.element(importDialog()).toBeVisible();

		releaseSecond();
		await expect.element(importDialog()).not.toBeInTheDocument();
		await expect.element(eventName()).toHaveTextContent('Second');
		await expect.poll(() => newDraft(ALICE)?.patch.name).toBe('Second');
	});

	it('drops an import under way when the account changes', async () => {
		render(CreatePage, { data: data() } as never);
		const release = service.defer(imported({ name: 'For Alice' }));
		await importFrom();
		signInAs(BOB, 'bob.example.com');
		flushSync();
		await expect.element(importDialog()).not.toBeInTheDocument();
		release();
		await new Promise((done) => setTimeout(done, 100));
		expect(eventName().element().textContent).not.toContain('For Alice');
		expect(newDraft(BOB)).toBeNull();
		expect(newDraft(ALICE)).toBeNull();
	});

	it('leaves who can see it as it was', async () => {
		render(CreatePage, { data: data() } as never);
		await choice('Unlisted').click();
		service.answer(imported({ name: 'Imported' }));
		await importFrom();
		await expect.element(eventName()).toHaveTextContent('Imported');
		await expect.element(choice('Unlisted')).toBeChecked();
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
