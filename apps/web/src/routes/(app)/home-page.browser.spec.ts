import { describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
import type { FlatEventRecord } from '#lib/contrail.js';

const { user } = vi.hoisted(() => ({
	user: { isLoggedIn: true, did: 'did:plc:mememememememememememememe', profile: null }
}));
vi.mock('#lib/atproto/auth.svelte.js', () => ({
	user,
	login: vi.fn(),
	signup: vi.fn(),
	logout: vi.fn()
}));

import HomePage from './+page.svelte';
import { privateNoteId } from '#lib/private-events/describe-link.js';

const event = (uri: string, name: string): FlatEventRecord => ({
	uri,
	did: 'did:plc:host',
	rkey: uri.split('/').at(-1)!,
	name,
	startsAt: '2099-07-01T12:00:00Z',
	createdAt: '2026-06-01T00:00:00Z'
});
const DINNER = event(
	'at:space/did:plc:host/community.lexicon.calendar.collection/3ldinner/did:plc:host/community.lexicon.calendar.event/3ldinner',
	'Dinner'
);
const PICNIC = event('at://did:plc:host/community.lexicon.calendar.event/3lpicnic', 'Picnic');

/** The page once their private events have arrived. */
async function markup(
	privateLinks: Record<string, { href: string; group?: { name: string } }>,
	{ incomplete = false, groupsUnread = false, mine = [DINNER, PICNIC] } = {}
) {
	document.body.innerHTML = '';
	const privateOnes = mine.filter((e) => privateLinks[e.uri]);
	const { container } = await render(HomePage, {
		props: {
			data: {
				events: [],
				handles: {},
				groups: {},
				myUpcoming: mine.filter((e) => !privateLinks[e.uri]),
				myPast: [],
				privateEvents: Promise.resolve({
					events: privateOnes.map((event) => ({ event, ...privateLinks[event.uri] })),
					incomplete,
					groupsUnread
				})
			} as never
		}
	});
	await new Promise((resolve) => setTimeout(resolve, 50));
	return container.innerHTML;
}

/** The markup as text reads: no hydration markers, and runs of white space as one space. */
const shown = (html: string) => html.replace(/<!--.*?-->/g, '').replace(/\s+/g, ' ');

describe('Your events on the home page', () => {
	it('draws their public events before their private ones arrive, then adds them', async () => {
		let arrive: (value: unknown) => void = () => {};
		const { container } = await render(HomePage, {
			props: {
				data: {
					events: [],
					handles: {},
					groups: {},
					myUpcoming: [PICNIC],
					myPast: [],
					privateEvents: new Promise((resolve) => (arrive = resolve))
				} as never
			}
		});
		expect(container.innerHTML).toContain('Picnic');
		expect(container.innerHTML).not.toContain('Dinner');
		arrive({
			events: [{ event: DINNER, href: '/p/host.example.com/private/3ldinner' }],
			incomplete: false
		});
		await expect.poll(() => container.innerHTML).toContain('Dinner');
		expect(container.innerHTML).toContain('href="/p/host.example.com/private/3ldinner"');
	});

	it('marks a private event with a lock line and links it to its own page', async () => {
		const body = await markup({ [DINNER.uri]: { href: '/p/host.example.com/private/3ldinner' } });
		expect(body.match(/data-testid="your-private-event"/g)).toHaveLength(1);
		expect(body).toContain('href="/p/host.example.com/private/3ldinner"');
		expect(shown(body)).toContain('Private event');
		expect(body).toContain('Picnic');
	});

	it('draws public events as before, with no lock', async () => {
		const body = await markup({});
		expect(body).not.toContain('your-private-event');
		expect(body).toContain('Dinner');
		expect(body).toContain('Picnic');
	});

	it('gives each lock line its own id, for the card’s link to point at', async () => {
		const body = await markup({ [DINNER.uri]: { href: '/p/host.example.com/private/3ldinner' } });
		expect(body).toContain(`id="${privateNoteId(DINNER.uri)}"`);
		expect(privateNoteId(DINNER.uri)).toMatch(/^[A-Za-z][\w-]*$/);
		expect(privateNoteId(PICNIC.uri)).not.toBe(privateNoteId(DINNER.uri));
	});

	it('puts the lock line under the title, and the card’s link points at it', async () => {
		await markup({ [DINNER.uri]: { href: '/p/host.example.com/private/3ldinner' } });
		const card = document.querySelector('[data-testid="your-private-event"]')!;
		const link = card.querySelector('a')!;
		const note = document.getElementById(privateNoteId(DINNER.uri))!;
		expect(link.getAttribute('aria-describedby')).toBe(note.id);
		expect(link.contains(note)).toBe(true);
		const title = link.querySelector('h3')!;
		expect(title.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(card.lastElementChild).toBe(link);
	});

	it('says when some of their private events may be missing', async () => {
		const body = await markup({}, { incomplete: true });
		expect(body).toContain('data-testid="your-private-events-incomplete"');
	});

	it('says it even when there is nothing else to list', async () => {
		const body = await markup({}, { incomplete: true, mine: [] });
		expect(body).toContain('data-testid="your-private-events-incomplete"');
	});

	it("says some of their groups' events may be missing when a group could not be read, and not that they have none", async () => {
		const body = await markup({}, { groupsUnread: true });
		expect(body).toContain('data-testid="your-group-events-unread"');
		expect(shown(body)).toContain(
			"Some of your members-only group events couldn't be loaded just now, so they may be missing here."
		);
		// Their own private events are not said to be missing.
		expect(body).not.toContain('your-private-events-incomplete');
	});

	it('says it with no other event to list, so a page with every group event dropped is not blank', async () => {
		const body = await markup({}, { groupsUnread: true, mine: [] });
		expect(body).toContain('data-testid="your-group-events-unread"');
		expect(shown(body)).toContain('Your events');
	});

	it('says nothing of groups when every group was read', async () => {
		expect(await markup({})).not.toContain('your-group-events-unread');
	});

	it('says some may be missing when their private events never arrive, and keeps the rest', async () => {
		const unhandled: unknown[] = [];
		const note = (e: PromiseRejectionEvent) => unhandled.push(e.reason);
		window.addEventListener('unhandledrejection', note);
		try {
			let fail: (reason: unknown) => void = () => {};
			const { container } = await render(HomePage, {
				props: {
					data: {
						events: [],
						handles: {},
						groups: {},
						myUpcoming: [PICNIC],
						myPast: [],
						privateEvents: new Promise((_, reject) => (fail = reject))
					} as never
				}
			});
			// As a stream cut off on the way would.
			fail(new Error('stream closed'));
			await expect
				.poll(() => container.innerHTML)
				.toContain('data-testid="your-private-events-incomplete"');
			expect(container.innerHTML).toContain('Picnic');
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(unhandled).toEqual([]);
		} finally {
			window.removeEventListener('unhandledrejection', note);
		}
	});

	it('says nothing of the kind when none are missing', async () => {
		expect(await markup({})).not.toContain('your-private-events-incomplete');
	});

	it('loads a private event’s picture from atmo’s own route, and a public one’s as before', async () => {
		const blob = (cid: string) => ({
			$type: 'blob' as const,
			ref: { $link: cid },
			mimeType: 'image/png',
			size: 10
		});
		const media = (cid: string) => [{ role: 'thumbnail', content: blob(cid) }];
		const dinner = { ...DINNER, media: media('bafkreidinner') };
		const picnic = { ...PICNIC, media: media('bafkreipicnic') };
		const body = await markup(
			{ [DINNER.uri]: { href: '/p/host.example.com/private/3ldinner' } },
			{ mine: [dinner, picnic] }
		);
		const sources = [...body.matchAll(/<img[^>]*\ssrc="([^"]+)"/g)].map((m) => m[1]);
		expect(sources).toContain('/p/did%3Aplc%3Ahost/private/3ldinner/picture/bafkreidinner');
		expect(sources.filter((src) => src.includes('bafkreidinner'))).toHaveLength(1);
		expect(sources.find((src) => src.includes('bafkreipicnic'))).toMatch(/^https:\/\/cdn\./);
	});

	it('links a members-only event of their group to its page, named for the group, with no picture', async () => {
		const thumbnail = {
			role: 'thumbnail',
			content: {
				$type: 'blob' as const,
				ref: { $link: 'bafkreisup' },
				mimeType: 'image/png',
				size: 1
			}
		};
		const supper = { ...DINNER, media: [thumbnail] } as FlatEventRecord;
		const href = '/groups/did:plc:group/events/3ldinner';
		const body = await markup(
			{ [DINNER.uri]: { href, group: { name: 'Knitters' } } },
			{ mine: [supper] }
		);
		const card = document.querySelector('[data-testid="your-members-only-event"]')!;
		const link = card.querySelector('a')!;
		expect(link.getAttribute('href')).toBe(href);
		expect(body).not.toContain('your-private-event');
		expect(body).not.toContain('/private/3ldinner/picture/');
		// The note is the link's description, and names the group.
		const note = document.getElementById(link.getAttribute('aria-describedby') ?? '')!;
		expect(note.id).toBe(privateNoteId(DINNER.uri));
		expect(note.textContent?.replace(/\s+/g, ' ')).toMatch(/Members-only event · Knitters/);
	});
});

describe('Create Event on the home page', () => {
	it('links straight to the editor when signed in', async () => {
		const html = await markup({}, { mine: [] });
		const link = new DOMParser()
			.parseFromString(html, 'text/html')
			.querySelector<HTMLAnchorElement>('a[href="/create"]');
		expect(link?.textContent?.trim()).toBe('Create Event');
	});

	it('asks to sign in first when signed out', async () => {
		user.isLoggedIn = false;
		try {
			const html = await markup({}, { mine: [] });
			expect(html).not.toContain('href="/create"');
			expect(shown(html)).toContain('Create Event');
		} finally {
			user.isLoggedIn = true;
		}
	});
});
