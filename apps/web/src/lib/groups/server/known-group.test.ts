import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';

const mocks = vi.hoisted(() => ({ isDeclared: vi.fn(), readCachedProfiles: vi.fn() }));
vi.mock('./group', () => mocks);
vi.mock('./sign-in', () => ({ hasGroupSession: vi.fn() }));

import { groupHost, groupHostName } from './known-group';

const GROUP = 'did:plc:group';
const KEPT = new Map([[GROUP, { name: 'Knitters', description: null, handle: 'knit.example' }]]);

beforeEach(() => {
	vi.resetAllMocks();
	Object.assign(env, { GROUP_HOST_URL: 'https://host.example' });
	mocks.isDeclared.mockResolvedValue(true);
	mocks.readCachedProfiles.mockResolvedValue(KEPT);
});

describe("a group's name, as an event's host", () => {
	it('is the name kept here for a group the index lists, and none when none is kept', async () => {
		expect(await groupHostName(GROUP)).toBe('Knitters');
		expect(mocks.isDeclared).toHaveBeenCalledWith(GROUP);
		mocks.readCachedProfiles.mockResolvedValue(new Map());
		expect(await groupHostName(GROUP)).toBeNull();
	});

	it('is none with groups off, and nothing is read', async () => {
		Reflect.deleteProperty(env, 'GROUP_HOST_URL');
		expect(await groupHostName(GROUP)).toBeNull();
		expect(mocks.isDeclared).not.toHaveBeenCalled();
		expect(mocks.readCachedProfiles).not.toHaveBeenCalled();
	});

	it('is none for an account the index does not list, whatever name is kept for it', async () => {
		mocks.isDeclared.mockResolvedValue(false);
		expect(await groupHostName(GROUP)).toBeNull();
	});

	it('is none, rather than a failed page, when the index cannot say', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		mocks.isDeclared.mockRejectedValue(new Error('index down'));
		expect(await groupHostName(GROUP)).toBeNull();
	});
});

describe('a group as an event page knows it', () => {
	it('is there for a group the index lists, with or without a name kept, and none for any other', async () => {
		expect(await groupHost(GROUP)).toEqual({ name: 'Knitters' });
		mocks.readCachedProfiles.mockResolvedValue(new Map());
		expect(await groupHost(GROUP)).toEqual({ name: null });
		mocks.isDeclared.mockResolvedValue(false);
		expect(await groupHost(GROUP)).toBeNull();
	});

	it('is none with groups off, and nothing is read', async () => {
		Reflect.deleteProperty(env, 'GROUP_HOST_URL');
		expect(await groupHost(GROUP)).toBeNull();
		expect(mocks.isDeclared).not.toHaveBeenCalled();
	});
});
