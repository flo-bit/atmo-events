import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { RECENT_ACCOUNTS_STORAGE_KEY } from '@atmo-dev/kit';
import { CONNECTION_SCOPE } from '../meet/connection';
import { blueskyPostingScope, requiredScopes } from '../atproto/settings';
import { HOST_SCOPES } from '../private-events/scopes';
import { page as appPage } from '../meet/test-app';
import '../../app.css';

const mocks = vi.hoisted(() => ({ login: vi.fn(), signup: vi.fn() }));
vi.mock('../atproto/auth.svelte.js', () => ({ login: mocks.login, signup: mocks.signup }));
vi.mock('@atmo-dev/kit', async (importOriginal) => ({
	...(await importOriginal<typeof import('@atmo-dev/kit')>()),
	createActorSearch: () => async () => []
}));
import LoginModal, { atProtoLoginModalState } from './LoginModal.svelte';

beforeEach(() => {
	vi.clearAllMocks();
	localStorage.removeItem(RECENT_ACCOUNTS_STORAGE_KEY);
	atProtoLoginModalState.hide();
});
afterEach(() => {
	atProtoLoginModalState.hide();
});

async function permissionsAt(path: string) {
	appPage.url = new URL(path, 'https://atmo.rsvp');
	await render(LoginModal);
	atProtoLoginModalState.show();
	await page.getByRole('combobox', { name: 'Your handle' }).fill('alice.test');
	await page.getByRole('button', { name: 'Log in', exact: true }).click();
	await expect.element(page.getByRole('dialog', { name: 'Requested permissions' })).toBeVisible();
}

describe('contextual Meet login', () => {
	it('requests meetings during the first sign-in from a scanned link', async () => {
		await permissionsAt('/tools/meet?actor=bob.test');
		await expect.element(page.getByText('Meetings (required)', { exact: true })).toBeVisible();
		await page.getByRole('button', { name: 'Continue to log in', exact: true }).click();
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith(
			'alice.test',
			expect.objectContaining({
				meetings: true,
				scopes: expect.arrayContaining([CONNECTION_SCOPE])
			})
		);
		expect(appPage.url.pathname + appPage.url.search).toBe('/tools/meet?actor=bob.test');
	});
	it('keeps meeting permission out of ordinary sign-in', async () => {
		await permissionsAt('/events');
		await expect
			.element(page.getByText('Meetings (required)', { exact: true }))
			.not.toBeInTheDocument();
		await page.getByRole('button', { name: 'Continue to log in', exact: true }).click();
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith(
			'alice.test',
			expect.objectContaining({ meetings: false })
		);
		expect(mocks.login.mock.calls[0]![1].scopes).not.toContain(CONNECTION_SCOPE);
	});
	it('also includes meeting permission when signing up from a scanned link', async () => {
		appPage.url = new URL('https://atmo.rsvp/tools/meet?did=did:plc:bbbbbbbbbbbbbbbbbbbbbbbb');
		await render(LoginModal);
		atProtoLoginModalState.show();
		await page.getByRole('button', { name: 'Sign up', exact: true }).click();
		await page.getByRole('button', { name: 'Continue to sign up', exact: true }).click();
		await page.getByRole('button', { name: 'Continue', exact: true }).click();
		expect(mocks.signup).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				meetings: true,
				scopes: expect.arrayContaining([CONNECTION_SCOPE])
			})
		);
	});
});

describe('permissions at sign-in', () => {
	it('asks for events, private events and Bluesky posts by default', async () => {
		await permissionsAt('/');
		await expect.element(page.getByText('Events and RSVPs (required)')).toBeVisible();
		await expect.element(page.getByRole('checkbox', { name: 'Private events' })).toBeChecked();
		await expect.element(page.getByRole('checkbox', { name: 'Bluesky posts' })).toBeChecked();
		await page.getByRole('button', { name: 'Continue to log in', exact: true }).click();
		expect(mocks.login.mock.calls[0]![1].scopes).toEqual([
			...requiredScopes,
			...HOST_SCOPES,
			blueskyPostingScope
		]);
	});
	it('leaves private events out when they are turned off', async () => {
		await permissionsAt('/');
		await page.getByRole('checkbox', { name: 'Private events' }).click();
		await page.getByRole('button', { name: 'Continue to log in', exact: true }).click();
		expect(mocks.login.mock.calls[0]![1].scopes).toEqual([...requiredScopes, blueskyPostingScope]);
	});
	it('lets signup choose the same permissions', async () => {
		appPage.url = new URL('https://atmo.rsvp/');
		await render(LoginModal);
		atProtoLoginModalState.show();
		await page.getByRole('button', { name: 'Sign up', exact: true }).click();
		await page.getByRole('button', { name: 'Continue to sign up', exact: true }).click();
		await page.getByRole('checkbox', { name: 'Private events' }).click();
		await page.getByRole('button', { name: 'Continue', exact: true }).click();
		expect(mocks.signup).toHaveBeenCalledExactlyOnceWith({
			permissionIds: ['calendar', 'bluesky'],
			scopes: [...requiredScopes, blueskyPostingScope],
			meetings: false
		});
	});
	it('opens signup afresh each time, without an earlier attempt’s error or choices', async () => {
		mocks.signup.mockRejectedValueOnce(new Error('The server is down'));
		appPage.url = new URL('https://atmo.rsvp/');
		await render(LoginModal);
		const openSignup = async () => {
			atProtoLoginModalState.show();
			await page.getByRole('button', { name: 'Sign up', exact: true }).click();
			await page.getByRole('button', { name: 'Continue to sign up', exact: true }).click();
		};
		const signupDialog = () => page.getByRole('dialog', { name: 'Requested permissions' });
		await openSignup();
		await page.getByRole('checkbox', { name: 'Private events' }).click();
		await page.getByRole('button', { name: 'Continue', exact: true }).click();
		await expect.element(signupDialog().getByRole('alert')).toHaveTextContent('The server is down');
		await userEvent.keyboard('{Escape}');
		await expect.poll(() => signupDialog().elements().length).toBe(0);

		await openSignup();
		await expect.element(signupDialog()).toBeVisible();
		expect(signupDialog().getByRole('alert').elements()).toHaveLength(0);
		await expect.element(page.getByRole('checkbox', { name: 'Private events' })).toBeChecked();
	});
});
