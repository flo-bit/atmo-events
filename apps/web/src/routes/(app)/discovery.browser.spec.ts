import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { createRawSnippet } from 'svelte';
import { render } from 'vitest-browser-svelte';
import '../../app.css';

const mocks = vi.hoisted(() => ({
	user: { did: 'did:plc:me', isLoggedIn: true, profile: { handle: 'alice.test' } },
	login: vi.fn(),
	signup: vi.fn(),
	logout: vi.fn(),
	resumeLogin: vi.fn(async () => null)
}));
vi.mock('#lib/atproto/auth.svelte.js', () => mocks);
vi.mock('$app/state', async (importOriginal) => ({
	...(await importOriginal()),
	page: { url: new URL('https://atmo.rsvp/'), data: {} },
	afterNavigate: vi.fn()
}));
vi.mock('#lib/components/AppFooter.svelte', () => ({ default: () => {} }));
vi.mock('#lib/contrail/events.remote.js', () => ({
	loadWeekend: async () => ({ events: events.slice(22, 31) })
}));
import Layout from './+layout.svelte';
import Home from './+page.svelte';
import Mine from './my-events/+page.svelte';

const events = Array.from({ length: 32 }, (_, i) => ({
	uri: `at://did:plc:host/community.lexicon.calendar.event/${i * 671 + 15}`,
	rkey: String(i),
	did: i === 0 ? 'did:plc:me' : 'did:plc:host',
	name: [
		'Sunset Radio',
		'Open Protocol Night',
		'Cherry Club Supper',
		'Off Grid: Live Sessions',
		'Good Day Market',
		'Type Jam',
		'Lake Loop Hike',
		'Vinyl Fair',
		'Ambient Night',
		'Print! Print!',
		'Creative Coding',
		'Common Ground',
		'Jazz in the Round'
	][i % 13],
	locations: [{ locality: ['Neukölln', 'Kreuzberg', 'Mitte', 'Berlin', 'Wedding'][i % 5] }],
	startsAt: new Date(Date.UTC(2099, 6, i + 1, 19)).toISOString(),
	rsvpsGoingCount: i * 13 + 2
}));
const data = {
	events: events.slice(6, 15),
	myUpcoming: events.slice(0, 6),
	myPast: [{ ...events[31], name: 'Past event', startsAt: '2020-01-01T10:00:00Z' }],
	owner: 'did:plc:me',
	handles: {},
	privateEvents: null,
	upcoming: events.slice(15, 22)
};
afterEach(async () => {
	document.body.classList.remove('atmo', 'zinc', 'rose');
	await page.viewport(1280, 1000);
});

it.each([1440, 390, 320])('browses discovery without page overflow at %ipx', async (width) => {
	await page.viewport(width, width === 390 ? 844 : 980);
	document.body.classList.add('atmo', 'zinc', 'rose');
	const children = createRawSnippet(() => ({ render: () => '<div id="home"></div>' }));
	await render(Layout, { children });
	await render(Home, { props: { data: data as never }, target: document.getElementById('home')! });
	await expect
		.element(page.getByRole('link', { name: 'See all: Upcoming' }))
		.toHaveAttribute('href', '/events?filter=all');
	await expect
		.element(page.getByRole('link', { name: 'See all: This weekend' }))
		.toHaveAttribute('href', '/events/weekend');
	expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
	const row = document.querySelector<HTMLElement>('[data-sveltekit-preload-data="off"].rail')!;
	expect(row.scrollWidth).toBeGreaterThan(row.clientWidth);
	await expect
		.element(page.getByRole('banner').getByRole('link', { name: 'Create event' }))
		.toHaveAttribute('href', '/create');
	if (width === 1440) {
		await page.getByRole('button', { name: 'Next: Your events' }).click();
		await expect.poll(() => row.scrollLeft).toBeGreaterThan(0);
		await page.getByRole('button', { name: 'Previous: Your events' }).click();
		await expect.poll(() => row.scrollLeft).toBe(0);
	}
});

it('keeps the compact hero and removes personal navigation for guests', async () => {
	mocks.user.isLoggedIn = false;
	try {
		await page.viewport(390, 844);
		document.body.classList.add('atmo', 'zinc', 'rose');
		const children = createRawSnippet(() => ({ render: () => '<div id="guest"></div>' }));
		await render(Layout, { children });
		await render(Home, {
			props: { data: { ...data, myUpcoming: [] } as never },
			target: document.getElementById('guest')!
		});
		await expect.element(page.getByText('Events for the open social web.')).toBeVisible();
		expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
		await page.getByRole('button', { name: 'Open navigation' }).click();
		await expect.element(page.getByRole('link', { name: 'Search' })).toBeVisible();
		await expect.element(page.getByRole('link', { name: 'My events' })).not.toBeInTheDocument();
	} finally {
		mocks.user.isLoggedIn = true;
	}
});

it('separates past and hosted events on My events', async () => {
	await render(Mine, { props: { data: data as never } });
	await expect.element(page.getByText('Open Protocol Night')).toBeVisible();
	await page.getByText('Hosting', { exact: true }).click();
	await expect.element(page.getByText('Sunset Radio')).toBeVisible();
	await expect.element(page.getByText('Open Protocol Night')).not.toBeInTheDocument();
	await page.getByText('Past', { exact: true }).click();
	await expect.element(page.getByText('Past event')).toBeVisible();
});
