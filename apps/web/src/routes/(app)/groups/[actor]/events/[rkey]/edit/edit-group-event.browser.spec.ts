import { afterEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { error } from '@sveltejs/kit';
import { ROLE_REFUSED } from '#lib/groups/refusals.js';
import '../../../../../../../app.css';
import EditGroupEventPage from './+page.svelte';

const { mocks } = vi.hoisted(() => ({
	mocks: {
		putGroupEvent: vi.fn(async (): Promise<{ uri: string; cid: string }> => ({
			uri: 'at://x',
			cid: 'cid'
		})),
		putRecord: vi.fn()
	}
}));
// The page's writes go through SvelteKit remote functions, which a browser test has no server for.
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
vi.mock('@svelte-atproto/oauth/client', () => ({ requestPermissions: vi.fn() }));
vi.mock('#lib/atproto/auth.svelte.js', () => ({
	user: { isLoggedIn: true, did: 'did:plc:alice', canPostToBluesky: false },
	login: vi.fn(),
	logout: vi.fn(),
	signup: vi.fn(),
	authorizePreferredSocialClient: vi.fn(),
	authorizeMeetings: vi.fn()
}));

const GROUP = { did: 'did:plc:group', handle: 'swim.example', name: 'Harbour Swimmers' };

function data() {
	return {
		pageTitle: `Edit event - ${GROUP.name}`,
		group: GROUP,
		eventData: {
			name: 'Dawn swim',
			startsAt: '2099-01-01T06:00:00Z',
			endsAt: '2099-01-01T07:00:00Z',
			createdAt: '2029-01-01T00:00:00Z',
			did: GROUP.did,
			rkey: '3kswim',
			uri: `at://${GROUP.did}/community.lexicon.calendar.event/3kswim`,
			cid: 'cid'
		},
		rkey: '3kswim'
	};
}

const save = () => page.getByRole('button', { name: /^save changes/i });
const deleteEvent = () => page.getByRole('button', { name: 'Delete event' });

afterEach(() => {
	mocks.putGroupEvent.mockClear();
	mocks.putRecord.mockClear();
});

describe('a refused edit of a group event', () => {
	it('says why in a notice just below the editor, and keeps what was typed', async () => {
		mocks.putGroupEvent.mockImplementationOnce(async () => error(403, ROLE_REFUSED));
		render(EditGroupEventPage, { data: data() } as never);
		await save().click();

		const words =
			'You can no longer post as Harbour Swimmers. Ask an admin for a role that can post events.';
		const notice = page.getByRole('alert').filter({ hasText: words });
		await expect.element(notice).toBeVisible();
		// Below the form, and close to its last button.
		const button = deleteEvent().element().getBoundingClientRect();
		const below = notice.element().getBoundingClientRect();
		expect(below.top).toBeGreaterThanOrEqual(button.bottom);
		expect(below.top - button.bottom).toBeLessThan(80);
		await expect
			.element(page.getByRole('textbox', { name: 'Event name' }))
			.toHaveTextContent('Dawn swim');
		await expect.element(save()).toBeEnabled();
	});
});

describe("a members-only group event's cover", () => {
	const cid = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
	const cover = {
		role: 'thumbnail',
		content: { $type: 'blob', ref: { $link: cid }, mimeType: 'image/png', size: 1 },
		aspect_ratio: { width: 1, height: 1 }
	};

	it("shows from atmo's own route for the event, never a public CDN", async () => {
		const members = { ...data(), placement: 'members' };
		Object.assign(members.eventData, { media: [cover] });
		render(EditGroupEventPage, { data: members } as never);
		await expect.element(page.getByTestId('members-only-note')).toBeVisible();
		await vi.waitFor(() => {
			const sources = [...document.querySelectorAll('img')]
				.map((img) => decodeURIComponent(img.getAttribute('src') ?? ''))
				.filter((src) => src.includes(cid));
			expect(sources.length).toBeGreaterThan(0);
			for (const src of sources)
				expect(src).toBe(`/groups/${GROUP.did}/events/${GROUP.did}/3kswim/picture/${cid}`);
		});
	});

	it("is a public event's own, from the public CDN, when the event is public", async () => {
		const pub = data();
		Object.assign(pub.eventData, { media: [cover] });
		render(EditGroupEventPage, { data: pub } as never);
		await expect.element(page.getByRole('textbox', { name: 'Event name' })).toBeVisible();
		await vi.waitFor(() => {
			const sources = [...document.querySelectorAll('img')]
				.map((img) => img.getAttribute('src') ?? '')
				.filter((src) => src.includes(cid));
			expect(sources.length).toBeGreaterThan(0);
			for (const src of sources) expect(src).not.toContain('/picture/');
		});
	});
});

describe('local drafts on an edit of a group event', () => {
	it('keeps none: drafts are off here', async () => {
		localStorage.clear();
		render(EditGroupEventPage, { data: data() } as never);
		const name = page.getByRole('textbox', { name: 'Event name', exact: true });
		await expect.element(name).toBeVisible();
		await name.fill('Not kept');
		await new Promise((done) => setTimeout(done, 300));
		expect(
			Object.keys(localStorage).filter((key) => key.startsWith('atmo-kit:event-draft:'))
		).toEqual([]);
	});
});
