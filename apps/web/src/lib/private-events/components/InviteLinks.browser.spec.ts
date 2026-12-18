import { beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { setRefresh } from '#lib/meet/test-app.js';
import '../../../app.css';
import InviteLinks from './InviteLinks.svelte';

const mocks = vi.hoisted(() => ({
	create: vi.fn(),
	recover: vi.fn(),
	revoke: vi.fn(),
	login: vi.fn(),
	share: vi.fn(),
	write: vi.fn(),
	refresh: vi.fn()
}));
vi.mock('../invites.remote', () => ({
	createInviteLink: mocks.create,
	copyInviteLink: mocks.recover,
	revokeInviteLink: mocks.revoke
}));
vi.mock('#lib/components/LoginModal.svelte', () => ({
	atProtoLoginModalState: { show: mocks.login }
}));

const id = 'a'.repeat(22);
const url = `https://atmo.rsvp/invite/${id}#${'s'.repeat(43)}`;
const saved = { id, createdAt: Date.parse('2026-12-02T10:00:00Z'), recovery: 'saved' as const };
const rkey = '3kabc';
const button = (name: string) => page.getByRole('button', { name, exact: true });
const field = () => page.getByRole('textbox', { name: 'Invite link' });
const manage = () => page.getByText(/^Manage links/).click();

beforeEach(() => {
	vi.resetAllMocks();
	setRefresh(mocks.refresh);
	Object.defineProperty(navigator, 'clipboard', {
		configurable: true,
		value: { writeText: mocks.write }
	});
	Object.defineProperty(navigator, 'share', { configurable: true, value: mocks.share });
	mocks.create.mockResolvedValue({ state: 'made', url, link: saved });
	mocks.recover.mockResolvedValue({ url });
});

it('creates and copies before refreshing, then uses the saved link after navigation', async () => {
	const view = await render(InviteLinks, { rkey, links: [] });
	await button('Copy invitation link').click();
	await expect.element(button('Link copied')).toBeVisible();
	expect(mocks.create).toHaveBeenCalledExactlyOnceWith({ rkey });
	expect(mocks.write).toHaveBeenCalledWith(url);
	expect(mocks.write).toHaveBeenCalledBefore(mocks.refresh);
	await view.unmount();
	render(InviteLinks, { rkey, links: [saved] });
	await button('Copy invitation link').click();
	expect(mocks.recover).toHaveBeenCalledWith({ rkey, id });
	expect(mocks.write).toHaveBeenCalledTimes(2);
	expect(mocks.create).toHaveBeenCalledOnce();
});

it('shares and copies the same link, with a fragment on both presentations', async () => {
	render(InviteLinks, { rkey, links: [saved], custom: true });
	await button('Share').click();
	expect(mocks.share).toHaveBeenCalledWith({ url: url.replace('#', '/page#') });
	await page.getByRole('checkbox', { name: 'Use custom invitation' }).click();
	await button('Copy invitation link').click();
	expect(mocks.write).toHaveBeenCalledWith(url);
	await manage();
	const row = page.getByRole('listitem');
	await row.getByRole('button', { name: 'Share' }).click();
	expect(mocks.share).toHaveBeenCalledWith({ url });
	await row.getByRole('button', { name: 'Copy' }).click();
	await expect.element(row.getByRole('button', { name: 'Copied' })).toBeVisible();
	await row.getByRole('button', { name: 'Revoke' }).click();
	expect(mocks.revoke).toHaveBeenCalledExactlyOnceWith({ rkey, id });
	await expect.element(field()).not.toBeInTheDocument();
	expect(mocks.create).not.toHaveBeenCalled();
});

it.each(['legacy', 'unavailable', undefined] as const)(
	'offers revoke only for %s links and explicit creation',
	async (recovery) => {
		render(InviteLinks, { rkey, links: [{ ...saved, recovery }] });
		await manage();
		const row = page.getByRole('listitem');
		expect(row.getByRole('button').elements()).toHaveLength(1);
		await expect.element(row.getByRole('button', { name: 'Revoke' })).toBeVisible();
		expect(row.element().textContent).not.toContain(id);
		expect(row.element().textContent).not.toContain('Older link');
		expect(row.element().textContent?.includes('Copy unavailable')).toBe(recovery !== 'legacy');
		await button('Copy new invitation link').click();
		expect(mocks.create).toHaveBeenCalledOnce();
		expect(mocks.recover).not.toHaveBeenCalled();
		expect(mocks.revoke).not.toHaveBeenCalled();
	}
);

it('never silently creates a replacement on a failed recovery or list read', async () => {
	mocks.recover.mockRejectedValue(new Error('failed'));
	const view = await render(InviteLinks, { rkey, links: [saved] });
	await button('Copy invitation link').click();
	await expect
		.poll(() => page.getByRole('alert').element().textContent)
		.toContain('Couldn’t copy this link.');
	await view.rerender({ links: null });
	await expect
		.poll(() => page.getByRole('status').element().textContent)
		.toContain("couldn't be read");
	expect(page.getByRole('button').elements()).toHaveLength(0);
	expect(mocks.create).not.toHaveBeenCalled();
});

it('retains a one-time creation for manual copying if clipboard access fails', async () => {
	mocks.create.mockResolvedValue({
		state: 'made',
		url,
		link: { ...saved, recovery: 'unavailable' }
	});
	mocks.write.mockRejectedValue(new Error('denied'));
	render(InviteLinks, { rkey, links: [] });
	await button('Copy invitation link').click();
	await expect.element(field()).toHaveValue(url);
	await expect
		.poll(() => page.getByRole('status').element().textContent)
		.toContain('only available to copy now');
	await button('Copy invitation link').click();
	expect(mocks.create).toHaveBeenCalledOnce();
});

it('offers a manual share fallback without handing the URL to another site', async () => {
	Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
	render(InviteLinks, { rkey, links: [saved] });
	await button('Share').click();
	await expect.element(page.getByRole('dialog')).toBeVisible();
	await expect.element(field()).toHaveValue(url);
});

it.each([
	['sign-in', 'Sign in again first'],
	['too-far', 'too far off'],
	['too-many', 'Revoke a link']
])('reports %s without copying', async (state, message) => {
	mocks.create.mockResolvedValue({ state });
	render(InviteLinks, { rkey, links: [] });
	await button('Copy invitation link').click();
	await expect.poll(() => page.getByRole('alert').element().textContent).toContain(message);
	expect(mocks.write).not.toHaveBeenCalled();
	if (state === 'sign-in') {
		await button('Sign in again').click();
		expect(mocks.login).toHaveBeenCalledOnce();
	}
});
