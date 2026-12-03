import { beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { setRefresh } from '#lib/meet/test-app.js';
import '../../../app.css';
import InviteLinks from './InviteLinks.svelte';

const mocks = vi.hoisted(() => ({ create: vi.fn(), revoke: vi.fn(), showLogin: vi.fn() }));
vi.mock('../invites.remote', () => ({
	createInviteLink: mocks.create,
	revokeInviteLink: mocks.revoke
}));
vi.mock('#lib/components/LoginModal.svelte', () => ({
	atProtoLoginModalState: { show: mocks.showLogin }
}));

/** What a locator's first element says, with runs of white space as one; empty until it is there. */
const textOf = (locator: { elements(): Element[] }) =>
	(locator.elements()[0]?.textContent ?? '').replace(/\s+/g, ' ').trim();

const ID = 'aaaaaaaaaaaaaaaaaaaaaa';
const URL_MADE = `https://atmo.rsvp/invite/${ID}#${'s'.repeat(43)}`;
const LINK = { id: ID, createdAt: Date.parse('2026-12-02T10:00:00Z') };
const refreshed = vi.fn(async () => {});
let clipboard: string[];

beforeEach(() => {
	vi.resetAllMocks();
	setRefresh(refreshed);
	clipboard = [];
	Object.defineProperty(navigator, 'clipboard', {
		configurable: true,
		value: { writeText: async (text: string) => void clipboard.push(text) }
	});
	mocks.create.mockResolvedValue({ state: 'made', url: URL_MADE, link: LINK });
	mocks.revoke.mockResolvedValue(undefined);
});

const copyButton = () =>
	page.getByRole('button', { name: /copy invite link|new invite link|link copied/i });

describe('a host’s invite links', () => {
	it('makes a link, copies it, shows it, and reads the page again', async () => {
		render(InviteLinks, { rkey: '3kabc', links: [] });
		expect(page.getByRole('listitem').elements()).toHaveLength(0);
		await copyButton().click();
		await expect.element(page.getByRole('button', { name: 'Link copied' })).toBeVisible();
		expect(mocks.create).toHaveBeenCalledExactlyOnceWith({ rkey: '3kabc' });
		expect(clipboard).toEqual([URL_MADE]);
		await expect.element(page.getByRole('textbox', { name: 'Invite link' })).toHaveValue(URL_MADE);
		expect(refreshed).toHaveBeenCalledOnce();
	});

	it('copies before it reads the page again, while the click still allows it', async () => {
		const order: string[] = [];
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: { writeText: async () => void order.push('copy') }
		});
		refreshed.mockImplementation(async () => void order.push('refresh'));
		render(InviteLinks, { rkey: '3kabc', links: [] });
		await copyButton().click();
		await expect.poll(() => order).toEqual(['copy', 'refresh']);
	});

	it('says it makes a new link when links exist and none was made on this visit', async () => {
		render(InviteLinks, { rkey: '3kabc', links: [LINK] });
		await expect.element(page.getByRole('button', { name: 'New invite link' })).toBeVisible();
		expect(page.getByRole('button', { name: 'Copy invite link' }).elements()).toHaveLength(0);
		await page.getByRole('button', { name: 'New invite link' }).click();
		await expect.element(page.getByRole('button', { name: 'Link copied' })).toBeVisible();
		expect(mocks.create).toHaveBeenCalledOnce();
	});

	it('copies the same link again rather than making another', async () => {
		render(InviteLinks, { rkey: '3kabc', links: [] });
		await copyButton().click();
		await expect.element(page.getByRole('button', { name: 'Link copied' })).toBeVisible();
		await copyButton().click();
		await expect.poll(() => clipboard).toEqual([URL_MADE, URL_MADE]);
		expect(mocks.create).toHaveBeenCalledOnce();
	});

	it('still shows the link when the browser refuses the clipboard', async () => {
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: { writeText: async () => Promise.reject(new Error('denied')) }
		});
		render(InviteLinks, { rkey: '3kabc', links: [] });
		await copyButton().click();
		await expect.element(page.getByRole('textbox', { name: 'Invite link' })).toHaveValue(URL_MADE);
		expect(page.getByRole('button', { name: 'Link copied' }).elements()).toHaveLength(0);
	});

	it('asks the host to sign in again first when their sign-in would end before the event', async () => {
		mocks.create.mockResolvedValue({ state: 'sign-in' });
		render(InviteLinks, { rkey: '3kabc', links: [] });
		await copyButton().click();
		await expect
			.poll(() => textOf(page.getByRole('alert')))
			.toContain('Sign in again first, so the link is likely to last until the event ends.');
		expect(clipboard).toEqual([]);
		expect(page.getByRole('textbox', { name: 'Invite link' }).elements()).toHaveLength(0);
		await page.getByRole('button', { name: 'Sign in again' }).click();
		expect(mocks.showLogin).toHaveBeenCalledOnce();
	});

	it('says when an event is too far off, and when there are too many links', async () => {
		mocks.create.mockResolvedValue({ state: 'too-far' });
		render(InviteLinks, { rkey: '3kabc', links: [] });
		await copyButton().click();
		await expect.poll(() => textOf(page.getByRole('alert'))).toContain('probably too far off');
		expect(page.getByRole('button', { name: 'Sign in again' }).elements()).toHaveLength(0);
		mocks.create.mockResolvedValue({ state: 'too-many' });
		await copyButton().click();
		await expect.poll(() => textOf(page.getByRole('alert'))).toContain('Revoke a link');
	});

	it('shows a refusal in its own words', async () => {
		mocks.create.mockRejectedValue({ status: 409, body: { message: 'Not just now.' } });
		render(InviteLinks, { rkey: '3kabc', links: [] });
		await copyButton().click();
		await expect.poll(() => textOf(page.getByRole('alert'))).toContain('Not just now.');
	});

	it('lists the links that exist, and revokes one', async () => {
		render(InviteLinks, { rkey: '3kabc', links: [LINK] });
		const row = page.getByRole('listitem');
		await expect.poll(() => textOf(row)).toMatch(/Link from /);
		// Never the link itself: its secret is kept nowhere.
		expect(row.element().textContent).not.toContain(ID);
		await row.getByRole('button', { name: 'Revoke' }).click();
		await expect
			.poll(() => mocks.revoke)
			.toHaveBeenCalledExactlyOnceWith({ rkey: '3kabc', id: ID });
		await expect.poll(() => refreshed).toHaveBeenCalledOnce();
	});

	it('stops showing a link it made once that link is revoked', async () => {
		render(InviteLinks, { rkey: '3kabc', links: [LINK] });
		await copyButton().click();
		await expect.element(page.getByRole('textbox', { name: 'Invite link' })).toBeVisible();
		await expect.element(page.getByRole('button', { name: 'Link copied' })).toBeVisible();
		await page.getByRole('button', { name: 'Revoke' }).click();
		await expect
			.poll(() => page.getByRole('textbox', { name: 'Invite link' }).elements())
			.toHaveLength(0);
		// Nor does the button go on saying a link was copied that no longer works.
		expect(page.getByRole('button', { name: 'Link copied' }).elements()).toHaveLength(0);
		await expect.element(copyButton()).toBeVisible();
	});

	it('says when the links could not be read, rather than showing none', async () => {
		render(InviteLinks, { rkey: '3kabc', links: null });
		await expect
			.poll(() => textOf(page.getByRole('status')))
			.toContain("Your invite links couldn't be read just now.");
	});
});
