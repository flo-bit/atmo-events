import { afterEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { eventUri, singleEvent } from '#lib/private-events/ids.js';
import { GIF, gifHostRequests } from '#lib/private-events/held-embeds.fixture.js';
import '../../../../../../app.css';
import EventPage from './+page.svelte';
import GuestsPage from './guests/+page.svelte';

// Hoisted with the mocks, which run before the rest of the file.
const { HOST, GUEST, mocks } = vi.hoisted(() => {
	const GUEST = 'did:plc:guestguestguestguestguest';
	return {
		HOST: 'did:plc:hosthosthosthosthosthost',
		GUEST,
		mocks: {
			manage: vi.fn(async () => ({
				granted: true,
				enabled: false,
				replies: [] as { key: string; name: string; status: string }[]
			})),
			remove: vi.fn(),
			add: vi.fn(),
			rsvp: vi.fn(async () => ({})),
			// Signed in as the guest unless a test signs in as the host.
			user: { isLoggedIn: true, did: GUEST, profile: { handle: 'guest.example.com' } }
		}
	};
});
// The page's writes go through SvelteKit remote functions, which a browser test has no server for.
vi.mock('#lib/private-events/private-events.remote', () => ({
	rsvpToPrivateEvent: mocks.rsvp,
	cancelPrivateRsvp: vi.fn(),
	addGuest: mocks.add,
	removeGuest: mocks.remove
}));
vi.mock('#lib/private-events/guest-responses.remote', () => ({ manageGuestReplies: mocks.manage }));
// The host's invite links are made and revoked by command too.
vi.mock('#lib/private-events/invites.remote', () => ({
	createInviteLink: vi.fn(),
	copyInviteLink: vi.fn(),
	revokeInviteLink: vi.fn()
}));
vi.mock('#lib/atproto/repo.remote.js', () => ({
	putRecord: vi.fn(),
	createRecord: vi.fn(),
	deleteRecord: vi.fn(),
	uploadBlob: vi.fn()
}));
vi.mock('#lib/atproto/auth.svelte.js', () => ({
	user: mocks.user,
	login: vi.fn(),
	logout: vi.fn(),
	signup: vi.fn(),
	authorizePreferredSocialClient: vi.fn(),
	authorizeMeetings: vi.fn()
}));

const ADDRESS = {
	$type: 'community.lexicon.location.address',
	street: '12 Secret Lane',
	locality: 'Louisville',
	country: 'US'
};

/** A guest's view of the event, as the page's load returns it. */
function guestView() {
	return {
		pageTitle: 'Dinner',
		did: GUEST,
		view: 'event',
		eventData: {
			name: 'Dinner',
			startsAt: '2030-01-01T18:00:00Z',
			createdAt: '2029-01-01T00:00:00Z',
			did: HOST,
			rkey: '3kabc',
			uri: eventUri(singleEvent(HOST, '3kabc')),
			cid: 'cid',
			locations: [ADDRESS]
		},
		description: null,
		actorDid: HOST,
		rkey: '3kabc',
		hostProfile: { did: HOST, handle: 'host.example.com' },
		attendees: { going: [], interested: [], goingCount: 0, interestedCount: 0 },
		answersUnread: false,
		viewerRsvpStatus: null,
		viewerRsvpRkey: null,
		loggedIn: true,
		guests: null
	};
}

/** What the page asks for with fetch, which is how a geocoding lookup goes. */
function watchRequests() {
	const seen: string[] = [];
	vi.stubGlobal('fetch', async (input: unknown) => {
		seen.push(String(input));
		return Response.json([]);
	});
	return () => seen;
}

/** A description with a Klipy GIF alone on its line, as the page's load parses it (parseRichText's
 *  output); a link alone on its line is the kind that shows as an embed. */
const WITH_GIF = {
	version: 1,
	markdown: true,
	children: [
		{ type: 'paragraph', children: [{ type: 'text', value: 'Bring snacks' }] },
		{
			type: 'paragraph',
			children: [{ type: 'link', url: GIF, children: [{ type: 'text', value: GIF }] }]
		}
	]
};

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	mocks.manage.mockClear();
	mocks.user.did = GUEST;
});

/** The host's view of their single event, with one guest. */
function hostView() {
	return {
		...guestView(),
		isHost: true,
		eventName: 'Dinner',
		inviteLinks: [],
		guests: [
			{
				did: GUEST,
				name: 'Guest',
				handle: 'guest.example.com',
				answer: 'going',
				answerUnread: false
			}
		],
		guestsCapped: false
	};
}

describe('a private event’s page', () => {
	it('hides replies for an unlisted event and hides management for a changed viewer', async () => {
		vi.stubEnv('VITE_GUEST_RESPONSES', '1');
		watchRequests();
		mocks.user.did = HOST;
		vi.stubEnv('VITE_PRIVATE_INVITATION_HOST', GUEST);
		const data = { ...hostView(), inviteLinks: [] };
		const view = await render(GuestsPage, { data } as never);
		await expect.element(page.getByTestId('guest-list')).toBeVisible();
		expect(mocks.manage).not.toHaveBeenCalled();
		mocks.user.did = GUEST;
		await view.rerender({ data: { ...data } } as never);
		expect(page.getByTestId('guest-list').elements()).toHaveLength(0);
		expect(mocks.manage).not.toHaveBeenCalled();
	});
	it.each([
		[false, false],
		[false, true],
		[true, false],
		[true, true]
	])(
		'keeps template selection (%s) and guest opt-in (%s) independent',
		async (customInvitation, guest) => {
			vi.stubEnv('VITE_GUEST_RESPONSES', guest ? '1' : '0');
			watchRequests();
			mocks.user.did = HOST;
			await render(GuestsPage, {
				data: { ...hostView(), customInvitation, inviteLinks: [] }
			} as never);
			const option = page.getByRole('checkbox', { name: 'Use custom invitation' });
			expect(option.elements().length).toBe(Number(customInvitation));
			const enable = page.getByRole('checkbox', { name: 'Allow RSVPs by name' });
			if (guest) await expect.element(enable).toBeVisible();
			else expect(enable.elements()).toHaveLength(0);
			expect(mocks.manage).toHaveBeenCalledTimes(Number(guest));
		}
	);
	it('opens the separate member invitation above the native content only with a valid pin', async () => {
		watchRequests();
		const data = guestView();
		const view = await render(EventPage, { data } as never);
		const link = page.getByRole('link', { name: 'Open invitation' });
		expect(link.elements()).toHaveLength(0);
		await view.rerender({
			data: {
				...data,
				customInvitation: true
			}
		} as never);
		await expect
			.element(link)
			.toHaveAttribute('href', `/p/${encodeURIComponent(HOST)}/private/3kabc/page`);
		expect(link.element().getBoundingClientRect().bottom).toBeLessThan(
			page.getByText('Dinner', { exact: true }).first().element().getBoundingClientRect().top
		);
	});
	it('shows a guest the address and looks up its place, as for any event', async () => {
		const requests = watchRequests();
		render(EventPage, { data: guestView() } as never);
		await expect.element(page.getByText('12 Secret Lane', { exact: false }).first()).toBeVisible();
		await expect
			.poll(() => requests().filter((url) => url.includes('/api/geocoding')))
			.toHaveLength(1);
	});

	it('combines accounts and same-name guests without extra links or duplicate local RSVP counts', async () => {
		watchRequests();
		const data = {
			...guestView(),
			viewerDid: GUEST,
			named: [
				{ name: 'Alex', status: 'going' },
				{ name: 'Alex', status: 'going' }
			],
			attendees: {
				going: [{ did: HOST, name: 'Alex', status: 'going', url: '/p/host' }],
				goingCount: 1,
				interested: [],
				interestedCount: 0
			}
		};
		render(EventPage, { data } as never);
		await page.getByRole('button', { name: 'Going', exact: true }).click();
		await page.getByRole('button', { name: /4 Going/i }).click();
		const dialog = page.getByRole('dialog');
		await expect.element(dialog).toBeVisible();
		expect(dialog.getByRole('listitem').elements()).toHaveLength(4);
		expect(dialog.getByRole('link').elements()).toHaveLength(2);
		expect(dialog.getByText(/Name only/).elements()).toHaveLength(0);
		expect(dialog.getByText('Alex', { exact: true }).elements()).toHaveLength(3);
		expect(dialog.getByText('Names without profiles are unverified.').elements()).toHaveLength(1);
	});

	it('omits the note for an account-only group on a mixed event', async () => {
		watchRequests();
		const data = {
			...guestView(),
			viewerDid: GUEST,
			named: [{ name: 'Alex', status: 'interested' }],
			attendees: {
				going: [{ did: HOST, name: 'Host', status: 'going' }],
				goingCount: 1,
				interested: [],
				interestedCount: 0
			}
		};
		await render(EventPage, { data } as never);
		await page.getByRole('button', { name: /1 Going/i }).click();
		const dialog = page.getByRole('dialog');
		await expect.element(dialog).toBeVisible();
		expect(dialog.getByText(/unverified/).elements()).toHaveLength(0);
	});

	it('asks a guest who answers Going to share nothing', async () => {
		watchRequests();
		render(EventPage, { data: guestView() } as never);
		await page.getByRole('button', { name: 'Going', exact: true }).click();
		await expect
			.poll(() => mocks.rsvp)
			.toHaveBeenCalledWith(
				expect.objectContaining({ host: HOST, rkey: '3kabc', status: 'going' })
			);
		await expect.element(page.getByText("You're Going", { exact: true })).toBeVisible();
		expect(page.getByText("You're going!", { exact: true }).elements()).toHaveLength(0);
	});

	it('stops asking a guest to answer once they have', async () => {
		watchRequests();
		render(EventPage, { data: guestView() } as never);
		const note = () =>
			(page.getByTestId('private-note').elements()[0]?.textContent ?? '').replace(/\s+/g, ' ');
		expect(note()).toContain('Answer to let the host know');
		await page.getByRole('button', { name: 'Going', exact: true }).click();
		await expect.poll(note).not.toContain('Answer to let the host know');
	});

	it('sends its host to the private event’s own editor, not the public one', async () => {
		watchRequests();
		mocks.user.did = HOST;
		render(EventPage, { data: guestView() } as never);
		await expect
			.element(page.getByRole('link', { name: 'Edit Event' }))
			.toHaveAttribute('href', '/p/host.example.com/private/3kabc/edit');
	});

	it('asks nothing of a GIF host when it opens, and offers to load the GIF', async () => {
		const requests = watchRequests();
		const view = guestView();
		render(EventPage, {
			data: {
				...view,
				eventData: { ...view.eventData, description: `Bring snacks\n\n${GIF}` },
				description: WITH_GIF
			}
		} as never);
		await expect.element(page.getByText('Bring snacks', { exact: false })).toBeVisible();
		await expect.element(page.getByRole('button', { name: /^Load / })).toBeVisible();
		expect(gifHostRequests(requests())).toEqual([]);
	});
});

describe('a private event’s page, for its host', () => {
	it('links to dedicated management without inline guest controls', async () => {
		watchRequests();
		mocks.user.did = HOST;
		render(EventPage, { data: hostView() } as never);
		await expect
			.element(page.getByRole('link', { name: 'Invite guests' }))
			.toHaveAttribute('href', `/p/${encodeURIComponent(HOST)}/private/3kabc/guests`);
		expect(page.getByTestId('guest-list').elements()).toHaveLength(0);
	});

	it('links only eligible hosts to the private design page', async () => {
		watchRequests();
		vi.stubEnv('VITE_EVENT_TILES', '1');
		vi.stubEnv('VITE_PRIVATE_EVENT_TILES', '1');
		vi.stubEnv('VITE_EVENT_TILE_CREATORS', HOST);
		vi.stubEnv('VITE_PRIVATE_INVITATION_HOST', HOST);
		mocks.user.did = HOST;
		const view = await render(EventPage, { data: hostView() } as never);
		const design = page.getByRole('link', { name: 'Design invitation' });
		await expect
			.element(design)
			.toHaveAttribute('href', `/p/${encodeURIComponent(HOST)}/private/3kabc/design`);
		vi.stubEnv('VITE_PRIVATE_INVITATION_HOST', GUEST);
		await view.rerender({ data: hostView() } as never);
		expect(design.elements()).toHaveLength(0);
	});

	it('offers the host an invite link, and lists the ones that exist', async () => {
		watchRequests();
		mocks.user.did = HOST;
		render(GuestsPage, {
			data: { ...hostView(), inviteLinks: [{ id: 'aaaaaaaaaaaaaaaaaaaaaa', createdAt: 1 }] }
		} as never);
		await expect
			.element(page.getByRole('button', { name: 'Copy new invitation link' }))
			.toBeVisible();
		await page.getByText(/^Manage links/).click();
		await expect.element(page.getByRole('button', { name: 'Revoke' })).toBeVisible();
	});

	it('invites an account explicitly and removes access by DID', async () => {
		watchRequests();
		mocks.user.did = HOST;
		await render(GuestsPage, { data: hostView() } as never);
		const did = 'did:plc:otherotherotherotherothe';
		await page.getByRole('combobox', { name: "Guest's handle" }).fill(did);
		expect(mocks.add).not.toHaveBeenCalled();
		await page.getByRole('button', { name: 'Invite', exact: true }).click();
		expect(mocks.add).toHaveBeenCalledWith({ rkey: '3kabc', handleOrDid: did });
		await page.getByRole('button', { name: 'Remove access' }).click();
		expect(mocks.remove).toHaveBeenCalledWith({ rkey: '3kabc', did: GUEST });
		mocks.remove.mockClear();
	});

	it('avoids a partial warning during loading and rechecks access after removal errors', async () => {
		watchRequests();
		vi.stubEnv('VITE_GUEST_RESPONSES', '1');
		vi.stubEnv('VITE_PRIVATE_INVITATION_HOST', HOST);
		mocks.user.did = HOST;
		const replies = {
			granted: true,
			enabled: true,
			replies: [{ key: 'one', name: 'Alex', status: 'going' }]
		};
		const initial = Promise.withResolvers<typeof replies>();
		mocks.manage
			.mockReturnValueOnce(initial.promise)
			.mockRejectedValueOnce({ status: 409 })
			.mockResolvedValueOnce(replies)
			.mockRejectedValueOnce({ status: 401 })
			.mockRejectedValueOnce({ status: 401 });
		await render(GuestsPage, { data: hostView() } as never);
		await expect.element(page.getByText(/Loading RSVPs/)).toBeVisible();
		expect(page.getByText(/Some guests or answers/).elements()).toHaveLength(0);
		expect(page.getByRole('heading', { name: 'Guest list', exact: true }).elements()).toHaveLength(
			1
		);
		initial.resolve(replies);
		const remove = page.getByRole('button', { name: 'Remove reply' });
		await remove.click();
		await expect.element(page.getByRole('alert')).toBeVisible();
		await expect.element(page.getByText('Alex', { exact: true })).toBeVisible();
		expect(mocks.manage).toHaveBeenLastCalledWith({ action: 'list', rkey: '3kabc' });
		await remove.click();
		await expect.element(page.getByText('Alex', { exact: true })).not.toBeInTheDocument();
		await expect.element(page.getByRole('button', { name: 'Try again' })).toBeVisible();
	});

	it('searches and filters the combined list and removes by reply key, not by name', async () => {
		watchRequests();
		vi.stubEnv('VITE_GUEST_RESPONSES', '1');
		vi.stubEnv('VITE_PRIVATE_INVITATION_HOST', HOST);
		mocks.user.did = HOST;
		mocks.manage.mockResolvedValueOnce({
			granted: true,
			enabled: true,
			replies: [
				{ key: 'one', name: 'Guest', status: 'notgoing' },
				{ key: 'two', name: 'Guest', status: 'going' }
			]
		});
		render(GuestsPage, { data: hostView() } as never);
		const row = page.getByRole('listitem');
		await expect.poll(() => row.elements()).toHaveLength(3);
		await page.getByRole('searchbox').fill('@guest.example');
		await expect.poll(() => row.elements()).toHaveLength(1);
		await expect.element(row.getByRole('link')).toBeVisible();
		await page.getByRole('searchbox').fill('guest');
		await page.getByRole('combobox', { name: 'Filter by status' }).selectOptions('notgoing');
		expect(row.elements()).toHaveLength(1);
		expect(row.getByRole('link').elements()).toHaveLength(0);
		await page.getByRole('button', { name: 'Remove reply' }).click();
		expect(mocks.manage).toHaveBeenCalledWith({ action: 'remove', rkey: '3kabc', key: 'one' });
		expect(mocks.remove).not.toHaveBeenCalled();
	});

	it('offers a guest no invite link', async () => {
		watchRequests();
		render(EventPage, { data: guestView() } as never);
		await expect.element(page.getByTestId('private-note')).toBeVisible();
		expect(page.getByRole('button', { name: /invite link/i }).elements()).toHaveLength(0);
	});

	it("names each guest on the host's list, with their avatar and handle", async () => {
		watchRequests();
		mocks.user.did = HOST;
		const OTHER = 'did:plc:otherotherotherotherother';
		const avatar = 'https://cdn.test/img/avatar/plain/other/bafkreiavatar@jpeg';
		render(GuestsPage, {
			data: {
				...hostView(),
				guests: [
					{
						did: GUEST,
						handle: 'guest.example.com',
						name: 'guest.example.com',
						answer: 'going',
						answerUnread: false
					},
					{
						did: OTHER,
						handle: 'other.example.com',
						name: 'Other Person',
						avatar,
						answer: null,
						answerUnread: false
					}
				]
			}
		} as never);
		const named = page.getByTestId('guest-list').element().querySelector(`[data-guest="${OTHER}"]`);
		await expect.poll(() => named?.textContent ?? '').toContain('Other Person');
		expect(named?.textContent).toContain('other.example.com');
		expect(named?.querySelector('img')?.getAttribute('src')).toBe(avatar);
		// The name is already beside the avatar, so the avatar isn't announced as well.
		expect(named?.querySelector('[role="img"]')?.getAttribute('aria-hidden')).toBe('true');
		// No profile: the handle once, not twice.
		const plain = page.getByTestId('guest-list').element().querySelector(`[data-guest="${GUEST}"]`);
		expect(plain?.textContent?.split('guest.example.com').length).toBe(2);
	});
});
