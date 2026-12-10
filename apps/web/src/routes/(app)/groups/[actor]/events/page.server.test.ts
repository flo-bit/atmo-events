import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';

const mocks = vi.hoisted(() => ({
	groupView: vi.fn(),
	getEventRecordFromContrail: vi.fn(),
	requireGroupWriter: vi.fn(),
	calendarSpaceState: vi.fn(),
	readMembersOnlyEventAsGroup: vi.fn(),
	calendarOnApproval: vi.fn(),
	callerSession: vi.fn()
}));
vi.mock('#lib/groups/server/context.js', async (importActual) => ({
	...(await importActual<typeof import('#lib/groups/server/context.js')>()),
	groupView: mocks.groupView,
	requireGroupWriter: mocks.requireGroupWriter
}));
vi.mock('#lib/groups/server/group-events.js', () => ({
	calendarSpaceState: mocks.calendarSpaceState,
	readMembersOnlyEventAsGroup: mocks.readMembersOnlyEventAsGroup,
	calendarOnApproval: mocks.calendarOnApproval
}));
vi.mock('#lib/private-events/server/caller.js', () => ({ callerSession: mocks.callerSession }));
vi.mock('#lib/contrail/index.js', () => ({ getServerClient: () => ({}) }));
vi.mock('#lib/contrail.js', () => ({
	getEventRecordFromContrail: mocks.getEventRecordFromContrail,
	flattenEventRecord: (record: unknown) => record
}));

import { load as newEvent } from './new/+page.server';
import { load as editEvent } from './[rkey]/edit/+page.server';

const GROUP = 'did:plc:group';
const request = () =>
	({
		params: { actor: GROUP, rkey: 'r' },
		locals: { did: 'did:plc:alice' },
		setHeaders: vi.fn()
	}) as never;

const linked = (post: boolean) => ({
	roleRefused: false,
	did: GROUP,
	handle: 'knit.example',
	name: 'Knitters',
	linked: { meta: { profile: null, public: true }, listed: false, can: { post } }
});

beforeEach(() => {
	vi.resetAllMocks();
	Object.assign(env, { GROUP_HOST_URL: 'https://host.example' });
	mocks.getEventRecordFromContrail.mockResolvedValue({ name: 'Meet' });
});

describe('posting and editing as the group', () => {
	it('opens the editor for a link whose scope posts', async () => {
		mocks.groupView.mockResolvedValue(linked(true));
		expect(await newEvent(request())).toMatchObject({ group: { did: GROUP }, postsPublic: true });
		expect(await editEvent(request())).toMatchObject({
			eventData: { name: 'Meet' },
			placement: 'everyone'
		});
	});

	it.each([
		['Post an event', newEvent],
		['Edit', editEvent]
	])(
		"sends to the group's page, which says why, a person whose link was just dropped for their role (%s)",
		async (_page, load) => {
			mocks.groupView.mockResolvedValue({ ...linked(true), linked: null, roleRefused: true });
			await expect((load as (e: never) => Promise<unknown>)(request())).rejects.toMatchObject({
				status: 303,
				location: `/groups/${GROUP}?link=no-posting`
			});
		}
	);

	it('is the same 404 without a working link', async () => {
		mocks.groupView.mockResolvedValue({ ...linked(true), linked: null });
		for (const load of [newEvent, editEvent]) {
			await expect((load as (e: never) => Promise<unknown>)(request())).rejects.toMatchObject({
				status: 404
			});
		}
	});

	it("answers 404, rather than opening an empty editor, for an event the group doesn't have", async () => {
		mocks.groupView.mockResolvedValue(linked(true));
		mocks.getEventRecordFromContrail.mockResolvedValueOnce(null);
		await expect(editEvent(request())).rejects.toMatchObject({
			status: 404,
			body: { message: 'Event not found' }
		});
		mocks.getEventRecordFromContrail.mockRejectedValueOnce(new Error('index down'));
		await expect(editEvent(request())).rejects.toMatchObject({
			status: 404,
			body: { message: 'Event not found' }
		});
	});
});

describe('members-only events, from the editor', () => {
	const admin = (can: Record<string, boolean>) => ({
		...linked(true),
		linked: { ...linked(true).linked, can: { post: true, ...can } }
	});

	beforeEach(() => {
		mocks.requireGroupWriter.mockResolvedValue({ did: GROUP, handle: vi.fn() });
	});

	it.each([
		[
			'on, and the link may post them',
			'ready',
			{ turnOnMembersOnly: true, membersOnly: true },
			null
		],
		['not turned on', 'missing', { turnOnMembersOnly: true }, 'Turn them on'],
		[
			'on, before the link was approved once more',
			'ready',
			{ turnOnMembersOnly: true },
			'approve at the group host'
		],
		['readable by anyone', 'readable', { membersOnly: true }, 'more than its members']
	])('offers members only, or says why not, when they are %s', async (_, state, can, words) => {
		mocks.groupView.mockResolvedValue(admin(can));
		mocks.calendarSpaceState.mockResolvedValue(state);
		const data = (await newEvent(request())) as { membersOnlyUnavailable: string | null };
		if (words === null) expect(data.membersOnlyUnavailable).toBeNull();
		else expect(data.membersOnlyUnavailable).toContain(words);
	});

	it('says to approve once more only when approving again would let a link approved before they were on post them', async () => {
		const person = { did: 'did:plc:alice', scope: 'atproto' };
		mocks.groupView.mockResolvedValue(admin({}));
		mocks.callerSession.mockResolvedValue(person);
		const why = async (state: string | null) => {
			mocks.calendarOnApproval.mockResolvedValue(state);
			return ((await newEvent(request())) as { membersOnlyUnavailable: string })
				.membersOnlyUnavailable;
		};
		expect(await why('ready')).toContain('one more approval');
		for (const state of ['no-role', null]) expect(await why(state)).toContain("doesn't let you");
		// With their own sign-in; the link itself may not read the calendar.
		expect(mocks.calendarOnApproval).toHaveBeenCalledWith(person, GROUP);
		expect(mocks.calendarSpaceState).not.toHaveBeenCalled();
	});

	it('opens a members-only event to edit, read whole as the group, where the index has none', async () => {
		mocks.groupView.mockResolvedValue(admin({ membersOnly: true }));
		mocks.getEventRecordFromContrail.mockResolvedValue(null);
		const stored = (value: Record<string, unknown>) =>
			mocks.readMembersOnlyEventAsGroup.mockResolvedValue({
				uri: 'u',
				cid: 'c',
				collection: 'community.lexicon.calendar.event',
				rkey: 'r',
				value: { $type: 'community.lexicon.calendar.event', ...value }
			});
		stored({
			name: 'Supper',
			createdAt: '2026-11-01T00:00:00.000Z',
			startsAt: '2099-01-01T18:00:00.000Z',
			poster: 'kept'
		});
		expect(await editEvent(request())).toMatchObject({
			placement: 'members',
			eventData: { name: 'Supper', poster: 'kept', did: GROUP, rkey: 'r' }
		});
		// Nothing there, or nothing that is a valid event, as another app sharing the calendar may write.
		mocks.readMembersOnlyEventAsGroup.mockResolvedValue(null);
		await expect(editEvent(request())).rejects.toMatchObject({ status: 404 });
		stored({ name: 'No start or date' });
		await expect(editEvent(request())).rejects.toMatchObject({ status: 404 });
	});

	it('edits a public event as public', async () => {
		mocks.groupView.mockResolvedValue(admin({ membersOnly: true }));
		expect(await editEvent(request())).toMatchObject({ placement: 'everyone' });
		expect(mocks.readMembersOnlyEventAsGroup).not.toHaveBeenCalled();
	});
});
