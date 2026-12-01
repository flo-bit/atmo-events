import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { RECENT_ACCOUNTS_STORAGE_KEY } from '@atmo-dev/kit';
import { CONNECTION_SCOPE } from '../meet/connection';
import { blueskyPostingScope, requiredScopes } from '../atproto/settings';
import { HOST_SCOPES } from '../private-events/scopes';
import { JOIN_SCOPES } from '../groups/scopes';
import { keepJoinIntent, readJoinIntent } from '../groups/join-intent';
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

async function permissionsAt(path: string, context?: { groups: boolean }) {
	appPage.url = new URL(path, 'https://atmo.rsvp');
	await render(LoginModal);
	atProtoLoginModalState.show(context);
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
		await expect
			.element(page.getByText('Groups (required)', { exact: true }))
			.not.toBeInTheDocument();
		expect(mocks.login.mock.calls[0]![1]).not.toHaveProperty('groups');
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

describe("a group's Sign in to join", () => {
	it('asks for the group permissions in that same sign-in', async () => {
		await permissionsAt('/groups/did:plc:group', { groups: true });
		await expect.element(page.getByText('Groups (required)', { exact: true })).toBeVisible();
		await page.getByRole('button', { name: 'Continue to log in', exact: true }).click();
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith(
			'alice.test',
			expect.objectContaining({ groups: true, scopes: expect.arrayContaining([...JOIN_SCOPES]) })
		);
	});
	it('passes on the account picked, so its return is marked for that account alone', async () => {
		const alice = {
			did: 'did:plc:alice',
			handle: 'alice.test',
			lastUsedAt: new Date().toISOString()
		};
		localStorage.setItem(RECENT_ACCOUNTS_STORAGE_KEY, JSON.stringify([alice]));
		appPage.url = new URL('/groups/did:plc:group', 'https://atmo.rsvp');
		await render(LoginModal);
		atProtoLoginModalState.show({ groups: true });
		await page.getByRole('button', { name: '@alice.test', exact: true }).click();
		await page.getByRole('button', { name: 'Continue to log in', exact: true }).click();
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith(
			'alice.test',
			expect.objectContaining({ groups: true, did: 'did:plc:alice' })
		);
	});
	it('asks for them in that sign-in alone, not the next one', async () => {
		appPage.url = new URL('/groups/did:plc:group', 'https://atmo.rsvp');
		await render(LoginModal);
		atProtoLoginModalState.show({ groups: true });
		atProtoLoginModalState.hide();
		atProtoLoginModalState.show();
		await page.getByRole('combobox', { name: 'Your handle' }).fill('alice.test');
		await page.getByRole('button', { name: 'Log in', exact: true }).click();
		await expect.element(page.getByRole('dialog', { name: 'Requested permissions' })).toBeVisible();
		await expect
			.element(page.getByText('Groups (required)', { exact: true }))
			.not.toBeInTheDocument();
	});
});

describe("a group's Join pressed logged out", () => {
	it('is kept while the log-in it opened is open, and forgotten once that log-in is closed', async () => {
		const group = 'did:plc:group';
		appPage.url = new URL(`/groups/${group}`, 'https://atmo.rsvp');
		await render(LoginModal);
		keepJoinIntent({ group, did: null, policy: null, message: '' });
		atProtoLoginModalState.show({ groups: true });
		await expect.element(page.getByRole('dialog')).toBeVisible();
		expect(readJoinIntent(group)).not.toBeNull();
		atProtoLoginModalState.hide();
		await expect.poll(() => readJoinIntent(group)).toBeNull();
	});
	it('is kept through the sign-up it opened, which asks for the group permissions too', async () => {
		const group = 'did:plc:group';
		appPage.url = new URL(`/groups/${group}`, 'https://atmo.rsvp');
		await render(LoginModal);
		keepJoinIntent({ group, did: null, policy: null, message: '' });
		atProtoLoginModalState.show({ groups: true });
		await page.getByRole('button', { name: 'Sign up', exact: true }).click();
		await page.getByRole('button', { name: 'Continue to sign up', exact: true }).click();
		const signupDialog = page.getByRole('dialog', { name: 'Requested permissions' });
		await expect.element(signupDialog).toBeVisible();
		await expect
			.element(signupDialog.getByText('Groups (required)', { exact: true }))
			.toBeVisible();
		expect(readJoinIntent(group)).not.toBeNull();
		await page.getByRole('button', { name: 'Continue', exact: true }).click();
		expect(mocks.signup).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ groups: true, scopes: expect.arrayContaining([...JOIN_SCOPES]) })
		);
		expect(readJoinIntent(group)).not.toBeNull();
		await userEvent.keyboard('{Escape}');
		await expect.poll(() => readJoinIntent(group)).toBeNull();
	});
	async function logInFromJoin(group: string) {
		appPage.url = new URL(`/groups/${group}`, 'https://atmo.rsvp');
		await render(LoginModal);
		keepJoinIntent({ group, did: null, policy: null, message: '' });
		atProtoLoginModalState.show({ groups: true });
		await page.getByRole('combobox', { name: 'Your handle' }).fill('alice.test');
		await page.getByRole('button', { name: 'Log in', exact: true }).click();
		await page.getByRole('button', { name: 'Continue to log in', exact: true }).click();
	}
	it('is forgotten when the log-in it opened fails, though the dialog stays open', async () => {
		const group = 'did:plc:group';
		mocks.login.mockRejectedValueOnce(new Error('no such handle'));
		await logInFromJoin(group);
		await expect.poll(() => readJoinIntent(group)).toBeNull();
		await expect.element(page.getByRole('dialog')).toBeVisible();
	});
	it('is kept when the log-in it opened goes through, for the return', async () => {
		const group = 'did:plc:group';
		mocks.login.mockResolvedValueOnce(undefined);
		// Once logged in, closing the dialog is no reason to drop the press.
		Object.assign(appPage, { data: { did: 'did:plc:alice' } });
		await logInFromJoin(group);
		await expect.poll(() => mocks.login.mock.calls.length).toBe(1);
		expect(readJoinIntent(group)).not.toBeNull();
		Reflect.deleteProperty(appPage, 'data');
	});
});
