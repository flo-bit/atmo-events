import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { navigations } from '#lib/meet/test-app.js';
import { eventUri, singleEvent } from '../ids';
import '../../../app.css';
import InvitePage from './InvitePage.svelte';

const { HOST, GUEST, mocks } = vi.hoisted(() => ({
	HOST: 'did:plc:hosthosthosthosthosthost',
	GUEST: 'did:plc:guestguestguestguestguest',
	mocks: {
		open: vi.fn(),
		answer: vi.fn(),
		showLogin: vi.fn(),
		ask: vi.fn(),
		user: {
			isLoggedIn: false,
			did: null as string | null,
			profile: null as { handle: string } | null
		}
	}
}));
vi.mock('../invites.remote', () => ({ openInvite: mocks.open, answerInvite: mocks.answer }));
vi.mock('#lib/atproto/repo.remote.js', () => ({
	putRecord: vi.fn(),
	createRecord: vi.fn(),
	deleteRecord: vi.fn(),
	uploadBlob: vi.fn()
}));
vi.mock('#lib/atproto/auth.svelte.js', () => ({ user: mocks.user }));
vi.mock('#lib/components/LoginModal.svelte', () => ({
	atProtoLoginModalState: { show: mocks.showLogin }
}));
vi.mock('@svelte-atproto/oauth/client', () => ({ requestPermissions: mocks.ask }));

/** What a locator's first element says, with runs of white space as one; empty until it is there. */
const textOf = (locator: { elements(): Element[] }) =>
	(locator.elements()[0]?.textContent ?? '').replace(/\s+/g, ' ').trim();

const ID = 'aaaaaaaaaaaaaaaaaaaaaa';
const SECRET = 's'.repeat(43);
const HREF = '/p/host.example.com/private/3kabc';

function invited(granted: boolean | null = null) {
	return {
		state: 'event',
		eventData: {
			name: 'Secret dinner',
			startsAt: '2030-01-01T18:00:00Z',
			createdAt: '2029-01-01T00:00:00Z',
			did: HOST,
			rkey: '3kabc',
			uri: eventUri(singleEvent(HOST, '3kabc')),
			cid: 'bafyevent'
		},
		description: null,
		actorDid: HOST,
		rkey: '3kabc',
		hostProfile: { did: HOST, handle: 'host.example.com' },
		granted
	};
}

function signIn() {
	Object.assign(mocks.user, {
		isLoggedIn: true,
		did: GUEST,
		profile: { handle: 'guest.example.com' }
	});
}

const show = (access: 'ask' | 'refused' | null = null) =>
	render(InvitePage, { id: ID, access, spacesServer: null });

beforeEach(() => {
	vi.resetAllMocks();
	navigations.length = 0;
	Object.assign(mocks.user, { isLoggedIn: false, did: null, profile: null });
	vi.stubGlobal('fetch', async () => Response.json([]));
	history.replaceState(null, '', `#${SECRET}`);
	mocks.open.mockResolvedValue(invited());
});
afterEach(() => {
	vi.unstubAllGlobals();
	history.replaceState(null, '', location.pathname);
});

const status = () => page.getByRole('status');

describe('an invite link’s page', () => {
	it('posts the id and the fragment’s secret, and shows the event without a guest list', async () => {
		show();
		await expect.element(page.getByRole('heading', { name: 'Secret dinner' })).toBeVisible();
		expect(mocks.open).toHaveBeenCalledExactlyOnceWith({ id: ID, secret: SECRET });
		await expect
			.poll(() => textOf(page.getByTestId('invite-note')))
			.toContain('Private event. Answering adds you to its guest list.');
		expect(page.getByTestId('guest-list').elements()).toHaveLength(0);
		expect(document.body.textContent).not.toMatch(/\bGoing\b.*\d|Guests/);
	});

	it('asks nothing to be indexed or referred', async () => {
		show();
		await expect.element(page.getByRole('heading', { name: 'Secret dinner' })).toBeVisible();
		expect(document.head.querySelector('meta[name=robots]')?.getAttribute('content')).toBe(
			'noindex, nofollow'
		);
		expect(document.head.querySelector('meta[name=referrer]')?.getAttribute('content')).toBe(
			'no-referrer'
		);
	});

	it('offers a signed-out holder the sign-in', async () => {
		show();
		await page.getByRole('button', { name: 'Log in to RSVP' }).click();
		expect(mocks.showLogin).toHaveBeenCalledOnce();
		expect(mocks.answer).not.toHaveBeenCalled();
	});

	it('sends no secret on the way back from a sign-in, when the address has no fragment', async () => {
		history.replaceState(null, '', location.pathname);
		signIn();
		mocks.open.mockResolvedValue(invited(true));
		show();
		await expect.element(page.getByRole('heading', { name: 'Secret dinner' })).toBeVisible();
		expect(mocks.open).toHaveBeenCalledExactlyOnceWith({ id: ID, secret: null });
	});

	it('answers through the link, then goes to the event’s own page', async () => {
		signIn();
		mocks.open.mockResolvedValue(invited(true));
		mocks.answer.mockResolvedValue({ state: 'answered', href: HREF });
		show();
		await page.getByRole('button', { name: 'Going', exact: true }).click();
		await expect
			.poll(() => mocks.answer)
			.toHaveBeenCalledExactlyOnceWith({
				id: ID,
				secret: SECRET,
				status: 'going',
				cid: 'bafyevent'
			});
		await expect.poll(() => navigations).toEqual([HREF]);
	});

	it('goes to the event’s page too when they were added but the answer was not saved', async () => {
		signIn();
		mocks.open.mockResolvedValue(invited(true));
		mocks.answer.mockResolvedValue({ state: 'not-saved', message: 'no', href: HREF });
		show();
		await page.getByRole('button', { name: 'Interested', exact: true }).click();
		await expect.poll(() => navigations).toEqual([HREF]);
	});

	it('sends someone already on the list straight to the event', async () => {
		signIn();
		mocks.open.mockResolvedValue({ state: 'member', href: HREF });
		show();
		await expect.poll(() => navigations).toEqual([HREF]);
	});

	it('says the host must sign in again, plainly, and not that the link is bad', async () => {
		mocks.open.mockResolvedValue({ state: 'host-away' });
		show();
		await expect
			.poll(() => textOf(status()))
			.toContain('The host needs to sign in to atmo again before this link works. Let them know.');
		expect(page.getByRole('button', { name: 'Try again' }).elements()).toHaveLength(0);
		expect(document.body.textContent).not.toContain("doesn't work");
	});

	it('says the same after an answer finds the host’s session gone', async () => {
		signIn();
		mocks.open.mockResolvedValue(invited(true));
		mocks.answer.mockResolvedValue({ state: 'host-away' });
		show();
		await page.getByRole('button', { name: 'Going', exact: true }).click();
		await expect.poll(() => textOf(status())).toContain('The host needs to sign in to atmo again');
	});

	it('offers to try again for a failure that may pass, and tells no one to act', async () => {
		mocks.open.mockResolvedValue({ state: 'unavailable' });
		show();
		await expect
			.poll(() => textOf(status()))
			.toContain("This couldn't be loaded just now. Try again shortly.");
		mocks.open.mockResolvedValue(invited());
		await page.getByRole('button', { name: 'Try again' }).click();
		await expect.element(page.getByRole('heading', { name: 'Secret dinner' })).toBeVisible();
		expect(mocks.open).toHaveBeenCalledTimes(2);
	});

	it('treats a request that failed as one to try again', async () => {
		mocks.open.mockRejectedValue(new Error('offline'));
		show();
		await expect.poll(() => textOf(status())).toContain('Try again shortly.');
		await expect.element(page.getByRole('button', { name: 'Try again' })).toBeVisible();
	});

	it('keeps the event on screen when an answer fails for now, so it can be given again', async () => {
		signIn();
		mocks.open.mockResolvedValue(invited(true));
		mocks.answer.mockResolvedValue({ state: 'unavailable' });
		show();
		await page.getByRole('button', { name: 'Going', exact: true }).click();
		await expect.element(page.getByRole('alert')).toBeVisible();
		await expect.element(page.getByRole('heading', { name: 'Secret dinner' })).toBeVisible();
		expect(navigations).toEqual([]);
	});

	it('says one thing for a link that is wrong, unknown or revoked', async () => {
		mocks.open.mockResolvedValue({ state: 'invalid' });
		show();
		await expect
			.poll(() => textOf(status()))
			.toContain("This invite link doesn't work. Ask the host for a new one.");
	});

	it('asks for the link again when the address has no fragment and nothing is pending', async () => {
		history.replaceState(null, '', location.pathname);
		mocks.open.mockResolvedValue({ state: 'invalid' });
		show();
		await expect
			.poll(() => textOf(status()))
			.toContain('Open the invite link you were sent again.');
	});

	it('says when the limit is hit, and offers to try again', async () => {
		mocks.open.mockResolvedValue({ state: 'busy' });
		show();
		await expect.poll(() => textOf(status())).toContain('Too many tries.');
		await expect.element(page.getByRole('button', { name: 'Try again' })).toBeVisible();
	});

	it('says when the event is gone', async () => {
		mocks.open.mockResolvedValue({ state: 'gone' });
		show();
		await expect.poll(() => textOf(status())).toContain("This event isn't available anymore.");
		expect(page.getByRole('button', { name: 'Try again' }).elements()).toHaveLength(0);
	});

	it('asks a signed-in guest without the permission for it, in place of the answer buttons', async () => {
		signIn();
		mocks.open.mockResolvedValue(invited(false));
		show('ask');
		await expect.element(page.getByRole('heading', { name: 'Secret dinner' })).toBeVisible();
		await expect
			.element(page.getByRole('button', { name: 'Allow atmo to open private events' }))
			.toBeVisible();
		expect(page.getByRole('button', { name: 'Going', exact: true }).elements()).toHaveLength(0);
	});

	it('tells a guest whose server did not grant private events so, after they asked', async () => {
		signIn();
		mocks.open.mockResolvedValue(invited(false));
		show('refused');
		await expect
			.poll(() => textOf(page.getByTestId('grant-notice')))
			.toContain("Your server didn't give atmo permission for private events.");
		expect(page.getByRole('button', { name: 'Going', exact: true }).elements()).toHaveLength(0);
	});
});
