import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { page as appPage } from '$app/state';
import {
	DESCRIPTION_WITH_GIF,
	GIF,
	embedSettled,
	gifHostRequests,
	loadButton
} from '#lib/private-events/held-embeds.fixture.js';
import {
	importButton,
	importDialog,
	importFrom,
	imported,
	stubImportService
} from '#lib/components/import.fixture.js';
import '../../../app.css';
import CreatePage from './+page.svelte';

const { mocks } = vi.hoisted(() => ({
	mocks: {
		savePrivateEvent: vi.fn(async () => ({ uri: 'at://x', cid: 'cid' })),
		putRecord: vi.fn(async () => ({ uri: 'at://x', cid: 'cid' })),
		uploadBlob: vi.fn(),
		creatorAllowed: vi.fn(() => false),
		ownPages: vi.fn(),
		requestPermissions: vi.fn(async () => {}),
		user: {
			isLoggedIn: true,
			did: 'did:plc:hosthosthosthosthosthost',
			canPostToBluesky: false,
			profile: { handle: 'host.example.com' }
		}
	}
}));
// The page's writes go through SvelteKit remote functions, which a browser test has no server for.
vi.mock('#lib/event-pages/creators.js', () => ({
	creatorAllowed: mocks.creatorAllowed,
	privateCreatorAllowed: () => false
}));
vi.mock('#lib/event-pages/pages.remote', () => ({ ownPages: mocks.ownPages, uploadPage: vi.fn() }));
vi.mock('#lib/private-events/private-events.remote', () => ({
	savePrivateEvent: mocks.savePrivateEvent,
	cancelPrivateEvent: vi.fn()
}));
vi.mock('#lib/atproto/repo.remote.js', () => ({
	putRecord: mocks.putRecord,
	createRecord: vi.fn(),
	deleteRecord: vi.fn(),
	uploadBlob: mocks.uploadBlob
}));
// Asking for a permission leaves the page, which a browser test can't follow.
vi.mock('@svelte-atproto/oauth/client', () => ({ requestPermissions: mocks.requestPermissions }));
vi.mock('#lib/atproto/auth.svelte.js', () => ({
	user: mocks.user,
	login: vi.fn(),
	logout: vi.fn(),
	signup: vi.fn(),
	authorizePreferredSocialClient: vi.fn(),
	authorizeMeetings: vi.fn()
}));

// What the editor says under each choice.
const PUBLIC_WHAT = 'Anyone can view and it appears in discovery.';
const UNLISTED_WHAT = 'Public to anyone with the link, but hidden from discovery.';
const PRIVATE_WHAT = 'Only people you invite can see it.';

/** The page's data, as its load returns it. */
function data(hostAccess: 'ask' | 'refused' | null = null) {
	return {
		pageTitle: 'Create Event',
		actorDid: mocks.user.did,
		rkey: '3knewevent',
		hostAccess,
		spacesServer: null
	};
}

function at(search: string) {
	appPage.url = new URL(`https://atmo.rsvp/create${search}`);
}

/** Fills the event in through the page's own import, so a test can publish it without typing
 *  into the editor. */
async function filledIn(more: { description?: string } = {}) {
	service.answer(imported(more));
	await importFrom();
	await expect.element(importDialog()).not.toBeInTheDocument();
}

function choice(name: string) {
	return page.getByRole('radio', { name, exact: true });
}

const publish = () => page.getByRole('button', { name: /^publish/i });
const dialog = () => page.getByRole('dialog', { name: 'Make this event private?' });
const makePrivate = () => page.getByRole('button', { name: 'Make it private' });

/** Picks Private and says yes in the dialog. */
async function choosePrivate() {
	await choice('Private').click();
	await makePrivate().click();
	await expect.element(choice('Private')).toBeChecked();
}

/** Pastes text into the event's description, as a person would. */
async function pasteIntoDescription(text: string) {
	const description = page.getByRole('textbox', { name: /description/i });
	await description.click();
	const clipboard = new DataTransfer();
	clipboard.setData('text/plain', text);
	description
		.element()
		.dispatchEvent(
			new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true })
		);
}

let service: ReturnType<typeof stubImportService>;
beforeEach(() => {
	service = stubImportService();
});

afterEach(() => {
	service.restore();
	at('');
	sessionStorage.clear();
	mocks.savePrivateEvent.mockClear();
	mocks.putRecord.mockClear();
	mocks.uploadBlob.mockReset();
	mocks.creatorAllowed.mockReset();
	mocks.ownPages.mockReset();
	mocks.requestPermissions.mockClear();
});

describe('the Import event button on /create', () => {
	it('sits at the top, in line with the editor, on a wide screen and a phone', async () => {
		for (const [width, height] of [
			[1280, 1000],
			[390, 844]
		]) {
			await page.viewport(width, height);
			const screen = await render(CreatePage, { data: data() } as never);
			const button = importButton().element().getBoundingClientRect();
			const name = page.getByRole('textbox', { name: 'Event name', exact: true }).element();
			const form = name.closest('form')!.getBoundingClientRect();
			// Above the event's name, its label flush with the editor's right edge, and on screen.
			expect(button.bottom).toBeLessThanOrEqual(name.getBoundingClientRect().top);
			const label = importButton().element().querySelector('svg')!.parentElement!;
			const padding = parseFloat(getComputedStyle(label).paddingRight);
			expect(Math.abs(button.right - padding - form.right)).toBeLessThan(2);
			expect(button.left).toBeGreaterThanOrEqual(0);
			expect(button.top).toBeGreaterThanOrEqual(0);
			// Nothing of it overlaps the cover or the event's name.
			const cover = page.getByRole('img').first().query()?.getBoundingClientRect();
			if (cover) expect(button.bottom <= cover.top || button.right <= cover.left).toBe(true);
			await screen.unmount();
		}
		await page.viewport(1280, 1000);
	});

	it('is not there while signed out', async () => {
		mocks.user.isLoggedIn = false;
		try {
			render(CreatePage, { data: data() } as never);
			await expect.element(page.getByText('Log in to create an event.')).toBeVisible();
			expect(importButton().elements()).toHaveLength(0);
		} finally {
			mocks.user.isLoggedIn = true;
		}
	});
});

describe('custom pages on /create', () => {
	it('keeps the picker out of the editor for other creators', async () => {
		await render(CreatePage, { data: data() } as never);
		await expect.element(importButton()).toBeVisible();
		expect(page.getByRole('button', { name: 'Custom page' }).query()).toBeNull();
	});

	it('lets the creator pin an invitation to an imported public event but not a private one', async () => {
		const pin = {
			uri: `at://${mocks.user.did}/ing.dasl.masl/page`,
			cid: 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
		};
		mocks.creatorAllowed.mockReturnValue(true);
		mocks.ownPages.mockResolvedValue({ choices: [{ name: 'Orchard', ...pin }], allowed: true });
		await render(CreatePage, { data: data() } as never);
		await filledIn();
		await page.getByRole('button', { name: 'Custom page' }).click();
		await page.getByRole('button', { name: 'Orchard' }).click();
		await choosePrivate();
		expect(page.getByRole('button', { name: 'Replace', exact: true }).query()).toBeNull();
		await choice('Public').click();
		await expect.element(page.getByRole('button', { name: 'Replace', exact: true })).toBeVisible();
		await publish().click();
		await expect
			.poll(() => mocks.putRecord)
			.toHaveBeenCalledWith(
				expect.objectContaining({ record: expect.objectContaining({ atmoPage: pin }) })
			);
	});
});

describe('choosing who can see it on /create', () => {
	it('shows the whole editor at once, with Public, Unlisted and Private under the title', async () => {
		render(CreatePage, { data: data() } as never);
		await expect.element(publish()).toBeVisible();
		await expect.element(choice('Public')).toBeChecked();
		for (const name of ['Unlisted', 'Private']) {
			await expect.element(choice(name)).not.toBeChecked();
		}
		expect(page.getByRole('radio', { name: 'Public' }).elements()).toHaveLength(1);
	});

	it.each([
		['Public', PUBLIC_WHAT],
		['Unlisted', UNLISTED_WHAT]
	])('says in one line what %s means', async (name, what) => {
		render(CreatePage, { data: data() } as never);
		await choice('Unlisted').click();
		await choice(name).click();
		await expect.element(choice(name)).toBeChecked();
		await expect.element(page.getByText(what, { exact: true })).toBeVisible();
	});

	it('asks before Private, with what it means, and keeps Public on "Keep it public"', async () => {
		render(CreatePage, { data: data() } as never);
		await choice('Private').click();
		await expect.element(dialog()).toBeVisible();
		for (const line of [
			'Private events are in beta. Use them at your own risk.',
			"A private event can't be made public later.",
			'Only people you invite, by link or by handle, can see it.'
		]) {
			await expect.element(dialog().getByText(line, { exact: true })).toBeVisible();
		}
		await expect.element(choice('Public')).toBeChecked();
		await page.getByRole('button', { name: 'Keep it public' }).click();
		await expect.element(dialog()).not.toBeInTheDocument();
		await expect.element(choice('Public')).toBeChecked();
		await expect.element(choice('Private')).not.toBeChecked();
	});

	it('keeps Public when the dialog is closed with Escape, and asks again next time', async () => {
		render(CreatePage, { data: data() } as never);
		await choice('Private').click();
		await expect.element(dialog()).toBeVisible();
		await userEvent.keyboard('{Escape}');
		await expect.element(dialog()).not.toBeInTheDocument();
		await expect.element(choice('Public')).toBeChecked();
		await choosePrivate();
	});

	it('switches to Private on "Make it private", and keeps what the host typed', async () => {
		render(CreatePage, { data: data() } as never);
		await page.getByRole('textbox', { name: 'Event name' }).click();
		await userEvent.keyboard('Dinner at Ana');
		await choosePrivate();
		await expect.element(page.getByText(PRIVATE_WHAT, { exact: true })).toBeVisible();
		await expect.element(page.getByText('Dinner at Ana')).toBeVisible();
		await choice('Public').click();
		await expect.element(choice('Public')).toBeChecked();
		await expect.element(page.getByText('Dinner at Ana')).toBeVisible();
	});

	it.each([
		['Public', true],
		['Unlisted', false]
	])('publishes an event picked as %s with that answer in its record', async (name, listed) => {
		render(CreatePage, { data: data() } as never);
		await filledIn();
		await choice('Unlisted').click();
		await choice(name).click();
		await publish().click();
		await expect
			.poll(() => mocks.putRecord)
			.toHaveBeenCalledWith(
				expect.objectContaining({
					record: expect.objectContaining({ preferences: { showInDiscovery: listed } })
				})
			);
		expect(mocks.savePrivateEvent).not.toHaveBeenCalled();
	});
});

describe('publishing a private event on /create', () => {
	it('saves it in the host’s own space, never publicly', async () => {
		render(CreatePage, { data: data() } as never);
		await filledIn();
		await choosePrivate();
		await publish().click();
		await expect
			.poll(() => mocks.savePrivateEvent)
			.toHaveBeenCalledWith(expect.objectContaining({ rkey: '3knewevent' }));
		expect(mocks.putRecord).not.toHaveBeenCalled();
	});

	it('publishes publicly when the host goes back to Public', async () => {
		render(CreatePage, { data: data() } as never);
		await filledIn();
		await choosePrivate();
		await choice('Public').click();
		await publish().click();
		await expect.poll(() => mocks.putRecord).toHaveBeenCalled();
		expect(mocks.savePrivateEvent).not.toHaveBeenCalled();
	});
});

describe('a private event’s picture on /create', () => {
	const uploaded = {
		$type: 'blob',
		ref: { $link: 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku' },
		mimeType: 'image/webp',
		size: 1000
	};
	const saved = () =>
		(mocks.savePrivateEvent.mock.calls[0] as unknown as [{ record: Record<string, unknown> }])[0]
			.record;

	it('is uploaded through the host’s own sign-in and saved with the event', async () => {
		mocks.uploadBlob.mockResolvedValue(uploaded);
		render(CreatePage, { data: data() } as never);
		await filledIn();
		await choosePrivate();
		await publish().click();
		await expect.poll(() => mocks.savePrivateEvent).toHaveBeenCalled();
		expect(mocks.uploadBlob).toHaveBeenCalledTimes(1);
		expect(saved().media).toEqual([expect.objectContaining({ content: uploaded })]);
	});

	it('does not stop the event being created when the cover won’t upload', async () => {
		mocks.uploadBlob.mockRejectedValue(new Error('upload refused'));
		const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
		render(CreatePage, { data: data() } as never);
		await filledIn();
		await choosePrivate();
		await publish().click();
		await expect.poll(() => mocks.savePrivateEvent).toHaveBeenCalled();
		expect(mocks.uploadBlob).toHaveBeenCalledTimes(1);
		expect(saved()).not.toHaveProperty('media');
		warned.mockRestore();
	});
});

describe('a link in a private event’s description on /create', () => {
	beforeEach(() => performance.clearResourceTimings());

	it('asks nothing of a GIF host until the host loads the GIF', async () => {
		at('?audience=private');
		render(CreatePage, { data: data() } as never);
		await filledIn({ description: DESCRIPTION_WITH_GIF });
		await expect.element(page.getByText('Bring snacks', { exact: false })).toBeVisible();
		await embedSettled();
		expect(gifHostRequests()).toEqual([]);
		await loadButton().click();
		await expect.poll(() => gifHostRequests()).not.toEqual([]);
	});

	it('holds a GIF added after the host chose Private', async () => {
		// A GIF of its own, so a request left over from another test can't count here.
		const pasted = GIF.replace('abc123', 'pasted1');
		render(CreatePage, { data: data() } as never);
		await choosePrivate();
		await pasteIntoDescription(pasted);
		await expect.element(loadButton()).toBeVisible();
		expect(gifHostRequests().filter((url) => url.includes('pasted1'))).toEqual([]);
	});
});

describe('coming back from the permission step', () => {
	it('has Private picked, with the editor ready', async () => {
		at('?audience=private');
		render(CreatePage, { data: data() } as never);
		await expect.element(choice('Private')).toBeChecked();
		await expect.element(publish()).toBeVisible();
		expect(dialog().elements()).toHaveLength(0);
	});

	it('without the permission, asks again, and Private waits for it', async () => {
		at('?audience=private');
		render(CreatePage, { data: data('ask') } as never);
		await expect.element(dialog()).toBeVisible();
		await expect
			.element(dialog().getByRole('button', { name: 'Allow atmo to host private events' }))
			.toBeVisible();
		await expect.element(makePrivate()).toBeDisabled();
		await expect.element(choice('Public')).toBeChecked();
	});
});

describe('asking for the permission to host on /create', () => {
	const notice = () => dialog().getByTestId('grant-notice');
	const allow = () => dialog().getByRole('button', { name: 'Allow atmo to host private events' });

	it('asks nothing above the editor, so a public event takes no extra step', async () => {
		for (const access of ['ask', 'refused', null] as const) {
			const screen = await render(CreatePage, { data: data(access) } as never);
			await expect.element(publish()).toBeVisible();
			expect(page.getByTestId('grant-notice').elements()).toHaveLength(0);
			await screen.unmount();
		}
	});

	it('asks in the dialog once Private is picked, and comes back to /create with Private', async () => {
		render(CreatePage, { data: data('ask') } as never);
		await choice('Private').click();
		await expect.element(dialog()).toBeVisible();
		await expect.element(makePrivate()).toBeDisabled();
		await allow().click();
		await expect.poll(() => mocks.requestPermissions).toHaveBeenCalledTimes(1);
		// Marked as asked by this person, so the page can say their server said no.
		expect(mocks.requestPermissions).toHaveBeenCalledWith(expect.any(Array), {
			returnTo: `/create?audience=private&asked=${encodeURIComponent(mocks.user.did)}`
		});
	});

	it('says so when the ask could not start, and keeps offering it', async () => {
		mocks.requestPermissions.mockRejectedValueOnce(new Error('offline'));
		render(CreatePage, { data: data('ask') } as never);
		await choice('Private').click();
		await allow().click();
		await expect.element(notice().getByRole('alert')).toBeVisible();
		await expect.element(allow()).toBeEnabled();
	});

	it('says their server said no once they come back without it, and offers to try again', async () => {
		render(CreatePage, { data: data('refused') } as never);
		await choice('Private').click();
		await expect.element(notice().getByRole('status')).toBeVisible();
		expect(notice().getByRole('status').element().textContent).toContain(
			'give atmo permission for private events'
		);
		await expect.element(dialog().getByRole('button', { name: 'Try again' })).toBeEnabled();
		await expect.element(makePrivate()).toBeDisabled();
	});

	it('has nothing to ask once atmo has the permission', async () => {
		render(CreatePage, { data: data() } as never);
		await choice('Private').click();
		await expect.element(makePrivate()).toBeEnabled();
		expect(notice().elements()).toHaveLength(0);
	});
});
