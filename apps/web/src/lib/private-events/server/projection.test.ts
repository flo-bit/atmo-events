import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { privateEventSpace } from '../ids';
import type { CallerSession } from './caller';

/** The package, as atmo's access check sees it. */
const runtime = {
	getAccess: vi.fn(),
	authorizeSpace: vi.fn()
};
const pds = {
	delegation: vi.fn(async () => 'delegation'),
	exchange: vi.fn(async () => ({ transport: true })),
	policy: vi.fn<() => Promise<unknown>>()
};
vi.mock('@atmo-dev/contrail-spaces/worker', () => {
	class SpacesRuntimeError extends Error {
		constructor(
			readonly code: string,
			readonly status: number,
			message?: string,
			readonly outcome = 'unavailable'
		) {
			super(message);
		}
	}
	return {
		SpacesRuntimeError,
		createSpacesWorker: () => ({ integrated: () => runtime })
	};
});
vi.mock('@atmo-dev/contrail-spaces', () => {
	class SpaceProtocolError extends Error {}
	return {
		SpaceProtocolError,
		SpaceIdentityResolver: class {
			resolvePds = async () => 'https://host-pds.example.com';
			resolveKemKey = async () => 'did:key:zkem';
		},
		authorizeSpaceSync: () => pds.exchange(),
		getPublishedSpacePolicy: () => pds.policy()
	};
});
vi.mock('@atmo-dev/contrail-spaces/consumer', () => ({
	getDelegationToken: () => pds.delegation()
}));

const { inSpace, NotLetIn, projectionOn } = await import('./projection');
const { SpacesRuntimeError } = await import('@atmo-dev/contrail-spaces/worker');

const HOST = 'did:plc:hosthosthosthosthosthost';
const GUEST = 'did:plc:guestguestguestguestgues';
const SPACE = privateEventSpace(HOST, '3lzzzzzzzzzzz');
const guest = { did: GUEST, scope: '', handle: vi.fn() } as unknown as CallerSession;
const PRIVATE = { $type: 'com.atproto.memberspace.policy', publishPolicy: true };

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

describe('inSpace', () => {
	it('reads at once for someone who holds a grant, without asking any PDS', async () => {
		runtime.getAccess.mockResolvedValue({ read: true });
		expect(await inSpace(guest, SPACE, async () => 'read')).toBe('read');
		expect(pds.delegation).not.toHaveBeenCalled();
		expect(runtime.authorizeSpace).not.toHaveBeenCalled();
	});

	it('confirms access with their own delegation, after checking the space’s published policy', async () => {
		expect(await inSpace(guest, SPACE, async () => 'read')).toBe('read');
		expect(pds.policy).toHaveBeenCalledTimes(1);
		expect(runtime.authorizeSpace).toHaveBeenCalledWith(
			expect.objectContaining({
				userDid: GUEST,
				space: SPACE,
				delegation: 'delegation',
				wait: true
			})
		);
	});

	it('refuses a space that publishes its members, and grants nothing', async () => {
		pds.policy.mockResolvedValue({ ...PRIVATE, publishMembers: true });
		const read = vi.fn();
		await expect(inSpace(guest, SPACE, read)).rejects.toBeInstanceOf(NotLetIn);
		expect(runtime.authorizeSpace).not.toHaveBeenCalled();
		expect(read).not.toHaveBeenCalled();
	});

	it('turns the PDS refusing them into NotLetIn, and an outage into a throw', async () => {
		runtime.authorizeSpace.mockRejectedValueOnce(
			new SpacesRuntimeError('NotAMember', 403, undefined, 'refused' as never)
		);
		await expect(inSpace(guest, SPACE, async () => 'read')).rejects.toBeInstanceOf(NotLetIn);
		runtime.authorizeSpace.mockRejectedValueOnce(new SpacesRuntimeError('Unavailable', 503));
		const thrown = await inSpace(guest, SPACE, async () => 'read').catch((e) => e);
		expect(thrown).not.toBeInstanceOf(NotLetIn);
	});

	it('asks again once when a held grant turns out to be refused', async () => {
		runtime.getAccess.mockResolvedValue({ read: true });
		const read = vi
			.fn()
			.mockRejectedValueOnce(new SpacesRuntimeError('Refused', 403, undefined, 'refused' as never))
			.mockResolvedValueOnce('read');
		expect(await inSpace(guest, SPACE, read)).toBe('read');
		expect(runtime.authorizeSpace).toHaveBeenCalledTimes(1);
	});
});

describe('projectionOn', () => {
	it('is on only with the flag, the database and the key', () => {
		const e = env as unknown as Record<string, unknown>;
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
		e.SPACES_CREDENTIAL_ENCRYPTION_KEY = 'key';
		expect(projectionOn()).toBe(true);
		for (const k of [
			'PRIVATE_EVENTS_PROJECTION',
			'SPACES_DB',
			'SPACES_CREDENTIAL_ENCRYPTION_KEY'
		]) {
			delete e[k];
		}
		error.mockRestore();
	});
});
