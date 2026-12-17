import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { navigations } from '#lib/meet/test-app.js';
import { eventUri, singleEvent } from '../ids';
import '../../../app.css';
import InvitePage from './InvitePage.svelte';

const { HOST, GUEST, mocks } = vi.hoisted(() => ({
	HOST: 'did:plc:hosthosthosthosthosthost',
	GUEST: 'did:plc:guestguestguestguestguest',
	mocks: {
		open: vi.fn(),
		respond: vi.fn(),
		answer: vi.fn(),
		showLogin: vi.fn(),
		ask: vi.fn(),
		user: {
			isLoggedIn: false,
			did: null as string | null,
			profile: null as { handle: string } | null
		}
	}
}));
vi.mock('../guest-responses.remote', () => ({ respondAsGuest: mocks.respond }));
vi.mock('../invites.remote', () => ({ openInvite: mocks.open, answerInvite: mocks.answer }));
vi.mock('#lib/atproto/repo.remote.js', () => ({
	putRecord: vi.fn(),
	createRecord: vi.fn(),
	deleteRecord: vi.fn(),
	uploadBlob: vi.fn()
}));
vi.mock('#lib/atproto/auth.svelte.js', () => ({ user: mocks.user }));
vi.mock('#lib/components/LoginModal.svelte', () => ({
	default: vi.fn(),
	atProtoLoginModalState: { show: mocks.showLogin }
}));
vi.mock('@svelte-atproto/oauth/client', () => ({ requestPermissions: mocks.ask }));

/** What a locator's first element says, with runs of white space as one; empty until it is there. */
const textOf = (locator: { elements(): Element[] }) =>
	(locator.elements()[0]?.textContent ?? '').replace(/\s+/g, ' ').trim();

const ID = 'aaaaaaaaaaaaaaaaaaaaaa';
const SECRET = 's'.repeat(43);
const HREF = '/p/host.example.com/private/3kabc';

function invited(granted: boolean | null = null) {
	return {
		state: 'event',
		eventData: {
			name: 'Secret dinner',
			startsAt: '2030-01-01T18:00:00Z',
			createdAt: '2029-01-01T00:00:00Z',
			did: HOST,
			rkey: '3kabc',
			uri: eventUri(singleEvent(HOST, '3kabc')),
			cid: 'bafyevent'
		},
		description: null,
		actorDid: HOST,
		rkey: '3kabc',
		hostProfile: { did: HOST, handle: 'host.example.com' },
		granted
	};
}

function signIn() {
	Object.assign(mocks.user, {
		isLoggedIn: true,
		did: GUEST,
		profile: { handle: 'guest.example.com' }
	});
}

const show = () => render(InvitePage, { id: ID, spacesServer: null });

/** How often the kit set out to celebrate a saved answer. Its `launchConfetti` first asks whether
 *  the person prefers reduced motion, and nothing else on this page asks that from a script; here
 *  the answer is yes, so nothing is drawn. */
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';
let celebrations = 0;
function watchCelebrations() {
	celebrations = 0;
	const real = window.matchMedia.bind(window);
	vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => {
		if (query !== REDUCED_MOTION) return real(query);
		celebrations++;
		return { ...real(query), matches: true } as MediaQueryList;
	});
}

beforeEach(() => {
	vi.resetAllMocks();
	navigations.length = 0;
	Object.assign(mocks.user, { isLoggedIn: false, did: null, profile: null });
	vi.stubGlobal('fetch', async () => Response.json([]));
	history.replaceState(null, '', `#${SECRET}`);
	sessionStorage.clear();
	mocks.open.mockResolvedValue(invited());
	watchCelebrations();
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	history.replaceState(null, '', location.pathname);
});

const status = () => page.getByRole('status');

describe('an invite link’s page', () => {
	it('posts the id and the fragment’s secret, and shows the event without a guest list', async () => {
		show();
		await expect.element(page.getByRole('heading', { name: 'Secret dinner' })).toBeVisible();
		expect(mocks.open).toHaveBeenCalledExactlyOnceWith({ id: ID, secret: SECRET });
		await expect
			.poll(() => textOf(page.getByTestId('invite-note')))
			.toContain('Private event. Answering adds you to its guest list.');
		expect(page.getByTestId('guest-list').elements()).toHaveLength(0);
		expect(document.body.textContent).not.toMatch(/\bGoing\b.*\d|Guests/);
	});

	it('asks nothing to be indexed or referred', async () => {
		show();
		await expect.element(page.getByRole('heading', { name: 'Secret dinner' })).toBeVisible();
		expect(document.head.querySelector('meta[name=robots]')?.getAttribute('content')).toBe(
			'noindex, nofollow'
		);
		expect(document.head.querySelector('meta[name=referrer]')?.getAttribute('content')).toBe(
			'no-referrer'
		);
	});

	it('offers a name alongside login, discloses declines, saves, edits and cancels without joining', async () => {
		vi.stubEnv('VITE_GUEST_RESPONSES', '1');
		mocks.open.mockResolvedValue({
			...invited(),
			guestOffer: { cid: 'bafyevent', hasReceipt: false }
		});
		mocks.respond.mockImplementation(({ reply }) => ({
			state: 'ok',
			reply: reply.action === 'save' ? { name: reply.name, status: reply.status } : null
		}));
		show();
		const button = (name: string) => page.getByRole('button', { name, exact: true });
		await expect.element(button('RSVP')).toBeVisible();
		expect(button('RSVP').elements()).toHaveLength(1);
		expect(document.body.textContent).not.toMatch(
			/Log in to RSVP|RSVP with a name|RSVP with name only/
		);
		await button('RSVP').click();
		await expect.element(button('Sign in to RSVP')).toBeVisible();
		expect(mocks.respond).not.toHaveBeenCalled();
		await button('RSVP with name only').click();
		await expect
			.element(
				page.getByText(/Space members can read your name and response, including “Not going”/)
			)
			.toBeVisible();
		await page.getByRole('textbox', { name: 'Your name' }).fill('Alex');
		await page.getByRole('radio', { name: 'Not going' }).click();
		await button('Save RSVP').click();
		await expect.element(page.getByText('RSVP saved for Alex: Not going')).toBeVisible();
		expect(mocks.respond).toHaveBeenCalledWith({
			id: ID,
			secret: SECRET,
			cid: 'bafyevent',
			reply: { action: 'save', name: 'Alex', status: 'notgoing' }
		});
		await button('Close dialog').click();
		await expect.element(button('RSVP')).toHaveFocus();
		mocks.respond.mockResolvedValueOnce({
			state: 'ok',
			reply: { name: 'Alex', status: 'notgoing' }
		});
		await button('RSVP').click();
		await button('RSVP with name only').click();
		await button('Change').click();
		expect(mocks.respond).toHaveBeenLastCalledWith({
			id: ID,
			secret: SECRET,
			cid: 'bafyevent',
			reply: { action: 'read' }
		});
		await page.getByRole('radio', { name: 'Interested' }).click();
		await button('Save RSVP').click();
		await expect.element(page.getByText('RSVP saved for Alex: Interested')).toBeVisible();
		await button('Cancel RSVP').click();
		await expect.element(page.getByText('RSVP cancelled.')).toBeVisible();
		expect(mocks.answer).not.toHaveBeenCalled();
		expect(mocks.showLogin).not.toHaveBeenCalled();
	});

	it('keeps login available when the host needs updated reply permissions', async () => {
		vi.stubEnv('VITE_GUEST_RESPONSES', '1');
		mocks.open.mockResolvedValue({
			...invited(),
			guestOffer: { cid: 'bafyevent', hasReceipt: false }
		});
		mocks.respond.mockResolvedValue({ state: 'reply-permission' });
		show();
		await page.getByRole('button', { name: 'RSVP', exact: true }).click();
		await page.getByRole('button', { name: 'RSVP with name only' }).click();
		await page.getByRole('textbox', { name: 'Your name' }).fill('Alex');
		await page.getByRole('button', { name: 'Save RSVP' }).click();
		await expect.element(page.getByText(/paused until the host updates/)).toBeVisible();
		await page.getByRole('button', { name: 'Back' }).click();
		await page.getByRole('button', { name: 'Sign in to RSVP' }).click();
		expect(mocks.showLogin).toHaveBeenCalledOnce();
		expect(mocks.answer).not.toHaveBeenCalled();
	});

	it('only reads an existing guest response after selecting the name option, including on retry', async () => {
		vi.stubEnv('VITE_GUEST_RESPONSES', '1');
		mocks.open.mockResolvedValue({
			...invited(),
			guestOffer: { cid: 'bafyevent', hasReceipt: true }
		});
		mocks.respond
			.mockResolvedValueOnce({ state: 'busy' })
			.mockResolvedValueOnce({ state: 'ok', reply: { name: 'Alex', status: 'going' } });
		show();
		const button = (name: string) => page.getByRole('button', { name, exact: true });
		await button('RSVP').click();
		expect(mocks.respond).not.toHaveBeenCalled();
		await button('RSVP with name only').click();
		await expect.element(page.getByText('Too many tries. Wait a minute.')).toBeVisible();
		await button('Try again').click();
		await expect.element(page.getByText('RSVP saved for Alex: Going')).toBeVisible();
		expect(mocks.respond).toHaveBeenCalledTimes(2);
		expect(mocks.respond).toHaveBeenLastCalledWith({
			id: ID,
			secret: SECRET,
			cid: 'bafyevent',
			reply: { action: 'read' }
		});
		expect(mocks.answer).not.toHaveBeenCalled();
	});

	function hiddenPanel(mode: string, hasReceipt: boolean) {
		vi.stubEnv('VITE_GUEST_RESPONSES', '1');
		const event = invited();
		const extra =
			mode === 'external'
				? {
						additionalData: {
							externalSource: { rsvpMode: 'external_only', url: 'https://tickets.example' }
						}
					}
				: { startsAt: '2020-01-01T00:00:00Z', endsAt: '2020-01-02T00:00:00Z' };
		mocks.open.mockResolvedValue({
			...event,
			eventData: { ...event.eventData, ...extra },
			guestOffer: { cid: 'bafyevent', hasReceipt }
		});
		show();
	}

	it.each(['external', 'past'])(
		'does not offer an internal RSVP when Kit hides its panel (%s)',
		async (mode) => {
			hiddenPanel(mode, false);
			await expect.element(page.getByRole('heading', { name: 'Secret dinner' })).toBeVisible();
			expect(page.getByRole('button', { name: 'RSVP', exact: true }).elements()).toHaveLength(0);
			expect(page.getByTestId('invite-note').elements()).toHaveLength(0);
			expect(document.body.textContent).not.toContain('RSVP with a name');
		}
	);

	it.each(['external', 'past'])(
		'keeps existing receipt management when Kit hides the panel (%s)',
		async (mode) => {
			mocks.respond
				.mockResolvedValueOnce({ state: 'ok', reply: { name: 'Alex', status: 'going' } })
				.mockResolvedValueOnce({ state: 'ok', reply: null });
			hiddenPanel(mode, true);
			const button = (name: string) => page.getByRole('button', { name, exact: true });
			await button('Manage my RSVP').click();
			await expect.element(button('Cancel RSVP')).toBeVisible();
			expect(button('Change').elements()).toHaveLength(mode === 'external' ? 0 : 1);
			await button('Cancel RSVP').click();
			await expect.element(page.getByText('RSVP cancelled.')).toBeVisible();
			expect(button('RSVP with a name').elements()).toHaveLength(0);
			expect(mocks.answer).not.toHaveBeenCalled();
		}
	);

	it('keeps the normal account-only control when guest replies are disabled', async () => {
		vi.stubEnv('VITE_GUEST_RESPONSES', '0');
		mocks.open.mockResolvedValue({
			...invited(),
			guestOffer: { cid: 'bafyevent', hasReceipt: true }
		});
		show();
		await expect.element(page.getByRole('button', { name: 'Log in to RSVP' })).toBeVisible();
		expect(page.getByRole('button', { name: 'RSVP', exact: true }).elements()).toHaveLength(0);
		expect(document.body.textContent).not.toMatch(/RSVP with a name|RSVP with name only/);
	});

	it('offers a signed-out holder the sign-in', async () => {
		show();
		await page.getByRole('button', { name: 'Log in to RSVP' }).click();
		expect(mocks.showLogin).toHaveBeenCalledOnce();
		expect(mocks.answer).not.toHaveBeenCalled();
	});

	it('sends no secret on the way back from a sign-in, when the address has no fragment', async () => {
		history.replaceState(null, '', location.pathname);
		signIn();
		mocks.open.mockResolvedValue(invited(true));
		show();
		await expect.element(page.getByRole('heading', { name: 'Secret dinner' })).toBeVisible();
		expect(mocks.open).toHaveBeenCalledExactlyOnceWith({ id: ID, secret: null });
	});

	it('answers through the link, then goes to the event’s own page', async () => {
		signIn();
		mocks.open.mockResolvedValue(invited(true));
		mocks.answer.mockResolvedValue({ state: 'answered', href: HREF });
		show();
		await page.getByRole('button', { name: 'Going', exact: true }).click();
		await expect
			.poll(() => mocks.answer)
			.toHaveBeenCalledExactlyOnceWith({
				id: ID,
				secret: SECRET,
				status: 'going',
				cid: 'bafyevent'
			});
		await expect.poll(() => navigations).toEqual([HREF]);
		// A saved answer is celebrated, which is how the test below knows what none looks like.
		await expect.poll(() => celebrations).toBe(1);
	});

	it('says plainly when they were added but the answer was not saved, and celebrates nothing', async () => {
		signIn();
		mocks.open.mockResolvedValue(invited(true));
		mocks.answer.mockResolvedValue({ state: 'not-saved', href: HREF });
		show();
		await page.getByRole('button', { name: 'Interested', exact: true }).click();
		await expect
			.poll(() => textOf(page.getByRole('alert')))
			.toContain(
				"You're on the guest list now, but your answer wasn't saved. Answer on the event's page."
			);
		await expect
			.element(page.getByRole('link', { name: 'Open the event' }))
			.toHaveAttribute('href', HREF);
		// No answer is shown as given, and they are not moved on as if it had worked.
		expect(page.getByText("You're Interested").elements()).toHaveLength(0);
		expect(navigations).toEqual([]);
		// The kit celebrates as soon as the write it asked for resolves, so the write must not.
		await new Promise((done) => setTimeout(done, 1000));
		expect(celebrations).toBe(0);
	});

	it('sends the host, and a guest who is on the list already, straight to the event', async () => {
		signIn();
		mocks.open.mockResolvedValue({ state: 'member', href: HREF });
		show();
		await expect.poll(() => navigations).toEqual([HREF]);
	});

	it('says the host must sign in again, plainly, and not that the link is bad', async () => {
		mocks.open.mockResolvedValue({ state: 'host-away' });
		show();
		await expect
			.poll(() => textOf(status()))
			.toContain('The host needs to sign in to atmo again before this link works. Let them know.');
		expect(page.getByRole('button', { name: 'Try again' }).elements()).toHaveLength(0);
		expect(document.body.textContent).not.toContain("doesn't work");
	});

	it('says the same after an answer finds the host’s session gone', async () => {
		signIn();
		mocks.open.mockResolvedValue(invited(true));
		mocks.answer.mockResolvedValue({ state: 'host-away' });
		show();
		await page.getByRole('button', { name: 'Going', exact: true }).click();
		await expect.poll(() => textOf(status())).toContain('The host needs to sign in to atmo again');
	});

	it('offers to try again for a failure that may pass, and tells no one to act', async () => {
		mocks.open.mockResolvedValue({ state: 'unavailable' });
		show();
		await expect
			.poll(() => textOf(status()))
			.toContain("This couldn't be loaded just now. Try again shortly.");
		mocks.open.mockResolvedValue(invited());
		await page.getByRole('button', { name: 'Try again' }).click();
		await expect.element(page.getByRole('heading', { name: 'Secret dinner' })).toBeVisible();
		expect(mocks.open).toHaveBeenCalledTimes(2);
	});

	it('treats a request that failed as one to try again', async () => {
		mocks.open.mockRejectedValue(new Error('offline'));
		show();
		await expect.poll(() => textOf(status())).toContain('Try again shortly.');
		await expect.element(page.getByRole('button', { name: 'Try again' })).toBeVisible();
	});

	it('keeps the event on screen when an answer fails for now, so it can be given again', async () => {
		signIn();
		mocks.open.mockResolvedValue(invited(true));
		mocks.answer.mockResolvedValue({ state: 'unavailable' });
		show();
		await page.getByRole('button', { name: 'Going', exact: true }).click();
		await expect.element(page.getByRole('alert')).toBeVisible();
		await expect.element(page.getByRole('heading', { name: 'Secret dinner' })).toBeVisible();
		expect(navigations).toEqual([]);
	});

	it('says one thing for a link that is wrong, unknown or revoked', async () => {
		mocks.open.mockResolvedValue({ state: 'invalid' });
		show();
		await expect
			.poll(() => textOf(status()))
			.toContain("This invite link doesn't work. Ask the host for a new one.");
	});

	it('asks for the link again when the address has no fragment and nothing is pending', async () => {
		history.replaceState(null, '', location.pathname);
		mocks.open.mockResolvedValue({ state: 'invalid' });
		show();
		await expect
			.poll(() => textOf(status()))
			.toContain('Open the invite link you were sent again.');
	});

	it('says when the limit is hit, and offers to try again', async () => {
		mocks.open.mockResolvedValue({ state: 'busy' });
		show();
		await expect.poll(() => textOf(status())).toContain('Too many tries.');
		await expect.element(page.getByRole('button', { name: 'Try again' })).toBeVisible();
	});

	it('says when the event is gone', async () => {
		mocks.open.mockResolvedValue({ state: 'gone' });
		show();
		await expect.poll(() => textOf(status())).toContain("This event isn't available anymore.");
		expect(page.getByRole('button', { name: 'Try again' }).elements()).toHaveLength(0);
	});

	it('asks a signed-in guest without the permission for it, in place of the answer buttons', async () => {
		signIn();
		mocks.open.mockResolvedValue(invited(false));
		show();
		await expect.element(page.getByRole('heading', { name: 'Secret dinner' })).toBeVisible();
		await expect
			.element(page.getByRole('button', { name: 'Allow atmo to open private events' }))
			.toBeVisible();
		expect(page.getByRole('button', { name: 'Going', exact: true }).elements()).toHaveLength(0);
	});

	it('asks for the permission with no one named in the address it comes back to', async () => {
		signIn();
		mocks.open.mockResolvedValue(invited(false));
		show();
		await page.getByRole('button', { name: 'Allow atmo to open private events' }).click();
		await expect.poll(() => mocks.ask).toHaveBeenCalledOnce();
		const [, options] = mocks.ask.mock.calls[0];
		expect(options).toEqual({ returnTo: location.pathname });
		expect(JSON.stringify(options)).not.toContain(GUEST);
		// That they asked is kept in the tab.
		expect(JSON.parse(sessionStorage.getItem('atmo:asked-private-events') ?? 'null')).toMatchObject(
			{
				path: location.pathname,
				did: GUEST
			}
		);
	});

	it('tells a guest whose server did not grant private events so, after they asked, once', async () => {
		signIn();
		sessionStorage.setItem(
			'atmo:asked-private-events',
			JSON.stringify({ path: location.pathname, did: GUEST, at: Date.now() })
		);
		mocks.open.mockResolvedValue(invited(false));
		show();
		await expect
			.poll(() => textOf(page.getByTestId('grant-notice')))
			.toContain("Your server didn't give atmo permission for private events.");
		expect(page.getByRole('button', { name: 'Going', exact: true }).elements()).toHaveLength(0);
		expect(sessionStorage.getItem('atmo:asked-private-events')).toBeNull();
	});

	it('offers the ask to someone else who signs in on the tab that asked', async () => {
		signIn();
		sessionStorage.setItem(
			'atmo:asked-private-events',
			JSON.stringify({ path: location.pathname, did: 'did:plc:someoneelse', at: Date.now() })
		);
		mocks.open.mockResolvedValue(invited(false));
		show();
		await expect
			.element(page.getByRole('button', { name: 'Allow atmo to open private events' }))
			.toBeVisible();
	});

	it('loads the cover image from the link’s own picture route, and from nowhere else', async () => {
		const CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
		const view = invited();
		mocks.open.mockResolvedValue({
			...view,
			eventData: {
				...view.eventData,
				media: [
					{
						role: 'thumbnail',
						alt: 'The table',
						content: { $type: 'blob', ref: { $link: CID }, mimeType: 'image/webp', size: 1234 }
					}
				]
			}
		});
		show();
		await expect.element(page.getByRole('heading', { name: 'Secret dinner' })).toBeVisible();
		const sources = () =>
			[...document.querySelectorAll('img')].map((img) => img.getAttribute('src') ?? '');
		await expect.poll(sources).toContain(`/invite/${ID}/picture/${CID}`);
		// Not the route for people on the list, not a public CDN, and never the secret.
		for (const src of sources().filter((one) => one.includes(CID))) {
			expect(src).toBe(`/invite/${ID}/picture/${CID}`);
		}
		expect(document.body.innerHTML).not.toContain(SECRET);
	});

	it('writes the event’s own page into the calendar file, never the link', async () => {
		// The address goes nowhere on the page: only into the file the button makes.
		const files: Blob[] = [];
		const made = vi.spyOn(URL, 'createObjectURL').mockImplementation((file) => {
			files.push(file as Blob);
			return 'blob:calendar';
		});
		const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
		try {
			show();
			await page.getByRole('button', { name: 'Add to Calendar' }).click();
			await expect.poll(() => files).toHaveLength(1);
			const calendar = (await files[0].text()).replace(/\r?\n[ \t]/g, '');
			expect(calendar).toContain('Secret dinner');
			// The test's `page.url` is at atmo.rsvp (the $app/state fixture).
			expect(calendar).toContain(`URL:https://atmo.rsvp${HREF}`);
			expect(calendar).not.toContain('/invite/');
			expect(calendar).not.toContain(ID);
			expect(calendar).not.toContain(SECRET);
		} finally {
			made.mockRestore();
			clicked.mockRestore();
		}
	});
});
