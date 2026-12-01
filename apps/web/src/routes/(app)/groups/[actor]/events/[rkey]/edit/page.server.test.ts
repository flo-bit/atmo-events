import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';

const mocks = vi.hoisted(() => ({ groupView: vi.fn() }));
vi.mock('#lib/groups/server/context.js', async (importActual) => ({
	...(await importActual<typeof import('#lib/groups/server/context.js')>()),
	groupView: mocks.groupView
}));
vi.mock('#lib/contrail.js', () => ({
	flattenEventRecord: vi.fn(),
	getEventRecordFromContrail: vi.fn()
}));
vi.mock('#lib/contrail/index.js', () => ({ getServerClient: () => ({}) }));

import { load } from './+page.server';

const GROUP = 'did:plc:group';
const ALICE = 'did:plc:alice';
const request = () =>
	({
		params: { actor: GROUP, rkey: 'e1' },
		locals: { did: ALICE },
		setHeaders: vi.fn()
	}) as unknown as Parameters<typeof load>[0];

/** A group as a person sees it with no working link. */
const view = (state: object) => ({
	did: GROUP,
	handle: 'knit.example',
	name: 'Knitters',
	linked: null,
	hasLink: false,
	roleRefused: false,
	...state
});

beforeEach(() => {
	vi.resetAllMocks();
	Object.assign(env, { GROUP_HOST_URL: 'https://host.example' });
});

describe('the form to edit a group event', () => {
	it.each([
		['kept because the host will not show the group', { hasLink: true, hidden: true }],
		['kept while the host could not be reached', { hasLink: true, unreachable: true }],
		['that stopped working', { hasLink: true, relink: true }]
	])('goes to the group page, not a 404, for a link %s', async (_why, state) => {
		mocks.groupView.mockResolvedValue(view(state));
		await expect(load(request())).rejects.toMatchObject({
			status: 303,
			location: `/groups/${GROUP}`
		});
	});

	it("still says why, on the group's page, when the link was dropped for the role", async () => {
		mocks.groupView.mockResolvedValue(view({ roleRefused: true }));
		await expect(load(request())).rejects.toMatchObject({
			status: 303,
			location: `/groups/${GROUP}?link=no-posting`
		});
	});

	it('is a 404 to someone with no link', async () => {
		mocks.groupView.mockResolvedValue(view({}));
		await expect(load(request())).rejects.toMatchObject({ status: 404 });
	});
});
