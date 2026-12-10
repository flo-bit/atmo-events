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

function data(overrides: { postsPublic?: boolean; membersOnlyUnavailable?: string | null } = {}) {
	return {
		pageTitle: `New event - ${GROUP.name}`,
		group: GROUP,
		rkey: '3knewevent',
		postsPublic: true,
		membersOnlyUnavailable: null,
		...overrides
	};
}

const MEMBERS_ONLY_HELP =
	"Only the group's members can see it, and it can't be made public later. It has no image or repeats.";
const NOT_TURNED_ON =
	"Members-only events aren't turned on for this group. Turn them on from its page.";
const NO_PUBLIC = "Your role in this group doesn't let you post public events.";

const choice = (name: string) => page.getByRole('radio', { name, exact: true });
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

describe("choosing who can see a group event in the editor's switch", () => {
	it('offers Public, Unlisted and Members only', async () => {
		render(NewGroupEventPage, { data: data() } as never);
		await expect.element(choice('Public')).toBeChecked();
		await expect.element(choice('Unlisted')).toBeVisible();
		await expect.element(choice('Members only')).toBeEnabled();

		await choice('Members only').click();
		await expect.element(choice('Members only')).toBeChecked();
		await expect.element(page.getByText(MEMBERS_ONLY_HELP)).toBeVisible();
	});

	it('shows Members only greyed out with the reason when it is not on, and it cannot be chosen', async () => {
		render(NewGroupEventPage, { data: data({ membersOnlyUnavailable: NOT_TURNED_ON }) } as never);
		await expect.element(choice('Members only')).toBeDisabled();
		await expect.element(choice('Members only')).toHaveAccessibleDescription(NOT_TURNED_ON);
		await expect.element(page.getByText(NOT_TURNED_ON)).toBeVisible();

		await choice('Members only').click({ force: true });
		await expect.element(choice('Public')).toBeChecked();
		await typeName('Dawn swim');
		await publish().click();
		await expect.poll(() => mocks.putGroupEvent).toHaveBeenCalled();
		expect(mocks.putGroupEvent.mock.calls[0]).not.toHaveProperty('0.placement');
	});

	it('starts on Members only for someone who may post only members-only events', async () => {
		render(NewGroupEventPage, { data: data({ postsPublic: false }) } as never);
		await expect.element(choice('Members only')).toBeChecked();
		await expect.element(choice('Public')).toBeDisabled();
		await expect.element(choice('Unlisted')).toBeDisabled();
		await expect.element(choice('Public')).toHaveAccessibleDescription(NO_PUBLIC);
	});

	it('shows no form, only the reasons, when nothing can be chosen', async () => {
		render(NewGroupEventPage, {
			data: data({ postsPublic: false, membersOnlyUnavailable: NOT_TURNED_ON })
		} as never);
		await expect.element(page.getByText(NOT_TURNED_ON)).toBeVisible();
		await expect.element(page.getByText(NO_PUBLIC)).toBeVisible();
		await expect.element(eventName()).not.toBeInTheDocument();
	});

	it("saves Members only to the group's members-only calendar, keeping what was typed across choices", async () => {
		render(NewGroupEventPage, { data: data() } as never);
		await typeName('Dawn swim');
		await choice('Members only').click();
		await choice('Unlisted').click();
		await choice('Members only').click();
		await expect.element(eventName()).toHaveTextContent('Dawn swim');

		await publish().click();
		await expect
			.poll(() => mocks.putGroupEvent)
			.toHaveBeenCalledWith(
				expect.objectContaining({
					groupDid: GROUP.did,
					placement: 'members',
					record: expect.objectContaining({ name: 'Dawn swim' })
				})
			);
		expect(mocks.putRecord).not.toHaveBeenCalled();
	});

	it.each([
		['Public', true],
		['Unlisted', false]
	] as const)(
		"saves %s to the group's public account, with discovery set to %s",
		async (label, showInDiscovery) => {
			render(NewGroupEventPage, { data: data() } as never);
			await choice('Members only').click();
			await typeName('Dawn swim');
			await choice(label).click();
			await expect.element(eventName()).toHaveTextContent('Dawn swim');

			await publish().click();
			await expect
				.poll(() => mocks.putGroupEvent)
				.toHaveBeenCalledWith(
					expect.objectContaining({
						groupDid: GROUP.did,
						record: expect.objectContaining({
							name: 'Dawn swim',
							preferences: expect.objectContaining({ showInDiscovery })
						})
					})
				);
			expect(mocks.putGroupEvent.mock.calls[0]).not.toHaveProperty('0.placement');
		}
	);
});

describe('who a group event is posted as', () => {
	it('says so just below Publish, lined up with it', async () => {
		render(NewGroupEventPage, { data: data() } as never);
		const line = page.getByText(`Posted as ${GROUP.name}, from its page.`);
		await expect.element(line).toBeVisible();
		const button = publish().element().getBoundingClientRect();
		const below = line.element().getBoundingClientRect();
		expect(below.top).toBeGreaterThanOrEqual(button.bottom);
		expect(below.top - button.bottom).toBeLessThan(40);
		expect(Math.abs(below.left - button.left)).toBeLessThan(1);
	});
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
