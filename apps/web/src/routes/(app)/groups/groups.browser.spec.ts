import { afterEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import '../../../app.css';
import GroupsPage from './+page.svelte';

vi.mock('@svelte-atproto/oauth/client', () => ({ requestPermissions: vi.fn() }));
afterEach(() => vi.resetAllMocks());

const PROMPT = 'Made your group? Enter its address here to post its events.';

function signedIn() {
	return {
		pageTitle: 'Groups',
		pageDescription: '',
		server: null,
		q: null,
		view: 'directory',
		directory: [],
		directoryUnavailable: false,
		servers: [],
		serversUnavailable: false,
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

describe('the cards of groups', () => {
	const group = (n: number, name = `Group ${n}`) => ({
		did: `did:plc:g${n}`,
		name,
		description: 'A description that goes on a while and then a while more '.repeat(6),
		avatar: null,
		join: 'open',
		next: {
			title: 'An event with a title that runs on and on '.repeat(4),
			startsAt: '2030-01-02T12:00:00.000Z'
		}
	});

	it('keeps every card inside the page, however long its name, description and event title are', async () => {
		const long = 'W'.repeat(120);
		render(GroupsPage, {
			data: { ...signedIn(), directory: [group(1, long), group(2), group(3)] } as never
		});
		await expect.element(page.getByRole('link', { name: long })).toBeVisible();
		expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
		for (const card of document.querySelectorAll('li')) {
			expect(card.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
		}
	});

	it('goes to the group from anywhere on its card', async () => {
		render(GroupsPage, { data: { ...signedIn(), directory: [group(1)] } as never });
		const link = page.getByRole('link', { name: 'Group 1' }).element() as HTMLElement;
		link.closest('li')!.scrollIntoView({ block: 'center' });
		const card = link.closest('li')!.getBoundingClientRect();
		const reach = link.getBoundingClientRect();
		// Far from the name itself: the card's corners, and below the description.
		const points = [
			[card.left + 4, card.top + 4],
			[card.right - 4, card.bottom - 4],
			[card.left + card.width / 2, card.bottom - 4]
		];
		for (const [x, y] of points) {
			expect(x < reach.left || x > reach.right || y < reach.top || y > reach.bottom).toBe(true);
			expect(document.elementFromPoint(x, y)).toBe(link);
		}
	});
});
