import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { HOST_SCOPE, GUEST_SCOPE, GUEST_RESPONSE_SCOPE } from '../scopes';
import GuestResponseSettings from './GuestResponseSettings.svelte';

const mocks = vi.hoisted(() => ({ manage: vi.fn(), ask: vi.fn() }));
const hostDid = 'did:plc:hosthosthosthosthosthost';
beforeEach(() => vi.stubEnv('VITE_GUEST_RESPONSES', '1'));
afterEach(() => vi.unstubAllEnvs());
vi.mock('../guest-responses.remote', () => ({ manageGuestReplies: mocks.manage }));
vi.mock('@svelte-atproto/oauth/client', () => ({ requestPermissions: mocks.ask }));
const rkey = '3lzzzzzzzzzzz';
const button = (name: string) => page.getByRole('button', { name, exact: true });
beforeEach(() => vi.resetAllMocks());

it('explains a paused opt-in and restores host permissions only on request', async () => {
	mocks.manage
		.mockResolvedValueOnce({ granted: false, enabled: true, replies: [] })
		.mockResolvedValue({ granted: true, enabled: true, replies: [] });
	render(GuestResponseSettings, { rkey, hostDid });
	await expect.element(page.getByText(/RSVPs by name are paused/)).toBeVisible();
	await expect.element(button('Disable RSVPs by name')).toBeVisible();
	expect(mocks.ask).not.toHaveBeenCalled();
	await button('Update private event permissions').click();
	expect(mocks.ask).toHaveBeenCalledWith([HOST_SCOPE, GUEST_SCOPE, GUEST_RESPONSE_SCOPE], {
		returnTo: location.pathname
	});
	await expect.element(page.getByText('Unverified replies (0)')).toBeVisible();
	expect(mocks.manage.mock.calls.every(([input]) => input.action === 'list')).toBe(true);
});

it('separates host permissions from opt-in and discloses who sees declines', async () => {
	mocks.manage
		.mockResolvedValueOnce({ granted: false, enabled: false, replies: [] })
		.mockResolvedValue({ granted: true, enabled: false, replies: [] });
	render(GuestResponseSettings, { rkey, hostDid });
	const disclosure = page.getByText(
		/Space members can read names and\s+responses, including “Not going”/
	);
	await expect.element(disclosure).toBeVisible();
	expect(mocks.ask).not.toHaveBeenCalled();
	await button('Update private event permissions').click();
	expect(mocks.ask).toHaveBeenCalledOnce();
	await expect.element(button('Enable RSVPs by name')).toBeVisible();
	await expect.element(disclosure).toBeVisible();
	expect(mocks.manage.mock.calls.every(([input]) => input.action === 'list')).toBe(true);
	mocks.manage.mockResolvedValue({
		granted: true,
		enabled: true,
		replies: [{ key: 'one', name: 'Alex', status: 'notgoing' }]
	});
	await button('Enable RSVPs by name').click();
	expect(mocks.manage).toHaveBeenCalledWith({ action: 'enable', rkey });
	await expect.element(page.getByText('Unverified replies (1)')).toBeVisible();
	await expect.element(page.getByText('Alex · Not going')).toBeVisible();
	await button('Remove').click();
	expect(mocks.manage).toHaveBeenCalledWith({ action: 'remove', rkey, key: 'one' });
	await button('Disable RSVPs by name').click();
	expect(mocks.manage).toHaveBeenCalledWith({ action: 'disable', rkey });
});
