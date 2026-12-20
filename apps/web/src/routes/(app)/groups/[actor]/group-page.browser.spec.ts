import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { error } from '@sveltejs/kit';
import '../../../../app.css';

const mocks = vi.hoisted(() => ({
	unlinkGroupSession: vi.fn(),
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
// The shared event card checks whether the viewer owns the event.
vi.mock('#lib/atproto/auth.svelte.js', () => ({ user: { did: null } }));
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
			cannotPost: false,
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

describe('a link that could not be read just now', () => {
	it('shows the page as a visitor sees it, and offers only to stop posting', async () => {
		// A member, who would otherwise be offered posting at the foot.
		const data = personPage({ joinPolicy: 'open' }, true);
		render(GroupPage, {
			data: { ...data, group: { ...data.group, hasLink: true } } as never
		});
		await expect
			.element(page.getByRole('button', { name: 'Stop posting for this group' }))
			.toBeVisible();
		expect(manageButton().elements()).toHaveLength(0);
		expect(page.getByRole('link', { name: 'Post an event' }).elements()).toHaveLength(0);
		expect(page.getByRole('button', { name: 'Approve posting' }).elements()).toHaveLength(0);
		expect(page.getByRole('button', { name: 'Approve again' }).elements()).toHaveLength(0);
		expect(shown()).not.toContain('Why you approve this');
	});
});

describe('a link that cannot post', () => {
	it('says why and who can change it, and offers only to stop posting', async () => {
		const data = personPage({ joinPolicy: 'open' }, true);
		render(GroupPage, {
			data: { ...data, group: { ...data.group, hasLink: true, cannotPost: true } } as never
		});
		await expect
			.poll(shown)
			.toContain(
				"Your role in this group doesn't let you post its events. An admin can change that at host.example."
			);
		expect(page.getByRole('button', { name: 'Approve posting' }).elements()).toHaveLength(0);
		expect(
			page.getByRole('button', { name: 'Stop posting for this group' }).elements()
		).toHaveLength(1);
		const header = page.getByRole('region', { name: 'Group', exact: true }).element();
		expect(header.textContent).not.toContain("doesn't let you post");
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
			data: { ...data, group: { ...data.group, linked: null } } as never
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
			cannotPost: false,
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

/** The kit's request dialog: opened by Ask to join, sent with an optional message. */
const asking = () => page.getByRole('dialog', { name: 'Ask to join Knitters' });
async function askToJoin(message?: string) {
	await page.getByRole('button', { name: 'Ask to join' }).click();
	await expect.element(asking()).toBeVisible();
	if (message) await asking().getByLabelText('Message to the admins (optional)').fill(message);
	await asking().getByRole('button', { name: 'Send request' }).click();
}
/** A waiting request is withdrawn from the menu under Requested. */
async function withdraw() {
	await page.getByRole('button', { name: 'Requested' }).click();
	await page.getByRole('menuitem', { name: 'Withdraw request' }).click();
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
		await expect.element(page.getByRole('button', { name: 'Joined' })).toBeVisible();
		expect(shown()).toContain("You're a member of this group now.");
		expect(shown()).not.toContain("You're a member.");
	});

	it('asks to join with a message, says the request waits, and cancels it', async () => {
		member.joinGroup.mockResolvedValue({ outcome: 'pending' });
		member.cancelJoin.mockResolvedValue({ ok: true, outcome: 'cancelled' });
		render(GroupPage, { data: personPage({ joinPolicy: 'approval' }, false) as never });
		await askToJoin('I knit.');
		await expect
			.element(page.getByText("Request sent. The group's admins will decide."))
			.toBeVisible();
		expect(member.joinGroup).toHaveBeenCalledWith({ groupDid: GROUP, message: 'I knit.' });
		await withdraw();
		await expect.poll(() => member.cancelJoin).toHaveBeenCalledWith({ groupDid: GROUP });
		await expect.element(page.getByRole('button', { name: 'Ask to join' })).toBeVisible();
	});

	it('says so when the request they cancel had been admitted meanwhile', async () => {
		member.joinGroup.mockResolvedValue({ outcome: 'pending' });
		member.cancelJoin.mockResolvedValue({ ok: true, outcome: 'admitted' });
		render(GroupPage, { data: personPage({ joinPolicy: 'approval' }, false) as never });
		await askToJoin();
		await withdraw();
		await expect.poll(shown).toContain("The group's admins had already let you in");
	});

	it('shows a request waiting at the host after a reload, with no second ask', async () => {
		const data = personPage({ joinPolicy: 'approval' }, false);
		render(GroupPage, { data: { ...data, group: { ...data.group, requested: true } } as never });
		await expect
			.element(page.getByText("Request sent. The group's admins will decide."))
			.toBeVisible();
		expect(page.getByRole('button', { name: 'Ask to join' }).elements()).toHaveLength(0);
	});

	it("offers no join, and says why, when it couldn't tell whether they are a member", async () => {
		render(GroupPage, { data: personPage({ joinPolicy: 'open' }, null) as never });
		await expect.poll(shown).toContain("Whether you're a member of this group couldn't be checked");
		expect(page.getByRole('button', { name: /join/i }).elements()).toHaveLength(0);
		expect(page.getByRole('button', { name: 'Joined' }).elements()).toHaveLength(0);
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
		expect(page.getByRole('button', { name: 'Joined' }).elements()).toHaveLength(0);
		expect(page.getByRole('button', { name: 'Approve posting' }).elements()).toHaveLength(0);
	});

	it("carries a request sent, and a message typed, to no other group's page", async () => {
		member.joinGroup.mockResolvedValue({ outcome: 'pending' });
		const knitters = personPage({ joinPolicy: 'approval' }, false);
		const { rerender } = await render(GroupPage, { data: knitters as never });
		await askToJoin('I knit.');
		await expect
			.element(page.getByText("Request sent. The group's admins will decide."))
			.toBeVisible();

		const other = { ...knitters, group: { ...knitters.group, did: 'did:plc:other', name: 'Purl' } };
		await rerender({ data: other as never });
		await expect.element(page.getByRole('button', { name: 'Ask to join' })).toBeVisible();
		expect(shown()).not.toContain('Request sent.');
		// The other group is asked with a dialog of its own, and no message carried over.
		member.joinGroup.mockClear();
		await page.getByRole('button', { name: 'Ask to join' }).click();
		const other2 = page.getByRole('dialog', { name: 'Ask to join Purl' });
		await expect.element(other2.getByLabelText('Message to the admins (optional)')).toHaveValue('');
		await other2.getByRole('button', { name: 'Cancel' }).click();
		expect(member.joinGroup).not.toHaveBeenCalled();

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
		expect(page.getByRole('button', { name: 'Ask to join' }).elements()).toHaveLength(0);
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
		// Leaving is in the menu under Joined, and asks first.
		await page.getByRole('button', { name: 'Joined' }).click();
		await page.getByRole('menuitem', { name: 'Leave group' }).click();
		await leaving().getByRole('button', { name: 'Leave group' }).click();
		await expect.element(page.getByRole('alert')).toHaveTextContent(message);
		expect(navigations).toEqual([]);
	});

	it('explains that member access stays blocked when the local update fails', async () => {
		member.leave.mockResolvedValue({ ok: true, cleared: false });
		await render(GroupPage, { data: personPage({ joinPolicy: 'open' }, true) as never });
		await page.getByRole('button', { name: 'Joined' }).click();
		await page.getByRole('menuitem', { name: 'Leave group' }).click();
		await leaving().getByRole('button', { name: 'Leave group' }).click();
		await expect
			.element(
				page.getByRole('status').filter({
					hasText:
						'You left the group. Access to its members-only events is blocked here until the local update finishes.'
				})
			)
			.toBeVisible();
	});

	it("says they left the group, and not on another group's page", async () => {
		member.leave.mockResolvedValue({ ok: true });
		const knitters = personPage({ joinPolicy: 'open' }, true);
		const { rerender } = await render(GroupPage, { data: knitters as never });
		await page.getByRole('button', { name: 'Joined' }).click();
		await page.getByRole('menuitem', { name: 'Leave group' }).click();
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
		await page.getByRole('button', { name: 'Joined' }).click();
		await page.getByRole('menuitem', { name: 'Leave group' }).click();
		await expect.element(leaving()).toBeVisible();
		expect(leaving().element().textContent?.replace(/\s+/g, ' ')).toContain(
			'You can join again from this page.'
		);
		expect(member.leave).not.toHaveBeenCalled();

		await leaving().getByRole('button', { name: 'Keep my membership' }).click();
		await expect.poll(() => leaving().elements()).toHaveLength(0);
		await expect.element(page.getByRole('button', { name: 'Joined' })).toBeVisible();
		expect(member.leave).not.toHaveBeenCalled();
	});

	it.each([
		['whose admins decide', { joinPolicy: 'approval' }],
		['by invitation only', { joinPolicy: 'invite' }],
		['private, open to all', { joinPolicy: 'open', public: false }]
	])('says the admins may not let them back in, for a group %s', async (_what, personal) => {
		render(GroupPage, { data: personPage(personal, true) as never });
		await page.getByRole('button', { name: 'Joined' }).click();
		await page.getByRole('menuitem', { name: 'Leave group' }).click();
		await expect.element(leaving()).toBeVisible();
		expect(leaving().element().textContent).toContain(
			"The group's admins may not let you back in."
		);
		expect(shown()).not.toContain('You can join again');
	});

	it('goes to the Groups list, saying they left, after leaving a private group', async () => {
		member.leave.mockResolvedValue({ ok: true });
		render(GroupPage, { data: personPage({ joinPolicy: 'open', public: false }, true) as never });
		await page.getByRole('button', { name: 'Joined' }).click();
		await page.getByRole('menuitem', { name: 'Leave group' }).click();
		await leaving().getByRole('button', { name: 'Leave group' }).click();
		await expect.poll(() => navigations).toEqual(['/groups?left']);
		expect(member.leave).toHaveBeenCalledWith({ groupDid: GROUP });
	});

	it('tells a member no more than the button does', async () => {
		render(GroupPage, { data: personPage({ joinPolicy: 'open' }, true) as never });
		await expect.element(page.getByRole('button', { name: 'Joined' })).toBeVisible();
		expect(page.getByRole('region', { name: 'Membership' }).elements()).toHaveLength(0);
		expect(shown()).not.toContain("You're a member.");
	});

	it('says an admin is one, rather than only a member', async () => {
		const data = personPage({ joinPolicy: 'open' }, true);
		render(GroupPage, { data: { ...data, group: { ...data.group, admin: true } } as never });
		const membership = page.getByRole('region', { name: 'Membership' });
		await expect.element(membership).toHaveTextContent("You're an admin of this group.");
		expect(shown()).not.toContain("You're a member.");
	});

	it('offers a member whose account does not show it to save it there, beside saying so', async () => {
		member.confirmMember.mockResolvedValue({ ok: true });
		const data = personPage({ joinPolicy: 'approval' }, true);
		render(GroupPage, { data: { ...data, group: { ...data.group, confirmed: false } } as never });
		const membership = page.getByRole('region', { name: 'Membership' });
		await expect
			.element(membership)
			.toHaveTextContent("Your account doesn't show your membership yet: Save to my account");
		await membership.getByRole('button', { name: 'Save to my account' }).click();
		await expect.poll(() => member.confirmMember).toHaveBeenCalledWith({ groupDid: GROUP });
	});

	it.each([null])(
		'offers nothing to save to a member who has, or one it could not tell of (%s)',
		async (confirmed) => {
			const data = personPage({ joinPolicy: 'approval' }, true);
			render(GroupPage, { data: { ...data, group: { ...data.group, confirmed } } as never });
			await page.getByRole('button', { name: 'Joined' }).click();
			await expect.element(page.getByRole('menuitem', { name: 'Leave group' })).toBeVisible();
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
		await page.getByRole('button', { name: 'Ask to join' }).click();
		await expect
			.element(asking().getByLabelText('Message to the admins (optional)'))
			.toHaveValue('');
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
			// A group whose admins decide asks for the message first.
			if (policy === 'approval')
				await asking().getByRole('button', { name: 'Send request' }).click();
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

	const ADMIN = { post: true, turnOnMembersOnly: true, membersOnly: false };
	const POSTING = { ...ADMIN, membersOnly: true };
	const SUPPER = {
		name: 'Supper',
		rkey: '3ksupper',
		did: GROUP,
		startsAt: '2030-01-01T18:00:00Z',
		createdAt: '2029-01-01T00:00:00Z',
		uri: `at:space/${GROUP}/community.lexicon.calendar.collection/self/${GROUP}/community.lexicon.calendar.event/3ksupper`
	};
	const withCalendar = (
		can: typeof ADMIN,
		calendar: string,
		membersOnly: object | null = null,
		upcoming: (typeof EVENT)[] = []
	) => ({ ...linkedPage({ public: true, listed: true }, can, upcoming), calendar, membersOnly });
	const listing = (privacy: string, events: object[] = [SUPPER]) => ({
		unread: false,
		stoppedAt: null,
		privacy,
		events
	});
	const setup = () => page.getByTestId('members-only-setup');
	const turnOn = () => page.getByRole('button', { name: 'Turn on members-only events' });
	const approve = () => page.getByRole('button', { name: 'Approve at the group host' });

	/** The setup's form, which goes on to the group host to approve the link. */
	const approvalForm = (button: string) => {
		const form = page.getByRole('button', { name: button }).element().closest('form');
		expect(form?.getAttribute('action')).toBe('/oauth/group/link');
		expect(form?.querySelector('input[name="group"]')?.getAttribute('value')).toBe(GROUP);
		return form;
	};

	it('are turned on with one button in Posting tools, which goes straight on to the group host', async () => {
		mocks.turnOnMembersOnlyEvents.mockResolvedValue({ ok: true });
		render(GroupPage, { data: withCalendar(ADMIN, 'missing') as never });
		// The page points at Posting tools, where the setup is.
		await expect.poll(shown).toMatch(/Turn them on in Posting tools/);
		expect(setup().elements()).toHaveLength(0);
		await openManage();
		await expect.element(setup()).toBeVisible();
		const form = approvalForm('Turn on members-only events');
		await turnOn().click();
		await expect.poll(() => submit.mock.instances[0]).toBe(form);
		expect(mocks.turnOnMembersOnlyEvents).toHaveBeenCalledWith({ groupDid: GROUP });
		expect(submit).toHaveBeenCalledTimes(1);
		// Held by the page until the calendar was made.
		expect(sent).toEqual([false]);
	});

	it('go nowhere when the calendar could not be made, and say why', async () => {
		const message = "The group host didn't take the group's calendar. Nothing was turned on.";
		mocks.turnOnMembersOnlyEvents.mockImplementation(async () => error(409, message));
		render(GroupPage, { data: withCalendar(ADMIN, 'missing') as never });
		await openManage();
		await turnOn().click();
		await expect.element(manage().getByRole('alert')).toHaveTextContent(message);
		expect(submit).not.toHaveBeenCalled();
	});

	it('made but not approved, offer to finish at the group host, not to turn them on again', async () => {
		render(GroupPage, { data: withCalendar(ADMIN, 'ready') as never });
		await openManage();
		await expect.element(approve()).toBeVisible();
		approvalForm('Approve at the group host');
		// A plain submit, which the page lets go: the calendar is there, so nothing makes another.
		await approve().click();
		await expect.poll(() => sent).toEqual([true]);
		expect(mocks.turnOnMembersOnlyEvents).not.toHaveBeenCalled();
		expect(submit).not.toHaveBeenCalled();
		expect(turnOn().elements()).toHaveLength(0);
	});

	it.each([
		['no-role', /Your role in this group doesn.t let you post to its calendar/],
		['unusable', /wasn.t set up for atmo to post members-only events to/]
	])(
		'offer nothing to approve when atmo will not post there (%s), and say why',
		async (calendar, words) => {
			render(GroupPage, { data: withCalendar(ADMIN, calendar) as never });
			await openManage();
			await expect.element(page.getByText(words)).toBeVisible();
			expect(approve().elements()).toHaveLength(0);
			expect(setup().elements()).toHaveLength(0);
		}
	);

	it('say where the list stopped, when it stopped at its limit', async () => {
		const stopped = { ...listing('private', []), stoppedAt: 500 };
		render(GroupPage, { data: withCalendar(POSTING, 'ready', stopped) as never });
		await expect.element(page.getByText(/stopped reading .* at 500 events/)).toBeVisible();
	});

	it('are listed among the public events, by date, marked members only, each to its own page and Edit', async () => {
		const early = {
			...EVENT,
			rkey: 'e0',
			uri: EVENT.uri.replace('e1', 'e0'),
			startsAt: '2029-06-01T18:00:00Z',
			name: 'Early ride'
		};
		render(GroupPage, {
			data: withCalendar(POSTING, 'ready', listing('private'), [early, EVENT]) as never
		});
		const listed = page.getByTestId('members-only-event');
		await expect.element(listed).toBeVisible();
		// In the one list of upcoming events, not a list of its own.
		const upcoming = page.getByRole('region', { name: 'Upcoming Events' });
		expect(upcoming.element().contains(listed.element())).toBe(true);
		const cards = [
			...document.querySelectorAll('[data-testid="event"], [data-testid="members-only-event"]')
		];
		expect(
			cards.map((card) => [
				card.textContent?.match(/Early ride|Supper|Night ride/)?.[0],
				card.textContent?.includes('Members only')
			])
		).toEqual([
			['Early ride', false],
			['Supper', true],
			['Night ride', false]
		]);
		const hrefs = (links: Element[]) =>
			links.map((a) => decodeURIComponent(a.getAttribute('href') ?? ''));
		expect(hrefs([...listed.element().querySelectorAll('a')])).toContain(
			`/groups/${GROUP}/events/3ksupper`
		);
		expect(hrefs(page.getByRole('link', { name: 'Edit' }).elements())).toEqual([
			`/groups/${GROUP}/events/e0/edit`,
			`/groups/${GROUP}/events/3ksupper/edit`,
			`/groups/${GROUP}/events/e1/edit`
		]);
		// On: nothing left to set up.
		expect(shown()).not.toMatch(/Turn them on in Posting tools/);
		await openManage();
		expect(setup().elements()).toHaveLength(0);
	});

	it("are listed with their picture, from atmo's own route for the event, never a public CDN", async () => {
		const cid = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
		const picture = {
			role: 'thumbnail',
			content: { $type: 'blob', ref: { $link: cid }, mimeType: 'image/png', size: 1 },
			aspect_ratio: { width: 1, height: 1 }
		};
		const byMember = { ...SUPPER, rkey: '3kwalk', did: 'did:plc:alice', media: [picture] };
		byMember.uri = byMember.uri
			.replace('3ksupper', '3kwalk')
			.replace(`/${GROUP}/c`, '/did:plc:alice/c');
		render(GroupPage, {
			data: withCalendar(POSTING, 'ready', {
				...listing('private', [{ ...SUPPER, media: [picture] }, byMember]),
				postedBy: { 'did:plc:alice': 'Alice' }
			}) as never
		});
		await expect.element(page.getByTestId('members-only-event').first()).toBeVisible();
		await vi.waitFor(() => {
			const sources = [...document.querySelectorAll('img')]
				.map((img) => decodeURIComponent(img.getAttribute('src') ?? ''))
				.filter((src) => src.includes(cid));
			expect(sources.sort()).toEqual(
				[
					`/groups/${GROUP}/events/${GROUP}/3ksupper/picture/${cid}`,
					`/groups/${GROUP}/events/did:plc:alice/3kwalk/picture/${cid}`
				].sort()
			);
		});
	});

	it.each([
		['public', /can now be read by more than its members/],
		['unknown', /couldn.t be checked/]
	])('are listed unmarked when their calendar is %s now, and say why', async (privacy, words) => {
		render(GroupPage, { data: withCalendar(POSTING, 'ready', listing(privacy)) as never });
		const listed = page.getByTestId('members-only-event');
		await expect.element(listed).toBeVisible();
		expect(listed.element().textContent).not.toContain('Members only');
		await expect.element(page.getByText(words)).toBeVisible();
	});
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

describe("posting an event of their own, as a group's member", () => {
	const OWN = '/groups/did%3Aplc%3Agroup/events/new?as=me';
	const calendar = {
		events: [],
		unread: false,
		stoppedAt: null,
		membersPartial: false,
		postedBy: {},
		privacy: 'private'
	};

	it("is offered to a member who can read the group's calendar", async () => {
		render(GroupPage, {
			data: { ...personPage({ joinPolicy: 'open' }, true), membersOnly: calendar } as never
		});
		await expect
			.element(page.getByRole('link', { name: 'Post an event' }))
			.toHaveAttribute('href', OWN);
		// Not the group's posting tools: that takes a link.
		expect(manageButton().elements()).toHaveLength(0);
	});

	it('is not offered with no calendar to read, to a non-member, or to a visitor', async () => {
		render(GroupPage, {
			data: { ...personPage({ joinPolicy: 'open' }, true), membersOnly: null } as never
		});
		await expect.element(page.getByRole('button', { name: 'Joined' })).toBeVisible();
		expect(page.getByRole('link', { name: 'Post an event' }).elements()).toHaveLength(0);
		render(GroupPage, {
			data: { ...personPage({ joinPolicy: 'open' }, false), membersOnly: calendar } as never
		});
		await expect.element(page.getByRole('button', { name: 'Join' })).toBeVisible();
		expect(page.getByRole('link', { name: 'Post an event' }).elements()).toHaveLength(0);
	});

	it("goes to the group's own form for someone who also holds a link that posts, with the choice there", async () => {
		const data = {
			...linkedPage({ public: true, listed: true }),
			membersOnly: calendar
		};
		data.group = { ...data.group, member: true } as never;
		render(GroupPage, { data: data as never });
		await expect
			.element(page.getByRole('link', { name: 'Post an event' }))
			.toHaveAttribute('href', '/groups/did%3Aplc%3Agroup/events/new');
	});

	it('goes to their own form for a member whose link cannot post', async () => {
		const data = {
			...linkedPage({ public: true, listed: true }, { post: false } as never),
			membersOnly: calendar
		};
		data.group = { ...data.group, member: true } as never;
		render(GroupPage, { data: data as never });
		await expect
			.element(page.getByRole('link', { name: 'Post an event' }))
			.toHaveAttribute('href', OWN);
	});
});

describe('Posting tools', () => {
	it('is shown to no visitor and no member who has not linked the group', async () => {
		render(GroupPage, { data: personPage({ joinPolicy: 'open' }, false) as never });
		await expect.element(page.getByRole('button', { name: 'Join' })).toBeVisible();
		expect(manageButton().elements()).toHaveLength(0);
		render(GroupPage, { data: personPage({ joinPolicy: 'open' }, true) as never });
		await expect.element(page.getByRole('button', { name: 'Joined' })).toBeVisible();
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
