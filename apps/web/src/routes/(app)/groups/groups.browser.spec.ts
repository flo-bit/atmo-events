import { afterEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import '../../../app.css';
import GroupsPage from './+page.svelte';

vi.mock('@svelte-atproto/oauth/client', () => ({ requestPermissions: vi.fn() }));
const mocks = vi.hoisted(() => ({ roleDropShown: vi.fn() }));
// A remote function, which a browser test has no server for.
vi.mock('#lib/groups/group.remote.js', () => mocks);
afterEach(() => vi.resetAllMocks());

const PROMPT = 'Made your group? Enter its address here to post its events.';

function signedIn() {
	return {
		pageTitle: 'Groups',
		pageDescription: '',
		server: null,
		q: null,
		upcoming: [],
		servers: [],
		groups: [],
		linked: [],
		yourGroups: [],
		cursor: null,
		unavailable: false,
		canLink: true,
		newGroupUrl: 'https://host.example/new',
		signedIn: true,
		you: 'did:plc:alice',
		access: null,
		spacesServer: null,
		notice: null
	};
}

const shown = () => (document.body.textContent ?? '').replace(/\s+/g, ' ');
/** The person coming back to this tab, as the browser tells the page. */
const comeBack = () => {
	window.dispatchEvent(new Event('focus'));
	document.dispatchEvent(new Event('visibilitychange'));
};

describe('coming back from making a group', () => {
	it('points at the address field, open and focused, after "Make a group" was pressed', async () => {
		render(GroupsPage, { data: signedIn() as never });
		const make = page.getByRole('link', { name: /Make a group/ });
		// The new tab itself is the group host's; only the press matters here.
		make.element().addEventListener('click', (e) => e.preventDefault());
		await make.click();
		expect(shown()).not.toContain(PROMPT);

		comeBack();
		await expect.element(page.getByText(PROMPT)).toBeVisible();
		await expect.element(page.getByLabelText('Group address')).toHaveFocus();
	});

	it('says nothing to someone who never pressed it', async () => {
		render(GroupsPage, { data: signedIn() as never });
		comeBack();
		await new Promise((done) => setTimeout(done, 50));
		expect(shown()).not.toContain(PROMPT);
		expect(document.querySelector('details')?.open).toBe(false);
	});
});

describe('sent here because a link to a group was dropped for the role', () => {
	const GROUP = 'did:plc:group';
	const NO_POSTING =
		"Your role in that group doesn't include posting events. An admin can change that at the group host; then try again here.";

	it('says why, then tells the server it was shown for that group', async () => {
		mocks.roleDropShown.mockResolvedValue({ ok: true });
		render(GroupsPage, {
			data: { ...signedIn(), notice: NO_POSTING, roleDropped: GROUP } as never
		});
		await expect.element(page.getByRole('status').filter({ hasText: NO_POSTING })).toBeVisible();
		await expect.poll(() => mocks.roleDropShown.mock.calls).toEqual([[{ groupDid: GROUP }]]);
	});
});
