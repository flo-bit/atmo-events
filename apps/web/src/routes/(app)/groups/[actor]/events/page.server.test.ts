import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';

const mocks = vi.hoisted(() => ({ groupView: vi.fn(), getEventRecordFromContrail: vi.fn() }));
vi.mock('#lib/groups/server/context.js', async (importActual) => ({
	...(await importActual<typeof import('#lib/groups/server/context.js')>()),
	groupView: mocks.groupView
}));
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
		expect(await newEvent(request())).toMatchObject({ group: { did: GROUP } });
		expect(await editEvent(request())).toMatchObject({ eventData: { name: 'Meet' } });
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
