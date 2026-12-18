import { beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { HOST_SCOPE, GUEST_SCOPE, GUEST_RESPONSE_SCOPE } from '../scopes';
import GuestResponseSettings from './GuestResponseSettings.svelte';

const mocks = vi.hoisted(() => ({ manage: vi.fn(), ask: vi.fn() }));
vi.mock('../guest-responses', () => ({ guestResponsesEnabled: () => true }));
vi.mock('../guest-responses.remote', () => ({ manageGuestReplies: mocks.manage }));
vi.mock('@svelte-atproto/oauth/client', () => ({ requestPermissions: mocks.ask }));
const rkey = '3lzzzzzzzzzzz';
const button = (name: string) => page.getByRole('button', { name, exact: true });
const toggle = () => page.getByRole('checkbox', { name: 'Allow RSVPs by name' });
beforeEach(() => vi.resetAllMocks());

it('explains a paused opt-in and restores host permissions only on request', async () => {
	mocks.manage
		.mockResolvedValueOnce({ granted: false, enabled: true, replies: [] })
		.mockResolvedValue({ granted: true, enabled: true, replies: [] });
	render(GuestResponseSettings, { rkey });
	await expect.element(page.getByText(/RSVPs by name are paused/)).toBeVisible();
	await expect.element(toggle()).toBeChecked();
	await expect.element(toggle()).toBeEnabled();
	expect(mocks.ask).not.toHaveBeenCalled();
	await button('Update private event permissions').click();
	expect(mocks.ask).toHaveBeenCalledWith([HOST_SCOPE, GUEST_SCOPE, GUEST_RESPONSE_SCOPE], {
		returnTo: location.pathname
	});
	await expect.element(button('Update private event permissions')).not.toBeInTheDocument();
	expect(mocks.manage.mock.calls.every(([input]) => input.action === 'list')).toBe(true);
});

it('separates host permissions from opt-in and discloses who sees declines', async () => {
	mocks.manage
		.mockResolvedValueOnce({ granted: false, enabled: false, replies: [] })
		.mockResolvedValue({ granted: true, enabled: false, replies: [] });
	render(GuestResponseSettings, { rkey });
	const disclosure = page.getByText(/Names are unverified/);
	await expect.element(disclosure).toBeVisible();
	const text = disclosure.element().textContent?.replace(/\s+/g, ' ');
	expect(text).toContain('Space members can see names and replies, including “Not going”');
	expect(text).toContain('Re-enable after event or design edits.');
	await expect.element(toggle()).toBeDisabled();
	expect(mocks.ask).not.toHaveBeenCalled();
	await button('Update private event permissions').click();
	expect(mocks.ask).toHaveBeenCalledOnce();
	await expect.element(toggle()).toBeEnabled();
	await expect.element(toggle()).not.toBeChecked();
	await expect.element(disclosure).toBeVisible();
	expect(mocks.manage.mock.calls.every(([input]) => input.action === 'list')).toBe(true);
	mocks.manage.mockResolvedValue({
		granted: true,
		enabled: true,
		replies: [{ key: 'one', name: 'Alex', status: 'notgoing' }]
	});
	await toggle().click();
	await expect.element(toggle()).toBeChecked();
	expect(mocks.manage).toHaveBeenCalledWith({ action: 'enable', rkey });
	expect(page.getByText('Alex').elements()).toHaveLength(0);
	mocks.manage.mockResolvedValue({ granted: true, enabled: false, replies: [] });
	await toggle().click();
	await expect.element(toggle()).not.toBeChecked();
	expect(mocks.manage).toHaveBeenCalledWith({ action: 'disable', rkey });
});
