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
