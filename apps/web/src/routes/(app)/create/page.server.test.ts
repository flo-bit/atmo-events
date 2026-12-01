import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ caller: vi.fn() }));
vi.mock('#lib/private-events/server/spaces-server.js', () => ({ spacesServer: () => null }));
vi.mock('#lib/private-events/server/caller.js', () => ({ callerSession: mocks.caller }));
const { load } = await import('./+page.server');

const locals = { did: 'did:plc:alice', session: null, client: {} };
const run = (path = '/create') =>
	load({ locals, url: new URL(path, 'https://atmo.example.com') } as never) as Promise<{
		hostAccess: unknown;
	}>;
/** Signed in, without the permission to host private events. */
const withoutHostGrant = { did: locals.did, scope: 'atproto' };

beforeEach(() => {
	mocks.caller.mockResolvedValue(null);
});

describe('asking for the permission to host on /create', () => {
	beforeEach(() => mocks.caller.mockResolvedValue(withoutHostGrant));

	it('is asked of someone without the permission yet', async () => {
		expect((await run()).hostAccess).toBe('ask');
	});
	it('says their server said no when they come back from asking without it', async () => {
		expect((await run(`/create?asked=${locals.did}`)).hostAccess).toBe('refused');
	});
	it('is asked again on a later visit, since nothing about the ask is kept', async () => {
		await run(`/create?asked=${locals.did}`);
		expect((await run()).hostAccess).toBe('ask');
	});
	it('is not asked of someone who holds it', async () => {
		mocks.caller.mockResolvedValue({
			did: locals.did,
			scope: `atproto ${(await import('#lib/private-events/scopes.js')).HOST_SCOPE}`
		});
		expect((await run()).hostAccess).toBeNull();
	});
	it('is asked when the session can’t be read, rather than offering Private that can’t be saved', async () => {
		mocks.caller.mockResolvedValue(null);
		expect((await run()).hostAccess).toBe('ask');
	});
});
