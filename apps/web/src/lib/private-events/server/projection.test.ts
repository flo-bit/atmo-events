import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { SpaceProtocolError } from '@atmo-dev/contrail-spaces';
import { SpacesRuntimeError, type SpacesWorkerOptions } from '@atmo-dev/contrail-spaces/worker';
import { GROUP_POLICY_TYPE } from '@atmo-dev/groups/ids';
import { calendarSpaceUri } from '#lib/groups/calendar.js';
import { EVENT_COLLECTION, privateEventSpace, RSVP_COLLECTION } from '../ids';
import type { CallerSession } from './caller';

/** The package, as atmo's access check sees it; its error classes are its own. */
const runtime = {
	getAccess: vi.fn(),
	authorizeSpace: vi.fn()
};
const pds = {
	delegation: vi.fn(async () => 'delegation'),
	exchange: vi.fn(async () => ({ transport: true })),
	policy: vi.fn<() => Promise<unknown>>()
};
/** What atmo made the package's worker with. The package's own check of it runs first, so a hook
 *  for a collection the projection doesn't hold fails here as it would in the Worker. */
const made: { options?: SpacesWorkerOptions } = {};
vi.mock('@atmo-dev/contrail-spaces/worker', async (real) => {
	const actual = await real<typeof import('@atmo-dev/contrail-spaces/worker')>();
	return {
		...actual,
		createSpacesWorker: (options: SpacesWorkerOptions) => {
			actual.createSpacesWorker(options);
			made.options = options;
			return { integrated: () => runtime };
		}
	};
});
vi.mock('@atmo-dev/contrail-spaces', async (real) => ({
	...(await real<typeof import('@atmo-dev/contrail-spaces')>()),
	SpaceIdentityResolver: class {
		resolvePds = async () => 'https://host-pds.example.com';
		resolveKemKey = async () => 'did:key:zkem';
	},
	authorizeSpaceSync: () => pds.exchange(),
	getPublishedSpacePolicy: () => pds.policy()
}));
vi.mock('@atmo-dev/contrail-spaces/consumer', () => ({
	getDelegationToken: () => pds.delegation()
}));

const { inSpace, NotLetIn, projection, projectionOn } = await import('./projection');
const { eventForProjection } = await import('./projection-record');

const HOST = 'did:plc:hosthosthosthosthosthost';
const GUEST = 'did:plc:guestguestguestguestgues';
const SPACE = privateEventSpace(HOST, '3lzzzzzzzzzzz');
const guest = { did: GUEST, scope: '', handle: vi.fn() } as unknown as CallerSession;
const PRIVATE = { $type: 'com.atproto.memberspace.policy', publishPolicy: true };
const refused = () => new SpacesRuntimeError('NotAMember', 403, undefined, 'refused');

beforeEach(() => {
	runtime.getAccess.mockReset();
	runtime.getAccess.mockResolvedValue({ read: false });
	runtime.authorizeSpace.mockReset();
	runtime.authorizeSpace.mockResolvedValue({ space: SPACE, generation: 1, accessExpiresAt: '' });
	pds.delegation.mockClear();
	pds.exchange.mockClear();
	pds.policy.mockReset();
	pds.policy.mockResolvedValue(PRIVATE);
});

describe('the package’s worker', () => {
	it('is given the event cleaner for events, and nothing for answers', () => {
		projection();
		expect(made.options?.prepareRecord).toEqual({ [EVENT_COLLECTION]: eventForProjection });
		expect(made.options?.prepareRecord).not.toHaveProperty(RSVP_COLLECTION);
		// Still checked against the lexicon after cleaning.
		expect(made.options?.projection.collections.event).toMatchObject({ validate: true });
	});
});

describe('inSpace', () => {
	it('reads at once for someone who holds a grant, without asking any PDS', async () => {
		runtime.getAccess.mockResolvedValue({ read: true });
		expect(await inSpace(guest, SPACE, async () => 'read')).toBe('read');
		expect(pds.delegation).not.toHaveBeenCalled();
		expect(runtime.authorizeSpace).not.toHaveBeenCalled();
	});

	it('confirms access with their own delegation, after checking the space’s published policy', async () => {
		expect(await inSpace(guest, SPACE, async () => 'read')).toBe('read');
		expect(runtime.authorizeSpace).toHaveBeenCalledWith(
			expect.objectContaining({
				userDid: GUEST,
				space: SPACE,
				delegation: 'delegation',
				wait: true
			})
		);
		const [policyRead] = pds.policy.mock.invocationCallOrder;
		const [authorized] = runtime.authorizeSpace.mock.invocationCallOrder;
		expect(policyRead).toBeLessThan(authorized);
	});

	it('refuses a space that publishes its members, and grants nothing', async () => {
		pds.policy.mockResolvedValue({ ...PRIVATE, publishMembers: true });
		const read = vi.fn();
		await expect(inSpace(guest, SPACE, read)).rejects.toBeInstanceOf(NotLetIn);
		expect(runtime.authorizeSpace).not.toHaveBeenCalled();
		expect(read).not.toHaveBeenCalled();
	});

	it.each([
		['on', 'true', 'did:plc:groupongroupongroupongro'],
		['off', undefined, 'did:plc:groupoffgroupoffgroupoff']
	])('never lets anyone into a group’s calendar, with groups %s', async (_, setting, group) => {
		const groups = env.GROUPS;
		Object.assign(env, { GROUPS: setting });
		try {
			pds.policy.mockResolvedValue({ $type: GROUP_POLICY_TYPE });
			const read = vi.fn();
			await expect(inSpace(guest, calendarSpaceUri(group), read)).rejects.toBeInstanceOf(NotLetIn);
			expect(pds.policy).toHaveBeenCalledTimes(1);
			expect(runtime.authorizeSpace).not.toHaveBeenCalled();
			expect(read).not.toHaveBeenCalled();
		} finally {
			Object.assign(env, { GROUPS: groups });
		}
	});

	it('remembers a group’s calendar, so the next load asks no PDS about it', async () => {
		pds.policy.mockResolvedValue({ $type: GROUP_POLICY_TYPE });
		const calendar = calendarSpaceUri('did:plc:groupnextgroupnextgroupne');
		await expect(inSpace(guest, calendar, vi.fn())).rejects.toBeInstanceOf(NotLetIn);
		pds.delegation.mockClear();
		pds.exchange.mockClear();
		pds.policy.mockClear();
		const other = { ...guest, did: HOST } as CallerSession;
		await expect(inSpace(other, calendar, vi.fn())).rejects.toBeInstanceOf(NotLetIn);
		expect(pds.delegation).not.toHaveBeenCalled();
		expect(pds.exchange).not.toHaveBeenCalled();
		expect(pds.policy).not.toHaveBeenCalled();
		expect(runtime.authorizeSpace).not.toHaveBeenCalled();
	});

	it('lets no one in while the space’s policy is unread, and passes that on', async () => {
		const outage = new SpaceProtocolError(503, 'Unavailable');
		pds.policy.mockRejectedValue(outage);
		await expect(inSpace(guest, SPACE, async () => 'read')).rejects.toBe(outage);
		expect(runtime.authorizeSpace).not.toHaveBeenCalled();
	});

	it('turns the PDS refusing them into NotLetIn, and passes an outage on as it is', async () => {
		runtime.authorizeSpace.mockRejectedValueOnce(refused());
		await expect(inSpace(guest, SPACE, async () => 'read')).rejects.toBeInstanceOf(NotLetIn);
		const outage = new SpacesRuntimeError('Unavailable', 503);
		runtime.authorizeSpace.mockRejectedValueOnce(outage);
		await expect(inSpace(guest, SPACE, async () => 'read')).rejects.toBe(outage);
	});

	it('asks once more with rediscovery for a space the projection had hidden', async () => {
		runtime.authorizeSpace.mockRejectedValueOnce(
			new SpacesRuntimeError('RediscoveryRequired', 409)
		);
		expect(await inSpace(guest, SPACE, async () => 'read')).toBe('read');
		expect(runtime.authorizeSpace).toHaveBeenCalledTimes(2);
		expect(runtime.authorizeSpace.mock.calls[0][0]).not.toHaveProperty('rediscover');
		expect(runtime.authorizeSpace).toHaveBeenLastCalledWith(
			expect.objectContaining({ rediscover: true })
		);
	});

	it.each([
		['refused', refused()],
		[
			'without a credential',
			new SpacesRuntimeError('CredentialMissing', 503, undefined, 'reauthorize')
		]
	])('confirms access again, once, when a held grant turns out %s', async (_, failure) => {
		runtime.getAccess.mockResolvedValue({ read: true });
		const read = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce('read');
		expect(await inSpace(guest, SPACE, read)).toBe('read');
		expect(runtime.authorizeSpace).toHaveBeenCalledTimes(1);
		expect(read).toHaveBeenCalledTimes(2);
	});
});

describe('projectionOn', () => {
	const e = env as unknown as Record<string, unknown>;
	afterEach(() => {
		for (const k of [
			'PRIVATE_EVENTS_PROJECTION',
			'SPACES_DB',
			'SPACES_CREDENTIAL_ENCRYPTION_KEY'
		]) {
			delete e[k];
		}
		vi.restoreAllMocks();
	});

	it('is on only with the flag, the database and the key', () => {
		expect(projectionOn()).toBe(false);
		e.PRIVATE_EVENTS_PROJECTION = 'on';
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		expect(projectionOn()).toBe(false);
		expect(error).toHaveBeenCalledTimes(1);
		// The key without the database, as wrangler.jsonc ships with SPACES_DB commented out:
		// still live, and said only once.
		e.SPACES_CREDENTIAL_ENCRYPTION_KEY = 'key';
		expect(projectionOn()).toBe(false);
		expect(error).toHaveBeenCalledTimes(1);
		e.SPACES_DB = {};
		expect(projectionOn()).toBe(true);
	});
});
