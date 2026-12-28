import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { createRawSnippet } from 'svelte';
import { render } from 'vitest-browser-svelte';
import '../../app.css';
import { localWeekend } from '#lib/contrail/weekend.js';

const mocks = vi.hoisted(() => ({
	user: { did: 'did:plc:me', isLoggedIn: true, profile: { handle: 'alice.test' } },
	loadWeekend: vi.fn(),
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
vi.mock('#lib/contrail/events.remote.js', async () => {
	// Like Kit commands, synchronously read and write reactive pending state.
	const { SvelteMap } = await import('svelte/reactivity');
	const state = new SvelteMap([['pending', 0]]);
	return {
		loadMoreEvents: vi.fn(),
		loadWeekend: async (args: unknown) => {
			if (mocks.loadWeekend.mock.calls.length >= 3) throw new Error('Weekend request loop');
			state.set('pending', state.get('pending')! + 1);
			try {
				return await mocks.loadWeekend(args);
			} finally {
				state.set('pending', state.get('pending')! - 1);
			}
		}
	};
});
import Layout from './+layout.svelte';
import Home from './+page.svelte';
import Mine from './my-events/+page.svelte';
import Weekend from './events/weekend/+page.svelte';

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
	weekend: localWeekend(),
	weekendEvents: events.slice(22, 31),
	events: events.slice(6, 15),
	myUpcoming: events.slice(0, 6),
	myPast: [{ ...events[31], name: 'Past event', startsAt: '2020-01-01T10:00:00Z' }],
	owner: 'did:plc:me',
	handles: {},
	privateEvents: null,
	upcoming: events.slice(15, 22)
};
afterEach(async () => {
	mocks.loadWeekend.mockReset();
	document.body.classList.remove('atmo', 'zinc', 'rose');
	await page.viewport(1280, 1000);
});

it.each([1440, 390, 320])('browses discovery without page overflow at %ipx', async (width) => {
	await page.viewport(width, width === 390 ? 844 : 980);
	document.body.classList.add('atmo', 'zinc', 'rose');
	const children = createRawSnippet(() => ({ render: () => '<div id="home"></div>' }));
	await render(Layout, { children });
	expect(getComputedStyle(document.querySelector('header')!).transitionProperty).toBe('none');
	await render(Home, { props: { data: data as never }, target: document.getElementById('home')! });
	expect(mocks.loadWeekend).not.toHaveBeenCalled();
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

it('omits a sparse weekend after deduplication and keeps the remaining events upcoming', async () => {
	const weekendEvents = [events[6], events[15], events[16]];
	await render(Home, { props: { data: { ...data, weekendEvents } as never } });
	expect(document.querySelector('[aria-label="See all: This weekend"]')).toBeNull();
	const popular = document.querySelector('[aria-label="See all: Popular"]')!.closest('section')!;
	expect(popular.nextElementSibling?.querySelector('h2')?.textContent).toBe('Upcoming');
	expect(popular.nextElementSibling?.querySelectorAll('h3')).toHaveLength(data.upcoming.length);
});

it('corrects different server midnights and reserves the same controls when a rail fits', async () => {
	await page.viewport(1440, 1000);
	let resolve!: (value: { events: typeof events }) => void;
	mocks.loadWeekend.mockReturnValueOnce(new Promise((done) => (resolve = done)));
	await render(Home, {
		props: { data: { ...data, weekend: 'other', weekendEvents: events.slice(22, 25) } as never }
	});
	expect(mocks.loadWeekend).toHaveBeenCalledExactlyOnceWith({ weekend: localWeekend() });
	const link = document.querySelector('[aria-label="See all: This weekend"]')!;
	const row = link.closest('section')!.querySelector('.rail')!;
	const geometry = () => [link.getBoundingClientRect().x, row.getBoundingClientRect().y];
	const initial = geometry();
	expect(row.scrollWidth).toBe(row.clientWidth);
	const next = page.getByRole('button', { name: 'Next: This weekend' });
	await expect.element(next).not.toBeInTheDocument();
	resolve({ events: data.weekendEvents });
	await expect.element(next).toBeEnabled();
	expect(geometry()).toEqual(initial);
	expect(mocks.loadWeekend).toHaveBeenCalledTimes(1);
});

it('retries a rejected server weekend once without reacting to command completion', async () => {
	mocks.loadWeekend.mockResolvedValue({ events: data.weekendEvents });
	await render(Home, { props: { data: { ...data, weekend: null, weekendEvents: [] } as never } });
	expect(mocks.loadWeekend).toHaveBeenCalledExactlyOnceWith({ weekend: localWeekend() });
	await expect.element(page.getByRole('heading', { name: 'This weekend' })).toBeVisible();
	expect(mocks.loadWeekend).toHaveBeenCalledTimes(1);
});

it('only corrects weekend listings when the bounds differ, tracking resume changes', async () => {
	const server = { weekend: localWeekend(), events: [], handles: {}, cursor: null };
	mocks.loadWeekend.mockResolvedValue(server);
	const { rerender } = await render(Weekend, { props: { data: server as never } });
	expect(mocks.loadWeekend).not.toHaveBeenCalled();
	for (const [index, resume] of ['first', 'second'].entries()) {
		await rerender({ data: { ...server, weekend: 'other', resume } as never });
		expect(mocks.loadWeekend).toHaveBeenCalledTimes(index + 1);
		await expect.element(page.getByText('No upcoming events this weekend.')).toBeVisible();
		expect(mocks.loadWeekend).toHaveBeenLastCalledWith({ weekend: localWeekend(), cursor: resume });
	}
	expect(mocks.loadWeekend).toHaveBeenCalledTimes(2);
});

it('reserves a single nearby event for the city row even when also upcoming', async () => {
	const local = { ...events[17], name: 'Berlin meetup' };
	const nearby = { city: 'Berlin', events: [local], handles: {} };
	await render(Home, {
		props: { data: { ...data, nearby, upcoming: [local, events[18]] } as never }
	});
	await expect
		.element(page.getByRole('link', { name: 'See all: In Berlin' }))
		.toHaveAttribute('href', '/cities');
	await expect.element(page.getByRole('heading', { name: 'Berlin meetup' })).toBeVisible();
	const help = page.getByRole('button', { name: 'About this location' });
	await help.click();
	const info = page.getByRole('dialog', { name: 'About this location' });
	await expect
		.element(info.getByRole('link', { name: 'privacy policy' }))
		.toHaveAttribute('href', '/privacy');
	await userEvent.keyboard('{Escape}');
	await expect.element(help).toHaveFocus();
	await expect
		.element(page.getByRole('link', { name: 'Choose another city →' }))
		.toHaveAttribute('href', '/cities?choose');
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
