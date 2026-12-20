import { afterEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { error } from '@sveltejs/kit';
import '../../../../../../../../app.css';
import EditMemberEventPage from './+page.svelte';

const { mocks } = vi.hoisted(() => ({
	mocks: {
		saveOwnMembersOnlyEvent: vi.fn(async (): Promise<{ uri: string; cid: string }> => ({
			uri: 'at:space/x',
			cid: 'cid'
		})),
		putGroupEvent: vi.fn(),
		putRecord: vi.fn(),
		requestPermissions: vi.fn()
	}
}));
// The page's writes go through SvelteKit remote functions, which a browser test has no server for.
vi.mock('#lib/groups/members-only.remote', () => ({
	saveOwnMembersOnlyEvent: mocks.saveOwnMembersOnlyEvent,
	postMyMembersOnlyEvent: vi.fn(),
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

function data() {
	return {
		pageTitle: `Edit event - ${GROUP.name}`,
		group: GROUP,
		view: 'edit' as const,
		author: ALICE,
		eventData: {
			name: 'Dawn swim',
			startsAt: '2099-01-01T06:00:00Z',
			endsAt: '2099-01-01T07:00:00Z',
			createdAt: '2029-01-01T00:00:00Z',
			did: ALICE,
			rkey: '3kswim',
			uri: `at:space/${GROUP.did}/community.lexicon.calendar.collection/self/${ALICE}/community.lexicon.calendar.event/3kswim`,
			cid: 'cid'
		},
		rkey: '3kswim'
	};
}

const save = () => page.getByRole('button', { name: /^save changes/i });

afterEach(() => vi.clearAllMocks());

describe("a member's edit of their own event in a group", () => {
	it('saves into their own repo through the server, with no delete, and nothing public', async () => {
		render(EditMemberEventPage, { data: data() } as never);
		await expect.element(page.getByTestId('members-only-note')).toBeVisible();
		await expect
			.element(page.getByRole('button', { name: 'Delete event' }))
			.not.toBeInTheDocument();
		const name = page.getByRole('textbox', { name: 'Event name', exact: true });
		await name.fill('Dusk swim');
		await save().click();
		await vi.waitFor(() => expect(mocks.saveOwnMembersOnlyEvent).toHaveBeenCalledOnce());
		expect(mocks.saveOwnMembersOnlyEvent).toHaveBeenCalledWith(
			expect.objectContaining({
				groupDid: GROUP.did,
				rkey: '3kswim',
				viewerDid: ALICE,
				record: expect.objectContaining({ name: 'Dusk swim' })
			})
		);
		expect(mocks.putGroupEvent).not.toHaveBeenCalled();
		expect(mocks.putRecord).not.toHaveBeenCalled();
	});

	it("shows the event's cover from atmo's own route, and offers a cover image", async () => {
		const cid = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
		const withCover = data();
		Object.assign(withCover.eventData, {
			media: [
				{
					role: 'thumbnail',
					content: { $type: 'blob', ref: { $link: cid }, mimeType: 'image/png', size: 1 },
					aspect_ratio: { width: 1, height: 1 }
				}
			]
		});
		render(EditMemberEventPage, { data: withCover } as never);
		await expect.element(page.getByTestId('members-only-note')).toBeVisible();
		await vi.waitFor(() => {
			const sources = [...document.querySelectorAll('img')]
				.map((img) => decodeURIComponent(img.getAttribute('src') ?? ''))
				.filter((src) => src.includes(cid));
			expect(sources.length).toBeGreaterThan(0);
			for (const src of sources)
				expect(src).toBe(`/groups/${GROUP.did}/events/${ALICE}/3kswim/picture/${cid}`);
		});
	});

	it('says why in a notice below the editor when the server refuses, and keeps what was typed', async () => {
		const words = "This group's calendar isn't members-only anymore, so atmo won't save changes.";
		mocks.saveOwnMembersOnlyEvent.mockImplementationOnce(async () => error(409, words));
		render(EditMemberEventPage, { data: data() } as never);
		await save().click();
		await expect.element(page.getByRole('alert').filter({ hasText: words })).toBeVisible();
		await expect
			.element(page.getByRole('textbox', { name: 'Event name' }))
			.toHaveTextContent('Dawn swim');
	});
});

describe("asking to write one's own events in groups", () => {
	it('offers the permission, asks for exactly that, and shows no editor', async () => {
		render(EditMemberEventPage, {
			data: {
				pageTitle: 'Edit event',
				group: GROUP,
				view: 'allow-editing',
				did: ALICE,
				access: 'ask',
				spacesServer: null
			}
		} as never);
		await expect.element(page.getByRole('textbox', { name: 'Event name' })).not.toBeInTheDocument();
		await page.getByRole('button', { name: 'Allow editing your events' }).click();
		const { MEMBER_EVENT_SCOPES } = await import('#lib/groups/scopes.js');
		expect(mocks.requestPermissions.mock.calls[0]?.[0]).toEqual([...MEMBER_EVENT_SCOPES]);
	});
});
