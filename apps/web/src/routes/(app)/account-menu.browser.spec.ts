import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { createRawSnippet } from 'svelte';
import '../../app.css';

const mocks = vi.hoisted(() => ({
	user: {
		isLoggedIn: true,
		did: 'did:plc:alice',
		profile: null as { displayName: string; handle: string; avatar?: string } | null
	},
	logout: vi.fn(async () => {}),
	resumeLogin: vi.fn(async (): Promise<{ text: string; alert: boolean } | null> => null),
	login: vi.fn(),
	signup: vi.fn()
}));
// The layout's own callback, to call as SvelteKit does after a navigation.
const navigation = vi.hoisted(() => ({
	afterNavigate:
		vi.fn<(callback: (navigation: { type: string; shallow?: boolean }) => void) => void>()
}));
const navigated = (type: string, shallow = false) =>
	navigation.afterNavigate.mock.calls.at(-1)![0]({ type, shallow });
vi.mock('#lib/atproto/auth.svelte.js', () => mocks);
// Browser-test Kit aliases share one module, so preserve its other exports.
vi.mock('$app/state', async (importOriginal) => ({
	...(await importOriginal()),
	page: { url: new URL('https://atmo.rsvp/events'), data: {} },
	afterNavigate: navigation.afterNavigate
}));
// The legal footer's remote reporting transport is unrelated to navigation.
vi.mock('#lib/components/AppFooter.svelte', () => ({ default: () => {} }));

import { page as appPage } from '$app/state';
import Layout from './+layout.svelte';
import { atProtoLoginModalState } from '#lib/components/LoginModal.svelte';

const children = createRawSnippet(() => ({ render: () => '<p>Events</p>' }));

beforeEach(() => {
	vi.clearAllMocks();
	mocks.user.isLoggedIn = true;
	mocks.user.profile = { displayName: 'Alice', handle: 'alice.test', avatar: undefined };
	document.body.classList.add('atmo', 'zinc', 'rose');
	atProtoLoginModalState.hide();
});
afterEach(async () => {
	delete appPage.data.eventViewport;
	atProtoLoginModalState.hide();
	document.body.classList.remove('atmo', 'zinc', 'rose');
	await page.viewport(1280, 1000);
});

describe('invitation sign-in returns', () => {
	it.each([
		{ alert: true, text: 'Could not sign in. Try again.' },
		{ alert: false, text: 'Private events could not be requested.' }
	])('shows dismissible host feedback: $text', async ({ alert, text }) => {
		appPage.data.eventViewport = true;
		mocks.user.isLoggedIn = !alert;
		mocks.resumeLogin.mockResolvedValueOnce({ alert, text });
		await render(Layout, { children });
		const line = page.getByRole(alert ? 'alert' : 'status');
		await expect.element(line).toHaveTextContent(text);
		expect(mocks.resumeLogin).toHaveBeenCalledExactlyOnceWith(expect.any(URL), !alert, {
			invitation: true
		});
		expect(document.querySelector('header, nav, footer, [role=dialog]')).toBeNull();
		await page.getByRole('button', { name: 'Dismiss' }).click();
		await expect.element(line).not.toBeInTheDocument();
		await expect.element(page.getByRole('button')).not.toBeInTheDocument();
		expect(mocks.login).not.toHaveBeenCalled();
	});
});

describe('sidebar account menu', () => {
	it('keeps Settings separate and signs out through the existing auth helper', async () => {
		await render(Layout, { children });
		await expect
			.element(page.getByRole('link', { name: 'Settings', exact: true }))
			.toHaveAttribute('href', '/settings');
		const trigger = page.getByRole('button', { name: 'Account menu', exact: true });
		await trigger.click();
		await expect
			.element(page.getByRole('menuitem', { name: 'Go to profile' }))
			.toHaveAttribute('href', '/p/alice.test');
		await expect
			.element(page.getByRole('menuitem', { name: 'Meet' }))
			.toHaveAttribute('href', '/tools/meet');
		expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(3);
		await page.getByRole('menuitem', { name: 'Sign out' }).click();
		expect(mocks.logout).toHaveBeenCalledExactlyOnceWith();
		await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
		await expect.element(trigger).toHaveFocus();
	});

	it('says so when signing out failed, and clears it on the next try', async () => {
		mocks.logout.mockRejectedValueOnce(new Error('Logout failed'));
		await render(Layout, { children });
		const trigger = page.getByRole('button', { name: 'Account menu', exact: true });
		await trigger.click();
		await page.getByRole('menuitem', { name: 'Sign out' }).click();
		await expect
			.element(page.getByRole('alert'))
			.toHaveTextContent('Could not sign out. Try again.');
		await trigger.click();
		await page.getByRole('menuitem', { name: 'Sign out' }).click();
		expect(mocks.logout).toHaveBeenCalledTimes(2);
		await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
	});

	it('says in one line what a retried sign-in could not ask for', async () => {
		mocks.resumeLogin.mockResolvedValueOnce({
			text: 'Private events could not be requested.',
			alert: false
		});
		await render(Layout, { children });
		await expect
			.element(page.getByRole('status'))
			.toHaveTextContent('Private events could not be requested.');
		expect(mocks.resumeLogin).toHaveBeenCalledExactlyOnceWith(expect.any(URL), true, {
			invitation: false
		});
	});

	it('says so when they arrive from a sign-in that failed', async () => {
		mocks.user.isLoggedIn = false;
		mocks.resumeLogin.mockResolvedValueOnce({ text: 'Could not sign in. Try again.', alert: true });
		await render(Layout, { children });
		await expect
			.element(page.getByRole('alert'))
			.toHaveTextContent('Could not sign in. Try again.');
		expect(mocks.resumeLogin).toHaveBeenCalledExactlyOnceWith(expect.any(URL), false, {
			invitation: false
		});
	});

	it('keeps the line through the arrival itself, and drops it on the next page', async () => {
		mocks.resumeLogin.mockResolvedValueOnce({ text: 'Could not sign in. Try again.', alert: true });
		await render(Layout, { children });
		const line = page.getByRole('alert');
		await expect.element(line).toBeVisible();
		// SvelteKit reports the page load itself as a navigation, after the line may have appeared.
		navigated('enter');
		await expect.element(line).toBeVisible();
		// A shallow goto (a dialog's history entry) is not another page.
		navigated('goto', true);
		await expect.element(line).toBeVisible();
		navigated('link');
		await expect.element(line).not.toBeInTheDocument();
	});

	it('falls back to the DID when the profile is not loaded', async () => {
		mocks.user.profile = null;
		await render(Layout, { children });
		await page.getByRole('button', { name: 'Account menu', exact: true }).click();
		await expect
			.element(page.getByRole('menuitem', { name: 'Go to profile' }))
			.toHaveAttribute('href', '/p/did%3Aplc%3Aalice');
	});

	it('closes the mobile drawer on profile selection and sign-out', async () => {
		await page.viewport(390, 844);
		await render(Layout, { children });
		const navigation = page.getByRole('button', { name: 'Open navigation', exact: true });
		await navigation.click();
		await expect.element(page.getByText('@alice.test', { exact: true })).toBeVisible();
		await page.getByRole('button', { name: 'Account menu', exact: true }).click();
		const profile = page.getByRole('menuitem', { name: 'Go to profile' });
		profile.element().addEventListener('click', (event) => event.preventDefault(), { once: true });
		await profile.click();
		await expect
			.element(page.getByRole('dialog', { name: 'Event navigation' }))
			.not.toBeInTheDocument();
		await navigation.click();
		await page.getByRole('button', { name: 'Account menu', exact: true }).click();
		await userEvent.keyboard('{Escape}');
		await expect.element(page.getByRole('dialog', { name: 'Event navigation' })).toBeVisible();
		await expect
			.element(page.getByRole('button', { name: 'Account menu', exact: true }))
			.toHaveFocus();
		await page.getByRole('button', { name: 'Account menu', exact: true }).click();
		await page.getByRole('menuitem', { name: 'Sign out' }).click();
		expect(mocks.logout).toHaveBeenCalledExactlyOnceWith();
		await expect
			.element(page.getByRole('dialog', { name: 'Event navigation' }))
			.not.toBeInTheDocument();
	});

	it('preserves the signed-out login button', async () => {
		mocks.user.isLoggedIn = false;
		await render(Layout, { children });
		await expect
			.element(page.getByRole('button', { name: 'Account menu', exact: true }))
			.not.toBeInTheDocument();
		await page.getByRole('button', { name: 'Log in', exact: true }).click();
		expect(atProtoLoginModalState.open).toBe(true);
	});
});

describe('Create event in the sidebar', () => {
	it('goes straight to the editor when signed in, with no chooser', async () => {
		await render(Layout, { children });
		await expect
			.element(page.getByRole('link', { name: 'Create event', exact: true }))
			.toHaveAttribute('href', '/create');
		expect(document.body.textContent).not.toContain('Start from scratch');
	});

	it('asks to sign in first when signed out, on the page they are on', async () => {
		mocks.user.isLoggedIn = false;
		mocks.user.profile = null;
		await render(Layout, { children });
		await page.getByRole('button', { name: 'Create event', exact: true }).click();
		expect(atProtoLoginModalState.open).toBe(true);
		expect(page.getByRole('link', { name: 'Create event', exact: true }).elements()).toHaveLength(
			0
		);
	});
});
