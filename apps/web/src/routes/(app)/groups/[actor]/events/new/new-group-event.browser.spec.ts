import { afterEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { error } from '@sveltejs/kit';
import { ROLE_REFUSED } from '#lib/groups/refusals.js';
import '../../../../../../app.css';
import NewGroupEventPage from './+page.svelte';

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
		pageTitle: `New event - ${GROUP.name}`,
		group: GROUP,
		rkey: '3knewevent'
	};
}

const eventName = () => page.getByRole('textbox', { name: 'Event name' });
const publish = () => page.getByRole('button', { name: /^publish/i });

async function typeName(name: string) {
	await eventName().click();
	await userEvent.keyboard(name);
}

afterEach(() => {
	mocks.putGroupEvent.mockClear();
	mocks.putRecord.mockClear();
});

describe('a refused group event', () => {
	it('says why in a notice just below Publish, and keeps what was typed', async () => {
		mocks.putGroupEvent.mockImplementationOnce(async () => error(403, ROLE_REFUSED));
		render(NewGroupEventPage, { data: data() } as never);
		await typeName('Dawn swim');
		await publish().click();

		const words =
			'You can no longer post as Harbour Swimmers. Ask an admin for a role that can post events.';
		const notice = page.getByRole('alert').filter({ hasText: words });
		await expect.element(notice).toBeVisible();
		// Below the form, and close to the button that was pressed.
		const button = publish().element().getBoundingClientRect();
		const below = notice.element().getBoundingClientRect();
		expect(below.top).toBeGreaterThanOrEqual(button.bottom);
		expect(below.top - button.bottom).toBeLessThan(80);
		await expect.element(eventName()).toHaveTextContent('Dawn swim');
		await expect.element(publish()).toBeEnabled();
	});
});
