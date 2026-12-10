import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { error } from '@sveltejs/kit';
import '../../../../app.css';

const mocks = vi.hoisted(() => ({
	unlinkGroupSession: vi.fn(),
	roleDropShown: vi.fn(),
	turnOnMembersOnlyEvents: vi.fn()
}));
const member = vi.hoisted(() => ({
	joinGroup: vi.fn(),
	cancelJoin: vi.fn(),
	leave: vi.fn(),
	confirmMember: vi.fn()
}));
const oauth = vi.hoisted(() => ({ requestPermissions: vi.fn() }));
// The page's writes and its event list's paging go through SvelteKit remote functions, which a
// browser test has no server for.
vi.mock('#lib/groups/group.remote.js', () => mocks);
vi.mock('#lib/groups/members.remote.js', () => member);
vi.mock('@svelte-atproto/oauth/client', () => oauth);
const loginModal = vi.hoisted(() => ({ show: vi.fn() }));
vi.mock('#lib/components/LoginModal.svelte', () => ({ atProtoLoginModalState: loginModal }));
vi.mock('#lib/contrail/events.remote.js', () => ({ loadMoreEvents: vi.fn() }));

import { navigations } from '../../../../lib/meet/test-app';
import { GUEST_SCOPE } from '#lib/private-events/scopes.js';
import GroupPage from './+page.svelte';
import { JOIN_SCOPES } from '#lib/groups/scopes.js';

const GROUP = 'did:plc:group';

const EVENT = {
	uri: `at://${GROUP}/community.lexicon.calendar.event/e1`,
	did: GROUP,
	rkey: 'e1',
	name: 'Night ride',
	startsAt: '2099-01-01T18:00:00Z',
	createdAt: '2029-01-01T00:00:00Z'
};

/** The events part of the page's data, as its load returns it. */
const events = (upcomingEvents: (typeof EVENT)[] = []) => ({
	ongoingEvents: [],
	ongoingTotal: 0,
	ongoingTotalIsFloor: false,
	upcomingEvents,
	hasMoreUpcoming: false,
	pastEvents: [],
	hasMorePast: false,
	eventsCreated: null
});

/** The page for someone who linked the group, as its load returns it; `can` is what the session's
 *  granted scope allows. */
function linkedPage(
	linked: {
		public: boolean;
		listed: boolean;
	},
	can = { post: true },
	upcoming: (typeof EVENT)[] = []
) {
	return {
		pageTitle: 'Knitters',
		pageDescription: 'Events from Knitters.',
		group: {
			did: GROUP,
			handle: 'knit.example',
			name: 'Knitters',
			description: null,
			website: null,
			home: 'https://knit.example/',
			hostSite: { url: 'https://host.example/', name: 'host.example' },
			canAct: true,
			linked: {
				meta: { profile: { name: 'Knitters', description: null }, public: linked.public },
				listed: linked.listed,
				can
			},
			relink: false,
			moved: false,
			hasLink: true
		},
		...events(upcoming),
		signedIn: true,
		notice: null
	};
}

/** The pop-up that holds running the group, for someone who linked it. */
const manage = () => page.getByRole('dialog', { name: 'Posting tools for Knitters' });
const manageButton = () => page.getByRole('button', { name: 'Posting tools', exact: true });
async function openManage() {
	await manageButton().click();
	await expect.element(manage()).toBeVisible();
}
const shown = () => (document.body.textContent ?? '').replace(/\s+/g, ' ');

beforeEach(() => mocks.roleDropShown.mockResolvedValue({ ok: true }));
afterEach(() => vi.resetAllMocks());

describe("what a link's granted scope offers", () => {
	it('offers posting and editing to a session that may', async () => {
		render(GroupPage, {
			data: linkedPage({ public: true, listed: false }, undefined, [EVENT]) as never
		});
		await expect.element(page.getByRole('link', { name: 'Post an event' })).toBeVisible();
		// One Edit, on the event's own card: no second list of the events.
		await expect
			.element(page.getByTestId('event').getByRole('link', { name: 'Edit' }))
			.toHaveAttribute('href', `/groups/${encodeURIComponent(GROUP)}/events/e1/edit`);
		expect(page.getByRole('link', { name: 'Edit' }).elements()).toHaveLength(1);
		await expect.element(manageButton()).toBeVisible();
		// The group's own address only repeats its handle for someone who linked it.
		expect(page.getByRole('link', { name: /^Group home/ }).elements()).toHaveLength(0);
	});
});

describe('a link whose group host could not be reached', () => {
	it('shows the page as a visitor sees it, says why, and still unlinks', async () => {
		const data = linkedPage({ public: true, listed: true });
		render(GroupPage, {
			data: { ...data, group: { ...data.group, linked: null, unreachable: true } } as never
		});
		await expect.poll(shown).toContain("The group host couldn't be reached just now");
		expect(page.getByRole('button', { name: 'Link it' }).elements()).toHaveLength(0);
		expect(manageButton().elements()).toHaveLength(0);
		expect(
			page.getByRole('button', { name: 'Stop posting for this group' }).elements()
		).toHaveLength(1);
		expect(page.getByRole('link', { name: 'Post an event' }).elements()).toHaveLength(0);
	});
});

describe('a link kept while the group host will not show the group', () => {
	it('offers only to stop posting, not to approve posting again', async () => {
		// A member, who would otherwise be offered posting at the foot.
		const data = personPage({ joinPolicy: 'open' }, true);
		render(GroupPage, {
			data: { ...data, group: { ...data.group, hasLink: true, hidden: true } } as never
		});
		await expect
			.element(page.getByRole('button', { name: 'Stop posting for this group' }))
			.toBeVisible();
		expect(page.getByRole('button', { name: 'Approve posting' }).elements()).toHaveLength(0);
		expect(page.getByRole('button', { name: 'Approve again' }).elements()).toHaveLength(0);
		expect(shown()).not.toContain('Do you post events for this group?');
		expect(shown()).not.toContain('Why you approve this');
	});
});

describe('a link dropped earlier for the role', () => {
	it('says once that their link was dropped for their role, then tells the server it was shown', async () => {
		// Whether they are a member is unknown: that takes their own "Allow joining groups".
		const data = personPage(null, null, 'ask');
		const notice =
			"Your role in this group doesn't include posting events. An admin can change that at the group host; then try again here.";
		render(GroupPage, {
			data: {
				...data,
				notice,
				noPosting: true,
				group: { ...data.group, roleRefused: true }
			} as never
		});
		await expect.element(page.getByRole('status').filter({ hasText: notice })).toBeVisible();
		// Told their role doesn't include posting, they are offered it afresh, at the foot.
		const offer = page.getByRole('button', { name: 'Approve posting' });
		await expect.element(offer).toBeVisible();
		const header = page.getByRole('region', { name: 'Group', exact: true }).element();
		expect(header.contains(offer.element())).toBe(false);
		await expect.poll(() => mocks.roleDropShown.mock.calls).toEqual([[{ groupDid: GROUP }]]);
		expect(page.getByRole('status').elements()).toHaveLength(1);
	});
});

describe('unlinking', () => {
	const asking = () => page.getByRole('dialog', { name: 'Stop posting for Knitters?' });
	const SAYS =
		"This ends only your own approval, so atmo stops posting as this group for you. The group, its events, its members and other people's approvals stay as they are. You can approve posting again from this page.";

	it('asks first from Posting tools, saying what it ends and what it leaves, and keeps the link on Keep posting', async () => {
		render(GroupPage, { data: linkedPage({ public: true, listed: true }) as never });
		await openManage();
		await manage().getByRole('button', { name: 'Stop posting for this group' }).click();
		await expect.element(asking()).toBeVisible();
		expect(asking().element().textContent?.replace(/\s+/g, ' ')).toContain(SAYS);
		expect(mocks.unlinkGroupSession).not.toHaveBeenCalled();

		await asking().getByRole('button', { name: 'Keep posting' }).click();
		await expect.element(manage()).toBeVisible();
		expect(mocks.unlinkGroupSession).not.toHaveBeenCalled();
	});

	it('unlinks once confirmed', async () => {
		render(GroupPage, { data: linkedPage({ public: true, listed: true }) as never });
		await openManage();
		await manage().getByRole('button', { name: 'Stop posting for this group' }).click();
		await asking().getByRole('button', { name: 'Stop posting' }).click();
		await expect.poll(() => mocks.unlinkGroupSession.mock.calls).toEqual([[{ groupDid: GROUP }]]);
	});

	it('says to try again when it did not work, and keeps the link', async () => {
		mocks.unlinkGroupSession.mockRejectedValue(new Error('offline'));
		render(GroupPage, { data: linkedPage({ public: true, listed: true }) as never });
		await openManage();
		await manage().getByRole('button', { name: 'Stop posting for this group' }).click();
		await asking().getByRole('button', { name: 'Stop posting' }).click();
		await expect
			.element(page.getByRole('alert'))
			.toHaveTextContent('That did not work. Try again shortly.');
		await expect.element(manageButton()).toBeVisible();
	});

	it('asks first for a link that can only be unlinked, too', async () => {
		const data = linkedPage({ public: true, listed: true });
		render(GroupPage, {
			data: { ...data, group: { ...data.group, linked: null, unreachable: true } } as never
		});
		await page.getByRole('button', { name: 'Stop posting for this group' }).click();
		await expect.element(asking()).toBeVisible();
		expect(mocks.unlinkGroupSession).not.toHaveBeenCalled();
	});
});

/** The page for a signed-in person who has not linked the group, as its load returns it. */
function personPage(
	personal: { joinPolicy: string; public?: boolean } | null,
	isMember: boolean | null,
	access: 'ask' | 'refused' | null = null
) {
	return {
		pageTitle: 'Knitters',
		pageDescription: 'Events from Knitters.',
		group: {
			did: GROUP,
			handle: 'knit.example',
			name: 'Knitters',
			description: null,
			website: null,
			home: 'https://knit.example/',
			hostSite: { url: 'https://host.example/', name: 'host.example' },
			canAct: true,
			linked: null,
			relink: false,
			moved: false,
			hasLink: false,
			personal: personal && {
				profile: { name: 'Knitters', description: null },
				public: personal.public ?? true,
				joinPolicy: personal.joinPolicy
			},
			member: isMember,
			askAccess: access !== null
		},
		...events(),
		signedIn: true,
		you: 'did:plc:alice',
		access,
		spacesServer:
			access === 'refused' ? { url: 'https://spaces.example/', host: 'spaces.example' } : null,
		notice: null
	};
}

describe('posting for the group, offered to its members', () => {
	const offer = () => page.getByRole('button', { name: 'Approve posting' });
	const WHY =
		"You approve once at host.example, as the group. After that, atmo posts, edits and deletes this group's public events for you, as far as your role in the group allows. Joining, seeing the group or going to its events never needs this.";

	it('offers a member who has not approved atmo one quiet line, worded as posting, that goes to the group host and on to the form', async () => {
		render(GroupPage, { data: personPage({ joinPolicy: 'open' }, true) as never });
		await expect.element(offer()).toBeVisible();
		expect(shown()).toContain('Do you post events for this group?');
		const form = offer().element().closest('form');
		expect(form?.getAttribute('action')).toBe('/oauth/group/link');
		expect(form?.getAttribute('method')).toBe('POST');
		const sent = new FormData(form as HTMLFormElement);
		expect(sent.get('group')).toBe(GROUP);
		expect(sent.get('then')).toBe('post');
		// At the foot of the page, not in the header beside Member.
		const header = page.getByRole('region', { name: 'Group', exact: true }).element();
		expect(header.contains(offer().element())).toBe(false);
		// Why, folded in place until asked for.
		const why = page.getByText('Why you approve this at host.example');
		await expect.element(why).toBeVisible();
		await expect.element(page.getByText(WHY)).not.toBeVisible();
		await why.click();
		await expect.element(page.getByText(WHY)).toBeVisible();
	});

	it('leaves a member whose approval could not post as a plain member, told what to do next', async () => {
		const NO_POSTING =
			"Your role in this group doesn't include posting events. An admin can change that at the group host; then try again here.";
		render(GroupPage, {
			data: { ...personPage({ joinPolicy: 'open' }, true), notice: NO_POSTING } as never
		});
		await expect.element(page.getByRole('status').filter({ hasText: NO_POSTING })).toBeVisible();
		expect(manageButton().elements()).toHaveLength(0);
		expect(page.getByRole('link', { name: 'Post an event' }).elements()).toHaveLength(0);
		await expect.element(offer()).toBeVisible();
	});

	it('offers posting afresh, and nothing to unlink, to someone whose link was dropped for their role', async () => {
		// Whether they are a member is unknown: that takes their own "Allow joining groups".
		const data = personPage(null, null, 'ask');
		const notice =
			"Your role in this group doesn't include posting events. An admin can change that at the group host; then try again here.";
		render(GroupPage, {
			data: {
				...data,
				notice,
				noPosting: true,
				group: { ...data.group, hasLink: false, roleRefused: true }
			} as never
		});
		await expect.element(page.getByRole('status').filter({ hasText: notice })).toBeVisible();
		await expect.element(offer()).toBeVisible();
		expect(shown()).toContain('Do you post events for this group?');
		expect(shown()).not.toContain('You can no longer post as');
		expect(page.getByRole('button', { name: /stop posting/i }).elements()).toHaveLength(0);
	});

	const offersNothing = () => {
		expect(offer().elements()).toHaveLength(0);
		expect(shown()).not.toContain('post events for this group');
		expect(page.getByRole('button', { name: /stop posting/i }).elements()).toHaveLength(0);
	};

	it('offers nothing about posting to a signed-in person who is not a member', async () => {
		render(GroupPage, { data: personPage({ joinPolicy: 'open' }, false) as never });
		await expect.element(page.getByRole('button', { name: 'Join' })).toBeVisible();
		offersNothing();
	});

	it("offers nothing about posting to one whose own sign-in can't show their membership yet", async () => {
		render(GroupPage, { data: personPage(null, null, 'ask') as never });
		await expect.element(page.getByRole('button', { name: 'Join this group' })).toBeVisible();
		offersNothing();
	});

	it('offers nothing about posting to one whose membership is unknown, back with any other notice', async () => {
		const notice = "Posting for this group wasn't approved at the group host, so nothing changed.";
		render(GroupPage, { data: { ...personPage(null, null, 'ask'), notice } as never });
		await expect.element(page.getByRole('status').filter({ hasText: notice })).toBeVisible();
		offersNothing();
	});

	it('offers nothing about posting to a visitor who is not signed in', async () => {
		const data = personPage(null, null);
		render(GroupPage, {
			data: {
				...data,
				signedIn: false,
				you: null,
				group: { ...data.group, askAccess: false }
			} as never
		});
		await expect.element(page.getByRole('button', { name: 'Sign in to join' })).toBeVisible();
		offersNothing();
	});

	it('asks to approve again, worded as posting, when an approval stopped working', async () => {
		const data = personPage({ joinPolicy: 'open' }, true);
		render(GroupPage, {
			data: { ...data, group: { ...data.group, relink: true, hasLink: true } } as never
		});
		await expect.poll(shown).toContain('Posting for this group stopped working at host.example.');
		const again = page.getByRole('button', { name: 'Approve again' });
		const form = again.element().closest('form');
		expect(form?.getAttribute('action')).toBe('/oauth/group/link');
		expect(new FormData(form as HTMLFormElement).get('then')).toBe('post');
		expect(offer().elements()).toHaveLength(0);
		expect(
			page.getByRole('button', { name: 'Stop posting for this group' }).elements()
		).toHaveLength(1);
	});

	it('asks to approve again at a group host other than the one the site names', async () => {
		const data = personPage(null, null);
		const group = {
			...data.group,
			hostSite: { url: 'https://other.example/', name: 'other.example' },
			canAct: true,
			relink: true,
			hasLink: true
		};
		render(GroupPage, { data: { ...data, group } as never });
		await expect.poll(shown).toContain('Posting for this group stopped working at other.example.');
		await expect.element(page.getByRole('button', { name: 'Approve again' })).toBeVisible();
		expect(page.getByRole('button', { name: /join/i }).elements()).toHaveLength(0);
	});

	it('says a group moved to another host, and offers to approve again there', async () => {
		const data = personPage({ joinPolicy: 'open' }, true);
		const group = {
			...data.group,
			hostSite: { url: 'https://new-host.example/', name: 'new-host.example' },
			hasLink: true,
			moved: true
		};
		render(GroupPage, { data: { ...data, group } as never });
		await expect
			.poll(shown)
			.toContain('This group has moved to new-host.example, so posting for it stopped working.');
		const again = page.getByRole('button', { name: 'Approve again at new-host.example' });
		const form = again.element().closest('form');
		expect(form?.getAttribute('action')).toBe('/oauth/group/link');
		const sent = new FormData(form as HTMLFormElement);
		expect(sent.get('group')).toBe(GROUP);
		expect(sent.get('then')).toBe('post');
		expect(offer().elements()).toHaveLength(0);
		expect(shown()).not.toContain('Why you approve this');
		expect(
			page.getByRole('button', { name: 'Stop posting for this group' }).elements()
		).toHaveLength(1);
	});
});

describe("a person's own membership", () => {
	const header = () => page.getByRole('region', { name: 'Group', exact: true });
	const leaving = () => page.getByRole('dialog', { name: 'Leave Knitters?' });

	beforeEach(() => {
		navigations.length = 0;
	});

	it('offers a visitor who is not signed in only "Sign in to join", and the header\'s links', async () => {
		const data = personPage(null, null);
		render(GroupPage, {
			data: {
				...data,
				signedIn: false,
				you: null,
				group: { ...data.group, askAccess: false }
			} as never
		});
		await expect
			.element(header().getByRole('link', { name: 'Group home: knit.example' }))
			.toBeVisible();
		expect(page.getByRole('region', { name: 'Membership' }).elements()).toHaveLength(0);
		expect(page.getByRole('button', { name: /join/i }).elements()).toHaveLength(1);
		await expect.element(page.getByRole('button', { name: 'Sign in to join' })).toBeVisible();
	});

	it('offers no join at a group host this site does not act at', async () => {
		const data = personPage(null, null);
		render(GroupPage, {
			data: {
				...data,
				signedIn: false,
				you: null,
				group: { ...data.group, askAccess: false, canAct: false }
			} as never
		});
		await expect
			.element(header().getByRole('link', { name: 'Group home: knit.example' }))
			.toBeVisible();
		expect(page.getByRole('button', { name: /join/i }).elements()).toHaveLength(0);
	});

	it('joins an open group at once', async () => {
		member.joinGroup.mockResolvedValue({ outcome: 'joined' });
		const { rerender } = await render(GroupPage, {
			data: personPage({ joinPolicy: 'open' }, false) as never
		});
		expect(shown()).not.toContain("You're a member of this group now.");
		await page.getByRole('button', { name: 'Join' }).click();
		await expect.poll(() => member.joinGroup).toHaveBeenCalledWith({ groupDid: GROUP });
		await expect
			.element(page.getByRole('status').filter({ hasText: "You're a member of this group now." }))
			.toBeVisible();
		// Once found a member, the page says it once.
		await rerender({ data: personPage({ joinPolicy: 'open' }, true) as never });
		await expect.element(page.getByRole('button', { name: 'Your membership' })).toBeVisible();
		expect(shown()).toContain("You're a member of this group now.");
		expect(shown()).not.toContain("You're a member.");
	});

	it("says they're a member, and only once when the admins let them in", async () => {
		const data = personPage({ joinPolicy: 'approval' }, true);
		const { rerender } = await render(GroupPage, { data: data as never });
		await expect
			.element(page.getByRole('region', { name: 'Membership' }))
			.toHaveTextContent("You're a member.");
		await rerender({ data: { ...data, group: { ...data.group, admitted: true } } as never });
		await expect.poll(shown).toContain("The group's admins let you in, so you're a member now.");
		expect(shown()).not.toContain("You're a member.");
	});

	it('says a request made here was let in, on the load that found them a member', async () => {
		const data = personPage({ joinPolicy: 'approval' }, true);
		const { rerender } = await render(GroupPage, {
			data: { ...data, group: { ...data.group, admitted: true } } as never
		});
		await expect
			.element(page.getByRole('region', { name: 'Membership' }))
			.toHaveTextContent("The group's admins let you in, so you're a member now.");
		await rerender({ data: { ...data, group: { ...data.group, admitted: false } } as never });
		await expect.poll(shown).not.toContain('let you in');
	});

	it('asks to join with a message, says the request waits, and cancels it', async () => {
		member.joinGroup.mockResolvedValue({ outcome: 'pending' });
		member.cancelJoin.mockResolvedValue({ ok: true, outcome: 'cancelled' });
		render(GroupPage, { data: personPage({ joinPolicy: 'approval' }, false) as never });
		await page.getByLabelText("A message for the group's admins (optional)").fill('I knit.');
		await page.getByRole('button', { name: 'Ask to join' }).click();
		await expect
			.element(page.getByText("Request sent. The group's admins will decide."))
			.toBeVisible();
		expect(member.joinGroup).toHaveBeenCalledWith({ groupDid: GROUP, message: 'I knit.' });
		await page.getByRole('button', { name: 'Cancel request' }).click();
		await expect.poll(() => member.cancelJoin).toHaveBeenCalledWith({ groupDid: GROUP });
		await expect.element(page.getByRole('button', { name: 'Ask to join' })).toBeVisible();
	});

	it('says so when the request they cancel had been admitted meanwhile', async () => {
		member.joinGroup.mockResolvedValue({ outcome: 'pending' });
		member.cancelJoin.mockResolvedValue({ ok: true, outcome: 'admitted' });
		render(GroupPage, { data: personPage({ joinPolicy: 'approval' }, false) as never });
		await page.getByRole('button', { name: 'Ask to join' }).click();
		await page.getByRole('button', { name: 'Cancel request' }).click();
		await expect.poll(shown).toContain("The group's admins had already let you in");
	});

	it('shows a request made here as waiting after a reload, with no second ask', async () => {
		const data = personPage({ joinPolicy: 'approval' }, false);
		render(GroupPage, { data: { ...data, group: { ...data.group, requested: true } } as never });
		await expect
			.element(page.getByText("Request sent. The group's admins will decide."))
			.toBeVisible();
		expect(page.getByRole('button', { name: 'Ask to join' }).elements()).toHaveLength(0);
	});

	it('says a request made here is no longer waiting, and offers Ask to join again', async () => {
		const data = personPage({ joinPolicy: 'approval' }, false);
		render(GroupPage, {
			data: { ...data, group: { ...data.group, requested: false, requestGone: true } } as never
		});
		await expect
			.poll(shown)
			.toContain(
				"Your request to join is no longer waiting: the group's admins turned it down, or it was withdrawn elsewhere."
			);
		await expect.element(page.getByRole('button', { name: 'Ask to join' })).toBeVisible();
		expect(shown()).not.toContain('Request sent.');
	});

	it("offers no join, and says why, when it couldn't tell whether they are a member", async () => {
		render(GroupPage, { data: personPage({ joinPolicy: 'open' }, null) as never });
		await expect.poll(shown).toContain("Whether you're a member of this group couldn't be checked");
		expect(page.getByRole('button', { name: /join/i }).elements()).toHaveLength(0);
		expect(page.getByRole('button', { name: 'Your membership' }).elements()).toHaveLength(0);
		expect(page.getByRole('button', { name: 'Leave group' }).elements()).toHaveLength(0);
	});

	it("offers no join, and says why, when the group couldn't be read for them", async () => {
		const data = personPage(null, null);
		render(GroupPage, { data: { ...data, group: { ...data.group, unchecked: true } } as never });
		await expect
			.element(page.getByRole('region', { name: 'Membership' }))
			.toHaveTextContent(
				"Whether you're a member of this group couldn't be checked just now. Try again shortly."
			);
		expect(page.getByRole('button', { name: /join/i }).elements()).toHaveLength(0);
		expect(page.getByRole('button', { name: 'Your membership' }).elements()).toHaveLength(0);
		expect(page.getByRole('button', { name: 'Approve posting' }).elements()).toHaveLength(0);
	});

	it("carries a request sent, and a message typed, to no other group's page", async () => {
		member.joinGroup.mockResolvedValue({ outcome: 'pending' });
		const knitters = personPage({ joinPolicy: 'approval' }, false);
		const { rerender } = await render(GroupPage, { data: knitters as never });
		const box = page.getByLabelText("A message for the group's admins (optional)");
		await box.fill('I knit.');
		await page.getByRole('button', { name: 'Ask to join' }).click();
		await expect
			.element(page.getByText("Request sent. The group's admins will decide."))
			.toBeVisible();

		const other = { ...knitters, group: { ...knitters.group, did: 'did:plc:other', name: 'Purl' } };
		await rerender({ data: other as never });
		await expect.element(page.getByRole('button', { name: 'Ask to join' })).toBeVisible();
		expect(shown()).not.toContain('Request sent.');
		await expect.element(box).toHaveValue('');

		// Back on the first group's page, its request still shows until the page loads again.
		await rerender({ data: knitters as never });
		await expect
			.element(page.getByText("Request sent. The group's admins will decide."))
			.toBeVisible();
	});

	it('says a group takes members by invitation only, and joins one who was invited, with no message', async () => {
		member.joinGroup.mockResolvedValue({ outcome: 'joined' });
		render(GroupPage, { data: personPage({ joinPolicy: 'invite' }, false) as never });
		await expect.poll(shown).toContain('This group takes members by invitation only.');
		expect(page.getByRole('button', { name: /join/i }).elements()).toHaveLength(1);
		expect(
			page.getByLabelText("A message for the group's admins (optional)").elements()
		).toHaveLength(0);
		await page.getByRole('button', { name: "Join if you've been invited" }).click();
		await expect.poll(() => member.joinGroup).toHaveBeenCalledWith({ groupDid: GROUP });
		expect(member.joinGroup).toHaveBeenCalledOnce();
	});

	it("shows a private group's member they are one, and says why the last admin can't leave", async () => {
		const message =
			"You're the group's only admin, so you can't leave it. Make someone else an admin first.";
		member.leave.mockImplementation(async () => error(409, message));
		render(GroupPage, {
			data: personPage({ joinPolicy: 'approval', public: false }, true) as never
		});
		await expect.poll(shown).toContain('Private');
		// Leaving is in a small menu under the Member badge, and asks first.
		await page.getByRole('button', { name: 'Your membership' }).click();
		await page.getByRole('button', { name: 'Leave group' }).click();
		await leaving().getByRole('button', { name: 'Leave group' }).click();
		await expect.element(page.getByRole('alert')).toHaveTextContent(message);
		expect(navigations).toEqual([]);
	});

	it("says they left the group, and not on another group's page", async () => {
		member.leave.mockResolvedValue({ ok: true });
		const knitters = personPage({ joinPolicy: 'open' }, true);
		const { rerender } = await render(GroupPage, { data: knitters as never });
		await page.getByRole('button', { name: 'Your membership' }).click();
		await page.getByRole('button', { name: 'Leave group' }).click();
		await leaving().getByRole('button', { name: 'Leave group' }).click();
		await expect.poll(() => member.leave).toHaveBeenCalledWith({ groupDid: GROUP });
		await expect
			.element(page.getByRole('status').filter({ hasText: 'You left the group.' }))
			.toBeVisible();
		expect(navigations).toEqual([]);

		const other = { ...knitters, group: { ...knitters.group, did: 'did:plc:other', name: 'Purl' } };
		await rerender({ data: other as never });
		await expect.poll(shown).not.toContain('You left the group.');
	});

	it('asks before leaving, saying they can join again, and keeps the membership on Keep my membership', async () => {
		render(GroupPage, { data: personPage({ joinPolicy: 'open' }, true) as never });
		await page.getByRole('button', { name: 'Your membership' }).click();
		await page.getByRole('button', { name: 'Leave group' }).click();
		await expect.element(leaving()).toBeVisible();
		expect(leaving().element().textContent?.replace(/\s+/g, ' ')).toContain(
			'You can join again from this page.'
		);
		expect(member.leave).not.toHaveBeenCalled();

		await leaving().getByRole('button', { name: 'Keep my membership' }).click();
		await expect.element(page.getByRole('button', { name: 'Leave group' })).toBeVisible();
		expect(leaving().elements()).toHaveLength(0);
		expect(member.leave).not.toHaveBeenCalled();
	});

	it.each([
		['whose admins decide', { joinPolicy: 'approval' }],
		['by invitation only', { joinPolicy: 'invite' }],
		['private, open to all', { joinPolicy: 'open', public: false }]
	])('says the admins may not let them back in, for a group %s', async (_what, personal) => {
		render(GroupPage, { data: personPage(personal, true) as never });
		await page.getByRole('button', { name: 'Your membership' }).click();
		await page.getByRole('button', { name: 'Leave group' }).click();
		await expect.element(leaving()).toBeVisible();
		expect(leaving().element().textContent).toContain(
			"The group's admins may not let you back in."
		);
		expect(shown()).not.toContain('You can join again');
	});

	it('goes to the Groups list, saying they left, after leaving a private group', async () => {
		member.leave.mockResolvedValue({ ok: true });
		render(GroupPage, { data: personPage({ joinPolicy: 'open', public: false }, true) as never });
		await page.getByRole('button', { name: 'Your membership' }).click();
		await page.getByRole('button', { name: 'Leave group' }).click();
		await leaving().getByRole('button', { name: 'Leave group' }).click();
		await expect.poll(() => navigations).toEqual(['/groups?left']);
		expect(member.leave).toHaveBeenCalledWith({ groupDid: GROUP });
	});

	it('offers a member whose account does not show it to save it there, beside saying so', async () => {
		member.confirmMember.mockResolvedValue({ ok: true });
		const data = personPage({ joinPolicy: 'approval' }, true);
		render(GroupPage, { data: { ...data, group: { ...data.group, confirmed: false } } as never });
		const membership = page.getByRole('region', { name: 'Membership' });
		await expect
			.element(membership)
			.toHaveTextContent(
				"You're a member. Your account doesn't show your membership yet: Save to my account"
			);
		await membership.getByRole('button', { name: 'Save to my account' }).click();
		await expect.poll(() => member.confirmMember).toHaveBeenCalledWith({ groupDid: GROUP });
	});

	it.each([null])(
		'offers nothing to save to a member who has, or one it could not tell of (%s)',
		async (confirmed) => {
			const data = personPage({ joinPolicy: 'approval' }, true);
			render(GroupPage, { data: { ...data, group: { ...data.group, confirmed } } as never });
			await page.getByRole('button', { name: 'Your membership' }).click();
			await expect.element(page.getByRole('button', { name: 'Leave group' })).toBeVisible();
			expect(page.getByRole('button', { name: 'Save to my account' }).elements()).toHaveLength(0);
			expect(shown()).not.toContain("doesn't show");
		}
	);

	it('asks for the group permissions, and says why when their server said no', async () => {
		render(GroupPage, { data: personPage(null, null, 'ask') as never });
		await page.getByRole('button', { name: 'Join this group' }).click();
		await expect
			.poll(() => oauth.requestPermissions.mock.calls[0]?.[0])
			.toEqual([
				'include:org.atgrp.authParticipate',
				'rpc:org.atgrp.internal.getActorGroups?aud=*',
				'rpc:org.atgrp.internal.getJoinRequest?aud=*',
				'space:org.atgrp.members?authority=*&action=read_self',
				GUEST_SCOPE
			]);
	});

	it('points someone whose server has no spaces at the spaces server', async () => {
		render(GroupPage, { data: personPage(null, null, 'refused') as never });
		await expect.poll(shown).toContain('it takes spaces support');
		expect(page.getByRole('button', { name: /join/i }).elements()).toHaveLength(0);
		await expect
			.element(page.getByRole('link', { name: 'spaces.example' }))
			.toHaveAttribute('href', 'https://spaces.example/');
	});
});

describe('Join and Ask to join, offered to everyone', () => {
	const KEY = 'atmo:group-join';
	/** The page for someone who cannot read the group: signed out, or without the permissions.
	 *  Nothing on it says how the group takes members. */
	function outsidePage(signedIn: boolean) {
		const data = personPage(null, null, signedIn ? 'ask' : null);
		return {
			...data,
			signedIn,
			you: signedIn ? data.you : null,
			group: { ...data.group, askAccess: signedIn }
		};
	}
	const kept = () => JSON.parse(sessionStorage.getItem(KEY) ?? 'null');

	afterEach(() => sessionStorage.clear());

	it('offers a signed-out visitor "Sign in to join", and keeps the press for after', async () => {
		render(GroupPage, { data: outsidePage(false) as never });
		await page.getByRole('button', { name: 'Sign in to join' }).click();
		expect(kept()).toMatchObject({ group: GROUP, policy: null });
		// The group permissions are asked in that same sign-in.
		expect(loginModal.show).toHaveBeenCalledExactlyOnceWith({ groups: true });
		expect(member.joinGroup).not.toHaveBeenCalled();
	});

	it('offers one plain join to someone without the permissions, which goes straight to their server', async () => {
		render(GroupPage, { data: outsidePage(true) as never });
		await expect.element(page.getByRole('button', { name: 'Join this group' })).toBeVisible();
		expect(page.getByRole('button', { name: /join/i }).elements()).toHaveLength(1);
		expect(page.getByTestId('grant-notice').elements()).toHaveLength(0);
		await expect
			.poll(shown)
			.toContain(
				"You'll go to your server to let atmo act for you in groups, then come back here."
			);
		await page.getByRole('button', { name: 'Join this group' }).click();
		await expect.poll(() => oauth.requestPermissions).toHaveBeenCalledOnce();
		expect(oauth.requestPermissions.mock.calls[0]?.[1].returnTo).toContain(location.pathname);
		expect(page.getByTestId('grant-notice').elements()).toHaveLength(0);
		expect(kept()).toMatchObject({ group: GROUP, policy: null });
		expect(member.joinGroup).not.toHaveBeenCalled();
	});

	it('joins an open group, once back with the permission, from the plain join', async () => {
		member.joinGroup.mockResolvedValue({ outcome: 'joined' });
		sessionStorage.setItem(
			KEY,
			JSON.stringify({ group: GROUP, policy: null, message: '', at: Date.now() })
		);
		render(GroupPage, { data: personPage({ joinPolicy: 'open' }, false) as never });
		await expect.poll(() => member.joinGroup).toHaveBeenCalledWith({ groupDid: GROUP });
		expect(member.joinGroup).toHaveBeenCalledOnce();
		expect(kept()).toBeNull();
	});

	it('sends the request they pressed for, with their message, once back with the permission', async () => {
		member.joinGroup.mockResolvedValue({ outcome: 'pending' });
		const at = Date.now();
		sessionStorage.setItem(
			KEY,
			JSON.stringify({ group: GROUP, policy: 'approval', message: 'I knit.', at })
		);
		render(GroupPage, { data: personPage({ joinPolicy: 'approval' }, false) as never });
		await expect
			.poll(() => member.joinGroup)
			.toHaveBeenCalledWith({ groupDid: GROUP, message: 'I knit.' });
		expect(member.joinGroup).toHaveBeenCalledOnce();
		expect(kept()).toBeNull();
	});

	it('sends nothing for a press another account made, nor shows its message', async () => {
		sessionStorage.setItem(
			KEY,
			JSON.stringify({
				group: GROUP,
				did: 'did:plc:bob',
				policy: 'approval',
				message: 'I knit.',
				at: Date.now()
			})
		);
		render(GroupPage, { data: personPage({ joinPolicy: 'approval' }, false) as never });
		await expect.element(page.getByRole('button', { name: 'Ask to join' })).toBeVisible();
		await expect.element(page.getByLabelText(/A message for the group's admins/)).toHaveValue('');
		expect(member.joinGroup).not.toHaveBeenCalled();
		expect(kept()).toBeNull();
	});

	it.each([
		['Join', 'open'],
		['Ask to join', 'approval']
	])(
		'sends a sign-in granted before some of what joining asks for to their server once, for all of it, from %s',
		async (button, policy) => {
			const data = personPage({ joinPolicy: policy }, false);
			render(GroupPage, { data: { ...data, joinAsks: true } as never });
			await page.getByRole('button', { name: button, exact: true }).click();
			await expect.poll(() => oauth.requestPermissions).toHaveBeenCalledOnce();
			expect(oauth.requestPermissions.mock.calls[0]?.[0]).toEqual([...JOIN_SCOPES]);
			expect(kept()).toMatchObject({ group: GROUP, policy });
			expect(member.joinGroup).not.toHaveBeenCalled();
		}
	);

	it('joins once back with the group permissions, though their server granted none of the rest', async () => {
		member.joinGroup.mockResolvedValue({ outcome: 'joined' });
		sessionStorage.setItem(
			KEY,
			JSON.stringify({ group: GROUP, policy: 'open', message: '', at: Date.now() })
		);
		const data = personPage({ joinPolicy: 'open' }, false);
		render(GroupPage, { data: { ...data, joinAsks: true } as never });
		await expect.poll(() => member.joinGroup).toHaveBeenCalledWith({ groupDid: GROUP });
		expect(member.joinGroup).toHaveBeenCalledOnce();
		expect(oauth.requestPermissions).not.toHaveBeenCalled();
		expect(kept()).toBeNull();
	});

	it.each([
		['the group now takes members otherwise', { policy: 'open', at: 0 }],
		['the plain join, for a group whose admins decide', { policy: null, at: 0 }],
		['a press from long ago', { policy: 'approval', at: -60 * 60 * 1000 }]
	])('sends nothing for %s', async (_why, intent) => {
		sessionStorage.setItem(
			KEY,
			JSON.stringify({ group: GROUP, message: 'I knit.', ...intent, at: Date.now() + intent.at })
		);
		render(GroupPage, { data: personPage({ joinPolicy: 'approval' }, false) as never });
		await expect.element(page.getByRole('button', { name: 'Ask to join' })).toBeVisible();
		expect(member.joinGroup).not.toHaveBeenCalled();
	});
});

describe('members-only events', () => {
	/** Each form submit that reached the window, and whether the page let it go; none leaves the
	 *  test's page. */
	let sent: boolean[] = [];
	const keep = (e: Event) => {
		sent.push(!e.defaultPrevented);
		e.preventDefault();
	};
	/** A form sent by the page's own code, which a test page can't follow either. */
	let submit: ReturnType<typeof vi.spyOn<HTMLFormElement, 'submit'>>;
	beforeEach(() => {
		sent = [];
		window.addEventListener('submit', keep);
		submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
	});
	afterEach(() => {
		window.removeEventListener('submit', keep);
		vi.restoreAllMocks();
	});

	const ADMIN = {
		post: true,
		turnOnMembersOnly: true,
		membersOnly: false
	};

	/** The setup's form, which goes on to the group host to approve the link. */
	const approvalForm = (button: string) => {
		const form = page.getByRole('button', { name: button }).element().closest('form');
		expect(form?.getAttribute('action')).toBe('/oauth/group/link');
		expect(form?.querySelector('input[name="group"]')?.getAttribute('value')).toBe(GROUP);
		return form;
	};

	it('are turned on with one button, which goes straight on to the group host', async () => {
		mocks.turnOnMembersOnlyEvents.mockResolvedValue({ ok: true });
		const data = { ...linkedPage({ public: true, listed: true }, ADMIN), calendar: 'missing' };
		render(GroupPage, { data: data as never });
		// The page says it in one line, and the setup is in Posting tools.
		await expect
			.poll(shown)
			.toContain('Members-only events are off. Turn them on in Posting tools.');
		expect(page.getByTestId('members-only-setup').elements()).toHaveLength(0);
		await openManage();
		await expect.element(page.getByTestId('members-only-setup')).toBeVisible();
		await expect
			.poll(shown)
			.toContain(
				"host.example will show what atmo asks to do as Knitters. Approve it there, then you'll come back here."
			);
		const form = approvalForm('Turn on members-only events');
		await page.getByRole('button', { name: 'Turn on members-only events' }).click();
		await expect.poll(() => submit.mock.instances[0]).toBe(form);
		expect(mocks.turnOnMembersOnlyEvents).toHaveBeenCalledWith({ groupDid: GROUP });
		expect(submit).toHaveBeenCalledTimes(1);
		// Held by the page until the calendar was made.
		expect(sent).toEqual([false]);
	});

	it('go nowhere when the calendar could not be made, and say why', async () => {
		const message = "The group host didn't take the group's calendar. Nothing was turned on.";
		mocks.turnOnMembersOnlyEvents.mockImplementation(async () => error(409, message));
		const data = { ...linkedPage({ public: true, listed: true }, ADMIN), calendar: 'missing' };
		render(GroupPage, { data: data as never });
		await openManage();
		await page.getByRole('button', { name: 'Turn on members-only events' }).click();
		await expect.element(manage().getByRole('alert')).toHaveTextContent(message);
		expect(submit).not.toHaveBeenCalled();
	});

	it('made but not approved, offer to finish at the group host, not to turn them on again', async () => {
		const data = { ...linkedPage({ public: true, listed: true }, ADMIN), calendar: 'ready' };
		render(GroupPage, { data: data as never });
		await openManage();
		const approve = page.getByRole('button', { name: 'Approve at the group host' });
		await expect.element(approve).toBeVisible();
		await expect.poll(shown).toContain('One step left: approve at the group host');
		approvalForm('Approve at the group host');
		// A plain submit, which the page lets go: the calendar is there, so nothing makes another.
		await approve.click();
		await expect.poll(() => sent).toEqual([true]);
		expect(mocks.turnOnMembersOnlyEvents).not.toHaveBeenCalled();
		expect(submit).not.toHaveBeenCalled();
		expect(
			page.getByRole('button', { name: 'Turn on members-only events' }).elements()
		).toHaveLength(0);
	});

	it.each([
		['no-role', /Your role in this group doesn.t let you post to its calendar/],
		['unusable', /wasn.t set up for atmo to post members-only events to/]
	])(
		'say why atmo will not post there (%s), rather than to approve at the group host',
		async (calendar, words) => {
			const data = { ...linkedPage({ public: true, listed: true }, ADMIN), calendar };
			render(GroupPage, { data: data as never });
			await openManage();
			await expect.element(page.getByText(words)).toBeVisible();
			expect(
				page.getByRole('button', { name: 'Approve at the group host' }).elements()
			).toHaveLength(0);
			expect(page.getByTestId('members-only-setup').elements()).toHaveLength(0);
		}
	);

	it('say where the list stopped, when it stopped at its limit', async () => {
		const posting = { ...ADMIN, membersOnly: true };
		const data = {
			...linkedPage({ public: true, listed: true }, posting),
			calendar: 'ready',
			membersOnly: { unread: false, stoppedAt: 500, privacy: 'private', events: [] }
		};
		render(GroupPage, { data: data as never });
		await expect
			.element(page.getByText(/atmo stopped reading this group.s calendar at 500 events/))
			.toBeVisible();
	});

	it('are listed for those who may see them, marked members only, each to its own page', async () => {
		const posting = { ...ADMIN, membersOnly: true };
		const data = {
			...linkedPage({ public: true, listed: true }, posting),
			calendar: 'ready',
			membersOnly: {
				unread: false,
				stoppedAt: null,
				privacy: 'private',
				events: [
					{
						name: 'Supper',
						rkey: '3ksupper',
						did: GROUP,
						startsAt: '2030-01-01T18:00:00Z',
						createdAt: '2029-01-01T00:00:00Z',
						uri: `at:space/${GROUP}/community.lexicon.calendar.collection/self/${GROUP}/community.lexicon.calendar.event/3ksupper`
					}
				]
			}
		};
		render(GroupPage, { data: data as never });
		const listed = page.getByTestId('members-only-event');
		await expect.element(listed).toBeVisible();
		expect(listed.element().textContent?.replace(/\s+/g, ' ')).toContain('Members only');
		expect(listed.element().querySelector(':scope > p svg')).not.toBeNull();
		// In the one list of upcoming events, not a list of its own.
		const upcoming = page.getByRole('region', { name: 'Upcoming Events' });
		expect(upcoming.element().contains(listed.element())).toBe(true);
		const hrefs = [...listed.element().querySelectorAll('a')].map((a) =>
			decodeURIComponent(a.getAttribute('href') ?? '')
		);
		expect(hrefs).toContain(`/groups/${GROUP}/events/3ksupper`);
		expect(hrefs).toContain(`/groups/${GROUP}/events/3ksupper/edit`);
		expect(shown()).not.toContain('Turn them on in Posting tools');
		await openManage();
		await expect.poll(shown).toContain('On. Choose "Members only" when you post an event.');
		expect(page.getByTestId('members-only-setup').elements()).toHaveLength(0);
	});

	it('are listed with the public events, by date, each with its own Edit', async () => {
		const posting = { ...ADMIN, membersOnly: true };
		const supper = {
			name: 'Supper',
			rkey: '3ksupper',
			did: GROUP,
			startsAt: '2030-01-01T18:00:00Z',
			createdAt: '2029-01-01T00:00:00Z',
			uri: `at:space/${GROUP}/community.lexicon.calendar.collection/self/${GROUP}/community.lexicon.calendar.event/3ksupper`
		};
		const early = {
			...EVENT,
			rkey: 'e0',
			uri: EVENT.uri.replace('e1', 'e0'),
			startsAt: '2029-06-01T18:00:00Z',
			name: 'Early ride'
		};
		const data = {
			...linkedPage({ public: true, listed: true }, posting, [early, EVENT]),
			calendar: 'ready',
			membersOnly: { unread: false, stoppedAt: null, privacy: 'private', events: [supper] }
		};
		render(GroupPage, { data: data as never });
		await expect.element(page.getByTestId('members-only-event')).toBeVisible();
		const cards = [
			...document.querySelectorAll('[data-testid="event"], [data-testid="members-only-event"]')
		];
		expect(
			cards.map((card) => card.textContent?.match(/Early ride|Supper|Night ride/)?.[0])
		).toEqual(['Early ride', 'Supper', 'Night ride']);
		expect(cards.map((card) => card.textContent?.includes('Members only'))).toEqual([
			false,
			true,
			false
		]);
		const edits = page.getByRole('link', { name: 'Edit' }).elements();
		expect(edits.map((a) => decodeURIComponent(a.getAttribute('href') ?? ''))).toEqual([
			`/groups/${GROUP}/events/e0/edit`,
			`/groups/${GROUP}/events/3ksupper/edit`,
			`/groups/${GROUP}/events/e1/edit`
		]);
	});
});

describe("members-only events whose calendar isn't for members alone now", () => {
	const POSTING = {
		post: true,
		turnOnMembersOnly: true,
		membersOnly: true
	};
	const SUPPER = {
		name: 'Supper',
		rkey: '3ksupper',
		did: GROUP,
		startsAt: '2030-01-01T18:00:00Z',
		createdAt: '2029-01-01T00:00:00Z',
		uri: `at:space/${GROUP}/community.lexicon.calendar.collection/self/${GROUP}/community.lexicon.calendar.event/3ksupper`
	};

	it.each([
		[
			'public',
			"This group's calendar can now be read by more than its members, so these events are no longer members-only."
		],
		[
			'unknown',
			"Whether this group's calendar is still for its members alone couldn't be checked just now."
		]
	])(
		'are listed unmarked, without the lock, when it is %s, and say why',
		async (privacy, words) => {
			const data = {
				...linkedPage({ public: true, listed: true }, POSTING),
				calendar: 'ready',
				membersOnly: { unread: false, stoppedAt: null, privacy, events: [SUPPER] }
			};
			render(GroupPage, { data: data as never });
			const listed = page.getByTestId('members-only-event');
			await expect.element(listed).toBeVisible();
			expect(listed.element().textContent).not.toContain('Members only');
			// The card's own icons stay; the lock under it goes.
			expect(listed.element().querySelector(':scope > p svg')).toBeNull();
			await expect.element(page.getByText(words)).toBeVisible();
		}
	);
});

describe("the group's header", () => {
	const withLinks = (website: string | null, home: string | null) => {
		const data = personPage({ joinPolicy: 'open' }, false);
		return { ...data, group: { ...data.group, website, home } };
	};

	it('shows it as a group, by its name and address', async () => {
		render(GroupPage, { data: personPage({ joinPolicy: 'open' }, false) as never });
		await expect.element(page.getByRole('heading', { level: 1, name: 'Knitters' })).toBeVisible();
		await expect.element(page.getByText('Group', { exact: true })).toBeVisible();
		await expect.element(page.getByText('@knit.example')).toBeVisible();
	});

	it("links its website and its own address, each in a new tab that can't reach back", async () => {
		render(GroupPage, {
			data: withLinks('https://yarn.example/club', 'https://knit.example/') as never
		});
		for (const [name, href] of [
			[/^Website/, 'https://yarn.example/club'],
			[/^Group home/, 'https://knit.example/']
		] as const) {
			const link = page.getByRole('link', { name });
			await expect.element(link).toHaveAttribute('href', href);
			await expect.element(link).toHaveAttribute('target', '_blank');
			await expect.element(link).toHaveAttribute('rel', 'noopener noreferrer');
		}
		// Named by its address, so it can be told from the page's own links.
		await expect.element(page.getByRole('link', { name: 'Website: yarn.example' })).toBeVisible();
		await expect
			.element(page.getByRole('link', { name: 'Group home: knit.example' }))
			.toBeVisible();
	});

	it.each(['javascript:alert(1)', 'yarn.example', ''])(
		'links no website that is not an http(s) URL (%s)',
		async (website) => {
			render(GroupPage, { data: withLinks(website, null) as never });
			await expect.element(page.getByRole('heading', { level: 1 })).toBeVisible();
			expect(page.getByRole('link', { name: /^Website/ }).elements()).toHaveLength(0);
			expect(document.querySelector('a[href^="javascript:"], a[href^="data:"]')).toBeNull();
		}
	);

	it('counts its public events, and shows no count of none', async () => {
		const data = withLinks(null, null);
		const stats = () => page.getByRole('definition').elements();
		const { rerender } = await render(GroupPage, { data: { ...data, eventsCreated: 0 } as never });
		await expect.element(page.getByRole('heading', { level: 1 })).toBeVisible();
		expect(stats()).toHaveLength(0);
		await rerender({ data: { ...data, eventsCreated: 1 } as never });
		await expect.poll(shown).toContain('1 public event');
	});

	it('links no home for a group without one', async () => {
		render(GroupPage, { data: withLinks(null, null) as never });
		await expect.element(page.getByRole('heading', { level: 1 })).toBeVisible();
		expect(page.getByRole('link', { name: /^Group home/ }).elements()).toHaveLength(0);
	});
});

describe('Posting tools', () => {
	it('is shown to no visitor and no member who has not linked the group', async () => {
		render(GroupPage, { data: personPage({ joinPolicy: 'open' }, false) as never });
		await expect.element(page.getByRole('button', { name: 'Join' })).toBeVisible();
		expect(manageButton().elements()).toHaveLength(0);
		render(GroupPage, { data: personPage({ joinPolicy: 'open' }, true) as never });
		await expect.element(page.getByRole('button', { name: 'Your membership' })).toBeVisible();
		expect(manageButton().elements()).toHaveLength(0);
		expect(page.getByRole('link', { name: 'Post an event' }).elements()).toHaveLength(0);
	});

	it("asks for a linker's own access on the page, as for anyone, not in Posting tools", async () => {
		const data = {
			...linkedPage({ public: true, listed: true }),
			you: 'did:plc:alice',
			access: 'ask'
		};
		render(GroupPage, { data: data as never });
		await expect.element(page.getByRole('button', { name: 'Allow joining groups' })).toBeVisible();
		expect(page.getByTestId('grant-notice').elements()).toHaveLength(1);
		await openManage();
		expect(manage().getByTestId('grant-notice').elements()).toHaveLength(0);
	});

	it('puts posting, for a link that may, in the header corner beside it', async () => {
		render(GroupPage, { data: linkedPage({ public: true, listed: true }) as never });
		await expect.element(manageButton()).toBeVisible();
		const header = page.getByRole('region', { name: 'Group', exact: true }).element();
		expect(header.querySelector('a[href$="/events/new"]')).not.toBeNull();
		expect(header.contains(manageButton().element())).toBe(true);
	});

	it('offers Save to my account in the membership area, not in Posting tools, for a linker the group counts a member', async () => {
		member.confirmMember.mockResolvedValue({ ok: true });
		const data = linkedPage({ public: true, listed: true });
		render(GroupPage, {
			data: {
				...data,
				group: {
					...data.group,
					personal: { profile: { name: 'Knitters', description: null }, public: true },
					member: true,
					confirmed: false
				}
			} as never
		});
		const membership = page.getByRole('region', { name: 'Membership' });
		await expect
			.element(membership.getByRole('button', { name: 'Save to my account' }))
			.toBeVisible();
		expect(page.getByRole('button', { name: 'Save to my account' }).elements()).toHaveLength(1);
		await membership.getByRole('button', { name: 'Save to my account' }).click();
		await expect.poll(() => member.confirmMember).toHaveBeenCalledWith({ groupDid: GROUP });
		await openManage();
		expect(manage().getByRole('button', { name: 'Save to my account' }).elements()).toHaveLength(0);
	});
});

describe("the group's picture", () => {
	const header = () => page.getByRole('region', { name: 'Group', exact: true });
	/** A 1×1 PNG. */
	const PNG =
		'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
	const visitor = (avatar: string | null) => {
		const data = personPage(null, null);
		return { data: { ...data, signedIn: false, you: null, group: { ...data.group, avatar } } };
	};
	const avatar = () => header().getByRole('img', { name: 'Knitters' });
	const pictures = () =>
		[...avatar().element().querySelectorAll('img')].map((img) => img.getAttribute('src'));

	it('is shown in the header, and gives way to the icon when one does not load', async () => {
		const view = await render(GroupPage, visitor(PNG) as never);
		await expect.poll(pictures).toEqual([PNG]);

		await view.rerender(visitor('/groups/did:plc:group/picture/bafkreinothere') as never);
		await expect.poll(pictures).toEqual([]);
		expect(avatar().element().querySelector('svg')).not.toBeNull();
	});
});
