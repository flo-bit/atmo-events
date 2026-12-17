// The group page, which links to the group host's own site for what changes there.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import '../../../../app.css';

vi.mock('#lib/groups/group.remote.js', () => ({
	unlinkGroupSession: vi.fn(),
	turnOnMembersOnlyEvents: vi.fn()
}));
vi.mock('#lib/groups/members.remote.js', () => ({
	joinGroup: vi.fn(),
	cancelJoin: vi.fn(),
	leave: vi.fn(),
	confirmMember: vi.fn()
}));
vi.mock('@svelte-atproto/oauth/client', () => ({ requestPermissions: vi.fn() }));
// The shared event card checks whether the viewer owns the event.
vi.mock('#lib/atproto/auth.svelte.js', () => ({ user: { did: null } }));
vi.mock('#lib/components/LoginModal.svelte', () => ({ atProtoLoginModalState: { show: vi.fn() } }));
vi.mock('#lib/contrail/events.remote.js', () => ({ loadMoreEvents: vi.fn() }));

import GroupPage from './+page.svelte';

const GROUP = 'did:plc:group';
const CAN = {
	post: true,
	turnOnMembersOnly: false,
	membersOnly: false
};

/** The page as its load returns it for someone who linked the group, with a link that may do
 *  `can`. */
const HOST_SITE = { url: 'https://host.example/', name: 'host.example' };

function linkedPage(
	can: Partial<typeof CAN> = {},
	hostSite: typeof HOST_SITE | null = HOST_SITE,
	handle: string | null = 'knit.example'
) {
	return {
		pageTitle: 'Knitters',
		pageDescription: 'Events from Knitters.',
		group: {
			did: GROUP,
			handle,
			name: 'Knitters',
			description: null,
			website: null,
			home: 'https://knit.example/',
			hostSite,
			canAct: true,
			linked: {
				meta: { profile: { name: 'Knitters', description: null }, public: true },
				listed: true,
				can: { ...CAN, ...can }
			},
			relink: false,
			cannotPost: false,
			hasLink: true
		},
		ongoingEvents: [],
		upcomingEvents: [],
		pastEvents: [],
		eventsCreated: null,
		signedIn: true,
		notice: null
	};
}

const manage = () => page.getByRole('dialog', { name: 'Posting tools for Knitters' });
async function openManage() {
	await page.getByRole('button', { name: 'Posting tools', exact: true }).click();
	await expect.element(manage()).toBeVisible();
}
const atHost = () => page.getByRole('link', { name: 'Manage at host.example' });
const shown = () => (document.body.textContent ?? '').replace(/\s+/g, ' ');
const SAID =
	'At the group host Members, requests to join, roles, name and description are changed there.';

afterEach(() => vi.resetAllMocks());

describe("the group host's own site", () => {
	it("links the group's own page at its group host, in a new tab, and says what changes there", async () => {
		render(GroupPage, { data: linkedPage() as never });
		await openManage();
		await expect.element(atHost()).toHaveAttribute('href', 'https://host.example/g/knit.example');
		expect(manage().element().querySelectorAll('a[href^="https://host.example"]')).toHaveLength(1);
		await expect.element(atHost()).toHaveAttribute('target', '_blank');
		await expect.element(atHost()).toHaveAttribute('rel', 'noopener noreferrer');
		expect(manage().element().contains(atHost().element())).toBe(true);
		expect(manage().element().textContent?.replace(/\s+/g, ' ')).toContain(SAID);
		// Nothing in Posting tools goes to the group's own address, which may be any website.
		expect(manage().element().querySelector('a[href="https://knit.example/"]')).toBeNull();
	});

	it("links to the group host's home page when the group's handle is not known", async () => {
		render(GroupPage, { data: linkedPage({}, HOST_SITE, null) as never });
		await openManage();
		await expect.element(atHost()).toHaveAttribute('href', 'https://host.example/');
	});

	it('still says what changes at the group host for one whose host has no site to link, with nothing to link', async () => {
		render(GroupPage, { data: linkedPage({}, null) as never });
		await openManage();
		expect(atHost().elements()).toHaveLength(0);
		expect(shown()).toContain(SAID);
	});
});
