import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GroupsError, type GroupMeta } from '@atmo-dev/groups';

const mocks = vi.hoisted(() => ({ readMeta: vi.fn(), roles: vi.fn() }));
vi.mock('./projection', () => ({
	groupIndex: (origin: string) => origin,
	indexedMeta: mocks.readMeta,
	indexedRoles: mocks.roles
}));
import {
	isAmbiguousDenial,
	isPermissionRefusal,
	readMetaAsPerson,
	readRolesAsPerson
} from './person';

const GROUP = { did: 'did:plc:group', origin: 'https://host.example' };
const ALICE = { did: 'did:plc:alice', scope: 'atproto', handle: vi.fn() };
const CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';

const meta = (over: Partial<GroupMeta> = {}): GroupMeta => ({
	did: GROUP.did,
	name: 'Knitters',
	joinPolicy: 'open',
	publicRead: false,
	...over
});

beforeEach(() => vi.resetAllMocks());

describe('a group read with the person’s own access', () => {
	it('reads it at the origin already checked, as a page shows it', async () => {
		mocks.readMeta.mockResolvedValue(
			meta({
				description: 'Yarn',
				website: 'https://knit.example/',
				avatar: { cid: CID, mimeType: 'image/png', size: 10 }
			})
		);
		expect(await readMetaAsPerson(ALICE, GROUP)).toEqual({
			profile: {
				name: 'Knitters',
				description: 'Yarn',
				website: 'https://knit.example/',
				avatar: { cid: CID, type: 'image/png' }
			},
			public: false,
			joinPolicy: 'open'
		});
		expect(mocks.readMeta).toHaveBeenCalledWith(GROUP.origin, GROUP.did, ALICE);
	});

	it('has no profile without a name, and no description, website or picture it was not given', async () => {
		mocks.readMeta.mockResolvedValue(meta({ name: null, publicRead: true }));
		expect(await readMetaAsPerson(ALICE, GROUP)).toMatchObject({ profile: null, public: true });
		mocks.readMeta.mockResolvedValue(meta());
		expect((await readMetaAsPerson(ALICE, GROUP)).profile).toEqual({
			name: 'Knitters',
			description: null
		});
	});

	it('shows no picture whose CID this site would not serve', async () => {
		mocks.readMeta.mockResolvedValue(
			meta({ avatar: { cid: 'not-a-cid', mimeType: 'image/png', size: 10 } })
		);
		expect((await readMetaAsPerson(ALICE, GROUP)).profile).not.toHaveProperty('avatar');
	});

	it('reads a group whose config names a policy the spec does not as approving its members, as the host does', async () => {
		mocks.readMeta.mockResolvedValue(meta({ joinPolicy: null }));
		expect((await readMetaAsPerson(ALICE, GROUP)).joinPolicy).toBe('approval');
	});

	it('throws when the host does not let them read it', async () => {
		const denied = new GroupsError('refused', 'no', { reason: 'no-permission' });
		mocks.readMeta.mockRejectedValue(denied);
		await expect(readMetaAsPerson(ALICE, GROUP)).rejects.toBe(denied);
	});
});

it('passes the pinned host and caller to the membership index', async () => {
	mocks.roles.mockResolvedValue(['member']);
	expect(await readRolesAsPerson(ALICE, GROUP)).toEqual(['member']);
	expect(mocks.roles).toHaveBeenCalledWith(GROUP.origin, GROUP, ALICE);
});
describe('telling refusals apart', () => {
	const error = (...args: ConstructorParameters<typeof GroupsError>) => new GroupsError(...args);

	it('reads a missing permission as one to ask again for', () => {
		for (const name of ['ScopeMissingError', 'ScopeMissing']) {
			const refused = error('reauthorize', 'x', { reason: 'no-permission', error: name });
			expect(isPermissionRefusal(refused)).toBe(true);
			expect(isAmbiguousDenial(refused)).toBe(false);
		}
	});

	it('does not read an app the space does not take as one, since asking again would not change it', () => {
		const refused = error('refused', 'x', {
			reason: 'app-not-authorized',
			error: 'AppNotAuthorized'
		});
		expect(isPermissionRefusal(refused)).toBe(false);
		expect(isAmbiguousDenial(refused)).toBe(false);
	});

	it('does not read a refusal of the person, a dead session or an outage as one', () => {
		expect(isPermissionRefusal(error('refused', 'x', { reason: 'no-permission' }))).toBe(false);
		expect(isPermissionRefusal(error('reauthorize', 'x'))).toBe(false);
		expect(isPermissionRefusal(error('unavailable', 'x'))).toBe(false);
		expect(isPermissionRefusal(new Error('x'))).toBe(false);
	});

	it('cannot tell from a space said to be not there, which a PDS also answers when it could not reach the host', () => {
		expect(isAmbiguousDenial(error('refused', 'x', { reason: 'space-not-found' }))).toBe(true);
		expect(isAmbiguousDenial(error('refused', 'x', { reason: 'no-permission' }))).toBe(false);
		expect(isAmbiguousDenial(error('unavailable', 'x'))).toBe(false);
	});
});
