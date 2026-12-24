import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import '../../../../../../app.css';
import { GUEST_SCOPE } from '#lib/private-events/scopes.js';
import EventPage from './+page.svelte';
import { signedIn } from './signed-in.svelte';

const { GROUP, BOB, mocks } = vi.hoisted(() => ({
	GROUP: 'did:plc:groupgroupgroupgroupgrou',
	BOB: 'did:plc:bobbobbobbobbobbobbobbob',
	mocks: {
		rsvp: vi.fn<(input: unknown) => Promise<unknown>>(async () => ({ ok: true, saved: '3lsaved' })),
		cancel: vi.fn<(input: unknown) => Promise<unknown>>(async () => ({ ok: true })),
		invalidateAll: vi.fn(async () => {}),
		requestPermissions: vi.fn()
	}
}));
const ALICE = 'did:plc:alicealicealicealicealic';
// The page's writes go through SvelteKit remote functions, which a browser test has no server for.
vi.mock('#lib/groups/members-only.remote', () => ({
	rsvpToMembersOnlyEvent: mocks.rsvp,
	cancelMembersOnlyRsvp: mocks.cancel
}));
vi.mock('$app/navigation', async (actual) => ({
	...(await actual<typeof import('$app/navigation')>()),
	invalidateAll: mocks.invalidateAll
}));
vi.mock('#lib/atproto/repo.remote.js', () => ({
	putRecord: vi.fn(),
	createRecord: vi.fn(),
	deleteRecord: vi.fn(),
	uploadBlob: vi.fn()
}));
vi.mock('#lib/atproto/auth.svelte.js', async () => ({
	user: (await import('./signed-in.svelte')).signedIn,
	login: vi.fn(),
	logout: vi.fn(),
	signup: vi.fn(),
	authorizePreferredSocialClient: vi.fn(),
	authorizeMeetings: vi.fn()
}));
vi.mock('@svelte-atproto/oauth/client', () => ({ requestPermissions: mocks.requestPermissions }));

const group = { did: GROUP, handle: 'knit.example', name: 'Night Knitters' };

/** A member's view of the event, as the page's load returns it. */
function memberView(more: Record<string, unknown> = {}) {
	return {
		pageTitle: 'Supper',
		group,
		view: 'event',
		eventData: {
			name: 'Supper',
			startsAt: '2030-01-01T18:00:00Z',
			createdAt: '2029-01-01T00:00:00Z',
			did: GROUP,
			rkey: '3ksupper',
			uri: `at:space/${GROUP}/community.lexicon.calendar.collection/self/${GROUP}/community.lexicon.calendar.event/3ksupper`,
			cid: 'cid'
		},
		description: null,
		actorDid: GROUP,
		rkey: '3ksupper',
		hostProfile: { did: GROUP, handle: 'knit.example', displayName: 'Night Knitters' },
		attendees: { going: [], interested: [], goingCount: 0, interestedCount: 0 },
		viewerRsvpStatus: null,
		viewerRsvpRkey: null,
		loggedIn: true,
		canRsvp: true,
		canEdit: false,
		calendarPrivacy: 'private',
		...more
	};
}

const shown = () => (document.body.textContent ?? '').replace(/\s+/g, ' ');

beforeEach(() => {
	signedIn.did = BOB;
	signedIn.profile = { handle: 'bob.example.com' };
});
afterEach(() => vi.clearAllMocks());

describe("a members-only event's page", () => {
	it.each([
		['private', /^Members only\. .*Night Knitters/],
		['public', /Night Knitters.* no longer private/],
		['unknown', /Night Knitters.* couldn.t be checked/]
	])('says what its calendar is now (%s), and is never indexed', async (calendarPrivacy, words) => {
		render(EventPage, { data: memberView({ calendarPrivacy }) as never });
		const note = page.getByTestId('private-note');
		await expect.element(note).toBeVisible();
		expect(note.element().textContent?.replace(/\s+/g, ' ').trim()).toMatch(words);
		expect(document.querySelector('meta[name="robots"]')?.getAttribute('content')).toBe('noindex');
		expect(page.getByRole('link', { name: 'Edit event' }).elements()).toHaveLength(0);
	});

	it("shows the event's picture from atmo's own route for it, never a public CDN", async () => {
		const cid = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
		const data = memberView();
		Object.assign(data.eventData, {
			media: [
				{
					role: 'thumbnail',
					content: { $type: 'blob', ref: { $link: cid }, mimeType: 'image/png', size: 1 },
					aspect_ratio: { width: 1, height: 1 }
				}
			]
		});
		render(EventPage, { data: data as never });
		await expect.element(page.getByTestId('private-note')).toBeVisible();
		await vi.waitFor(() => {
			const sources = [...document.querySelectorAll('img')].map((img) => img.getAttribute('src'));
			expect(sources.some((src) => src?.includes(cid))).toBe(true);
			// Every picture of the event goes to atmo's own route for it, which serves members only.
			for (const src of sources.filter((src) => src?.includes(cid)))
				expect(src).toBe(
					`/groups/${encodeURIComponent(GROUP)}/events/${encodeURIComponent(GROUP)}/3ksupper/picture/${cid}`
				);
		});
	});

	it("saves a member's RSVP through the server, with the event as they saw it", async () => {
		render(EventPage, { data: memberView() as never });
		await page.getByRole('button', { name: 'Going', exact: true }).click();
		await expect
			.poll(() => mocks.rsvp.mock.calls[0])
			.toEqual([
				{ groupDid: GROUP, rkey: '3ksupper', status: 'going', cid: 'cid', viewerDid: BOB }
			]);
	});

	it('offers editing to a link that may post it, and says how to RSVP without the permission', async () => {
		render(EventPage, { data: memberView({ canEdit: true, canRsvp: false }) as never });
		await expect.element(page.getByRole('link', { name: 'Edit event' })).toBeVisible();
		expect(shown()).toMatch(/To RSVP, allow atmo/);
	});

	it("shows members who is going and interested, and says when some answers weren't read", async () => {
		const carol = 'did:plc:carolcarolcarolcarolcaro';
		const dan = 'did:plc:dandandandandandandandand';
		render(EventPage, {
			data: memberView({
				attendees: {
					going: [
						{
							did: carol,
							status: 'going',
							name: 'Carol',
							handle: 'carol.test',
							url: '/p/carol.test'
						}
					],
					interested: [{ did: dan, status: 'interested', name: 'Dan', url: `/p/${dan}` }],
					goingCount: 1,
					interestedCount: 1
				},
				answersPartial: true
			}) as never
		});
		await expect.element(page.getByTestId('answers-partial')).toBeVisible();
		expect(shown()).toContain('1 Going');
		expect(shown()).toContain('1 Interested');
		await page.getByRole('button', { name: /1 Going/ }).click();
		await expect.element(page.getByText('Carol').first()).toBeVisible();
	});

	it('asks someone signed out to sign in', async () => {
		render(EventPage, {
			data: { pageTitle: 'Members-only event', group, view: 'signed-out' } as never
		});
		await expect.element(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
	});

	it("asks a member for what opening it takes: the groups' permissions and the guest scope", async () => {
		render(EventPage, {
			data: {
				pageTitle: 'Members-only event',
				group,
				view: 'grant',
				did: BOB,
				access: 'ask',
				spacesServer: null
			} as never
		});
		await page.getByRole('button', { name: 'Allow joining groups' }).click();
		await expect.poll(() => mocks.requestPermissions.mock.calls[0]?.[0]).toContain(GUEST_SCOPE);
	});
});

describe("a members-only event's RSVP, once the page has changed under it", () => {
	const refusal = { status: 409, body: { message: 'refused' } };

	it.each([
		['who has no answer', null, null],
		['who is interested', 'interested', "You're Interested"]
	])(
		'shows the account signed in after a refusal, %s, and not the answer made before',
		async (_, status, answer) => {
			signedIn.did = ALICE;
			signedIn.profile = { handle: 'alice.example.com' };
			const screen = await render(EventPage, { data: memberView() as never });
			await page.getByRole('button', { name: 'Going', exact: true }).click();
			await expect.element(page.getByText("You're Going")).toBeVisible();
			// Bob has since signed in in another tab: Alice's Remove is refused, and the page reloads.
			mocks.cancel.mockRejectedValueOnce(refusal);
			mocks.invalidateAll.mockImplementationOnce(async () => {
				signedIn.did = BOB;
				signedIn.profile = { handle: 'bob.example.com' };
				await screen.rerender({
					data: memberView({ viewerRsvpStatus: status, viewerRsvpRkey: status && '3lbob' })
				} as never);
			});
			await page.getByRole('button', { name: 'Remove' }).click();
			await expect.poll(() => mocks.invalidateAll.mock.calls.length).toBe(1);
			expect(mocks.cancel.mock.calls[0]?.[0]).toMatchObject({ viewerDid: ALICE });
			await expect.poll(() => shown()).not.toContain("You're Going");
			if (answer) {
				await expect.element(page.getByText(answer)).toBeVisible();
			} else {
				await expect
					.element(page.getByRole('button', { name: 'Going', exact: true }))
					.toBeVisible();
				expect(page.getByRole('button', { name: 'Remove' }).elements()).toHaveLength(0);
				expect(shown()).toContain('bob.example.com');
			}
		}
	);

	it('shows another event as it is, after an answer to the one before', async () => {
		const screen = await render(EventPage, { data: memberView() as never });
		await page.getByRole('button', { name: 'Going', exact: true }).click();
		await expect.element(page.getByText("You're Going")).toBeVisible();
		const brunch = memberView();
		await screen.rerender({
			data: {
				...brunch,
				rkey: '3kbrunch',
				eventData: {
					...brunch.eventData,
					name: 'Brunch',
					rkey: '3kbrunch',
					uri: brunch.eventData.uri.replace('3ksupper', '3kbrunch')
				}
			}
		} as never);
		await expect.element(page.getByRole('button', { name: 'Going', exact: true })).toBeVisible();
		expect(page.getByRole('button', { name: 'Remove' }).elements()).toHaveLength(0);
	});
});

describe("a members-only event's page, when an RSVP is refused", () => {
	const refusedWith = (message: string) => ({ status: 409, body: { message } });

	it("shows the refusal in its own words, not the view's", async () => {
		mocks.rsvp.mockRejectedValueOnce(
			refusedWith(
				'Your RSVP was saved, but another of yours could not be removed. Remove it, then RSVP again.'
			)
		);
		render(EventPage, { data: memberView() as never });
		await page.getByRole('button', { name: 'Going', exact: true }).click();
		await expect
			.element(page.getByTestId('rsvp-refusal'))
			.toMatchTextContent(/Remove it, then RSVP again\./);
		expect(shown()).not.toMatch(/Couldn.t save your RSVP/);
	});

	it('says only part was removed, until the next try', async () => {
		render(EventPage, {
			data: memberView({ viewerRsvpStatus: 'going', viewerRsvpRkey: '3lbob' }) as never
		});
		mocks.cancel.mockRejectedValueOnce(
			refusedWith('Only part of your RSVP was removed. Try again to remove the rest.')
		);
		await page.getByRole('button', { name: 'Remove' }).click();
		await expect
			.element(page.getByTestId('rsvp-refusal'))
			.toMatchTextContent(/Try again to remove the rest\./);
		expect(shown()).not.toMatch(/Couldn.t remove your RSVP/);
		await page.getByRole('button', { name: 'Remove' }).click();
		await expect.poll(() => mocks.cancel.mock.calls.length).toBe(2);
		await expect.element(page.getByTestId('rsvp-refusal')).not.toBeInTheDocument();
	});

	it('still shows the refusal once the reload finds them kept out', async () => {
		const screen = await render(EventPage, { data: memberView() as never });
		mocks.rsvp.mockRejectedValueOnce(
			refusedWith("This event isn't there for you anymore, so nothing was saved.")
		);
		mocks.invalidateAll.mockImplementationOnce(async () => {
			await screen.rerender({
				data: {
					pageTitle: 'Members-only event',
					group,
					view: 'grant',
					did: BOB,
					access: 'ask',
					spacesServer: null
				}
			} as never);
		});
		await page.getByRole('button', { name: 'Going', exact: true }).click();
		await expect
			.element(page.getByTestId('rsvp-refusal'))
			.toMatchTextContent(/This event isn't there for you anymore/);
		await expect.element(page.getByRole('button', { name: 'Allow joining groups' })).toBeVisible();
	});
});

describe("a members-only event's page, for someone kept out who has an RSVP of their own to it", () => {
	const away = (more: Record<string, unknown> = {}) =>
		({
			pageTitle: 'Members-only event',
			view: 'take-back',
			did: BOB,
			groupDid: GROUP,
			rkey: '3ksupper',
			author: GROUP,
			...more
		}) as never;

	it('says only what the not-found page says, and offers to remove their RSVP', async () => {
		// Even were it sent more, it shows none of it.
		render(EventPage, { data: away({ group, eventData: { name: 'Supper' } }) });
		await expect.element(page.getByTestId('take-back')).toBeVisible();
		await expect.element(page.getByRole('heading', { name: 'Event not found' })).toBeVisible();
		await expect.element(page.getByRole('button', { name: 'Remove your RSVP' })).toBeVisible();
		// Nothing of the event or the group.
		expect(shown()).not.toContain('Night Knitters');
		expect(shown()).not.toContain('Supper');
	});

	it("removes it through the member's own server, naming the group's own event by its group", async () => {
		render(EventPage, { data: away() });
		await page.getByRole('button', { name: 'Remove your RSVP' }).click();
		await expect.element(page.getByText('No RSVP of yours to it remains.')).toBeVisible();
		expect(mocks.cancel).toHaveBeenCalledWith({
			groupDid: GROUP,
			rkey: '3ksupper',
			viewerDid: BOB
		});
		await expect
			.element(page.getByRole('button', { name: 'Remove your RSVP' }))
			.not.toBeInTheDocument();
	});

	it('starts afresh at the next event reached without a reload', async () => {
		const view = await render(EventPage, { data: away() });
		await page.getByRole('button', { name: 'Remove your RSVP' }).click();
		await expect.element(page.getByText('No RSVP of yours to it remains.')).toBeVisible();
		await view.rerender({ data: away({ rkey: '3kother' }) });
		await expect.element(page.getByRole('button', { name: 'Remove your RSVP' })).toBeVisible();
		expect(shown()).not.toContain('No RSVP of yours to it remains.');
	});

	it("names the author of a member-posted event, and shows a refusal's own words without saying it is gone", async () => {
		mocks.cancel.mockRejectedValueOnce({ status: 409, body: { message: 'Your server said no.' } });
		render(EventPage, { data: away({ author: ALICE }) });
		await page.getByRole('button', { name: 'Remove your RSVP' }).click();
		await expect.element(page.getByRole('alert')).toHaveTextContent('Your server said no.');
		expect(mocks.cancel).toHaveBeenCalledWith({
			groupDid: GROUP,
			rkey: '3ksupper',
			author: ALICE,
			viewerDid: BOB
		});
		expect(shown()).not.toContain('No RSVP of yours to it remains.');
		await expect.element(page.getByRole('button', { name: 'Remove your RSVP' })).toBeEnabled();
	});
});
