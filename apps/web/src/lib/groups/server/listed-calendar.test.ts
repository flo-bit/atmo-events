import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallerSession } from '#lib/private-events/server/caller.js';
import { forgetListedCalendarKinds, listedCalendarKind } from './listed-calendar';

const get = vi.fn();
vi.mock('#lib/spaces/server/space-read.js', () => ({
	credentialSpaceReader: () => ({ get })
}));

const POLICY = 'com.atproto.space.policy';
const CALENDAR = {
	authority: 'did:plc:group',
	type: 'community.lexicon.calendar.collection',
	key: 'self'
};
const person = (did: string) => ({ did, scope: 'atproto', handle: vi.fn() }) as CallerSession;
const published = (type: string) => ({ value: { $type: POLICY, policy: { $type: type } } });

beforeEach(() => {
	forgetListedCalendarKinds();
	get.mockReset();
	vi.spyOn(console, 'info').mockImplementation(() => {});
});

describe('listedCalendarKind', () => {
	it('reads the policy the authority publishes in the space, with the caller’s credential', async () => {
		get.mockResolvedValue(published('org.atgrp.policy'));
		expect(await listedCalendarKind(person('did:plc:bob'), CALENDAR)).toBe('group');
		expect(get).toHaveBeenCalledWith({
			space: 'at:space/did:plc:group/community.lexicon.calendar.collection/self',
			repo: 'did:plc:group',
			collection: POLICY,
			rkey: 'self'
		});
	});

	it('asks once per caller and space, for calls made together and for a minute after', async () => {
		get.mockResolvedValue(published('com.atproto.memberspace.policy'));
		const bob = person('did:plc:bob');
		const together = await Promise.all([
			listedCalendarKind(bob, CALENDAR),
			listedCalendarKind(bob, CALENDAR)
		]);
		expect(together).toEqual(['not-group', 'not-group']);
		expect(await listedCalendarKind(bob, CALENDAR)).toBe('not-group');
		expect(get).toHaveBeenCalledTimes(1);
		// Another person's answer is their own.
		await listedCalendarKind(person('did:plc:alice'), CALENDAR);
		expect(get).toHaveBeenCalledTimes(2);
	});

	it('keeps no answer it could not read, so the next call asks again', async () => {
		get.mockRejectedValueOnce(new Error('503'));
		get.mockResolvedValueOnce(published('org.atgrp.policy'));
		const bob = person('did:plc:bob');
		expect(await listedCalendarKind(bob, CALENDAR)).toBe('unknown');
		expect(await listedCalendarKind(bob, CALENDAR)).toBe('group');
	});
});
