import { afterEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { error } from '@sveltejs/kit';
import '../../../../../../app.css';
import NewEventPage from './+page.svelte';

const { mocks } = vi.hoisted(() => ({
	mocks: {
		postMyMembersOnlyEvent: vi.fn(async (): Promise<{ uri: string; cid: string }> => ({
			uri: 'at:space/x',
			cid: 'cid'
		})),
		saveOwnMembersOnlyEvent: vi.fn(),
		putGroupEvent: vi.fn(),
		putRecord: vi.fn(),
		requestPermissions: vi.fn()
	}
}));
// The page's writes go through SvelteKit remote functions, which a browser test has no server for.
vi.mock('#lib/groups/members-only.remote', () => ({
	postMyMembersOnlyEvent: mocks.postMyMembersOnlyEvent,
	saveOwnMembersOnlyEvent: mocks.saveOwnMembersOnlyEvent,
	rsvpToMembersOnlyEvent: vi.fn(),
	cancelMembersOnlyRsvp: vi.fn()
}));
vi.mock('#lib/groups/group.remote', () => ({
	putGroupEvent: mocks.putGroupEvent,
	deleteGroupEvent: vi.fn(),
	uploadGroupBlob: vi.fn()
}));
vi.mock('#lib/atproto/repo.remote.js', () => ({
	putRecord: mocks.putRecord,
	createRecord: vi.fn(),
	deleteRecord: vi.fn(),
	uploadBlob: vi.fn()
}));
vi.mock('@svelte-atproto/oauth/client', () => ({ requestPermissions: mocks.requestPermissions }));
vi.mock('#lib/atproto/auth.svelte.js', () => ({
	user: { isLoggedIn: true, did: 'did:plc:alice', canPostToBluesky: false },
	login: vi.fn(),
	logout: vi.fn(),
	signup: vi.fn(),
	authorizePreferredSocialClient: vi.fn(),
	authorizeMeetings: vi.fn()
}));

const GROUP = { did: 'did:plc:group', handle: 'swim.example', name: 'Harbour Swimmers' };
const ALICE = 'did:plc:alice';

type Own =
	| { view: 'edit'; did: string }
	| { view: 'unavailable'; reason: string }
	| { view: 'grant' | 'allow-posting'; did: string; access: 'ask' | 'refused'; spacesServer: null };

function ownData(own: Own = { view: 'edit', did: ALICE }, canGroup = false) {
	return {
		pageTitle: `New event - ${GROUP.name}`,
		group: GROUP,
		rkey: '3knewevent',
		postingAs: 'me' as const,
		canPostAs: { group: canGroup, member: true },
		own
	};
}

const eventName = () => page.getByRole('textbox', { name: 'Event name' });
const publish = () => page.getByRole('button', { name: /^publish/i });

afterEach(() => vi.clearAllMocks());

describe("a member's new event of their own in a group", () => {
	it('says whose it is and posts into their own repo through the server, with nothing public or as the group', async () => {
		render(NewEventPage, { data: ownData() } as never);
		await expect.element(page.getByTestId('post-as-note')).toBeVisible();
		expect(page.getByTestId('post-as-note').element().textContent).toContain(
			'Only members see it. Only you can edit it; admins can take it down.'
		);
		// Nothing to choose: only the one way.
		expect(page.getByTestId('post-as').elements()).toHaveLength(0);
		await eventName().click();
		await userEvent.keyboard('Dawn swim');
		await publish().click();
		await vi.waitFor(() => expect(mocks.postMyMembersOnlyEvent).toHaveBeenCalledOnce());
		expect(mocks.postMyMembersOnlyEvent).toHaveBeenCalledWith(
			expect.objectContaining({
				groupDid: GROUP.did,
				rkey: '3knewevent',
				viewerDid: ALICE,
				record: expect.objectContaining({ name: 'Dawn swim' })
			})
		);
		expect(mocks.putGroupEvent).not.toHaveBeenCalled();
		expect(mocks.putRecord).not.toHaveBeenCalled();
		expect(mocks.saveOwnMembersOnlyEvent).not.toHaveBeenCalled();
	});

	it('offers no visibility switch, delete or repeat', async () => {
		render(NewEventPage, { data: ownData() } as never);
		await expect.element(eventName()).toBeVisible();
		expect(page.getByRole('radio', { name: 'Public' }).elements()).toHaveLength(0);
		expect(page.getByRole('button', { name: 'Delete event' }).elements()).toHaveLength(0);
	});

	it('says why in a notice below the editor when the server refuses, and keeps what was typed', async () => {
		const words = "This group's calendar isn't members-only anymore, so nothing was posted.";
		mocks.postMyMembersOnlyEvent.mockImplementationOnce(async () => error(409, words));
		render(NewEventPage, { data: ownData() } as never);
		await eventName().click();
		await userEvent.keyboard('Dawn swim');
		await publish().click();
		await expect.element(page.getByRole('alert').filter({ hasText: words })).toBeVisible();
		await expect.element(eventName()).toHaveTextContent('Dawn swim');
	});

	it('shows only the reason, and no editor, when the calendar takes no event from them', async () => {
		const reason = "Your role in this group doesn't let you post events of your own.";
		render(NewEventPage, { data: ownData({ view: 'unavailable', reason }) } as never);
		await expect.element(page.getByText(reason)).toBeVisible();
		expect(eventName().elements()).toHaveLength(0);
	});

	it('offers the permission, asks for exactly that, and shows no editor', async () => {
		render(NewEventPage, {
			data: ownData({ view: 'allow-posting', did: ALICE, access: 'ask', spacesServer: null })
		} as never);
		expect(eventName().elements()).toHaveLength(0);
		await page.getByRole('button', { name: 'Allow posting your events' }).click();
		const { MEMBER_EVENT_SCOPES } = await import('#lib/groups/scopes.js');
		expect(mocks.requestPermissions.mock.calls[0]?.[0]).toEqual([...MEMBER_EVENT_SCOPES]);
	});
});

describe('the choice of who posts, for someone who may post either way', () => {
	it('names both ways, marks the one in use, and links each to its own form', async () => {
		render(NewEventPage, { data: ownData({ view: 'edit', did: ALICE }, true) } as never);
		const choice = page.getByTestId('post-as');
		await expect.element(choice).toBeVisible();
		const group = choice.getByRole('link', { name: /^Harbour Swimmers/ });
		const mine = choice.getByRole('link', { name: /You, in Harbour Swimmers/ });
		await expect.element(mine).toHaveAttribute('aria-current', 'page');
		await expect.element(group).not.toHaveAttribute('aria-current');
		await expect
			.element(group)
			.toHaveAttribute('href', `/groups/${encodeURIComponent(GROUP.did)}/events/new`);
		await expect
			.element(mine)
			.toHaveAttribute('href', `/groups/${encodeURIComponent(GROUP.did)}/events/new?as=me`);
		expect(mine.element().textContent).toContain('Members only');
		expect(group.element().textContent).toContain('Public or members-only');
		expect(page.getByTestId('post-as-note').element().textContent).toContain(
			'Only members see it. Only you can edit it; admins can take it down.'
		);
	});

	it('marks the group when posting as the group', async () => {
		render(NewEventPage, {
			data: {
				pageTitle: 'New event',
				group: GROUP,
				rkey: '3knewevent',
				postingAs: 'group',
				canPostAs: { group: true, member: true },
				postsPublic: true,
				membersOnlyUnavailable: null
			}
		} as never);
		const choice = page.getByTestId('post-as');
		await expect
			.element(choice.getByRole('link', { name: /^Harbour Swimmers/ }))
			.toHaveAttribute('aria-current', 'page');
		expect(page.getByTestId('post-as-note').element().textContent).toContain(
			'Admins who can post for the group can edit it.'
		);
		await expect
			.element(page.getByText('Posted as Harbour Swimmers, from its page.'))
			.toBeVisible();
	});
});
