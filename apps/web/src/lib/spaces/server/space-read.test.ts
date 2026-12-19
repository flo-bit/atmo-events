import { testCredential } from './__fixtures__/credential';
import { fakeKemHost } from './__fixtures__/space-mac-host';
import * as CID from '@atcute/cid';
import { LtHash } from '@atproto/space';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	clearSpaceLookups,
	credentialSpaceReader,
	didSpaceHosts,
	isSpaceAccessDenied,
	type SpaceHolder,
	type SpaceHosts
} from './space-read';
import { spaceUri } from '../uri';

// The credential, the signed reads and the checks on what comes back are the package's, tested
// there; what is tested here is which failures this site takes as "not let in", and where it looks
// each repo up.

// Each test stubs the global fetch, which the network made here reaches at call time.
vi.mock('#lib/atproto/network.js', async () => {
	const { createAtprotoNetwork } = await import('@svelte-atproto/oauth/network');
	const network = createAtprotoNetwork({ fetch: (input, init) => globalThis.fetch(input, init) });
	return { atprotoNetwork: () => network };
});

const GROUP_DID = 'did:plc:jcwgw6fcnb5vyoid7nz7sl26';
const MEMBERS = spaceUri(GROUP_DID, 'com.example.forum', 'self');
const GROUP_HOST = 'https://group.pds.test';
const hosts: SpaceHosts = {
	repoHost: async () => GROUP_HOST,
	kemKey: async () => 'did:key:zDnaex62me84JZnkEzmeYRa8FCLNe7y1asoSwBMK26GBYpL7c'
};
const READ = { space: MEMBERS, repo: GROUP_DID, collection: 'x.y.z', rkey: 'self' };

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** The holder's own server answers `getDelegationToken`, the group's host `authorizeSpaceSync`
 *  and `getRecord`; each answers as told, or with a token, a credential and nothing there. */
function network(answers: {
	delegate?: Response;
	exchange?: Response;
	read?: Response;
}): SpaceHolder {
	vi.stubGlobal('fetch', async (input: URL | string, init?: RequestInit) => {
		const { pathname } = new URL(String(input));
		if (pathname.endsWith('.authorizeSpaceSync')) {
			return answers.exchange ?? json(200, { credential: testCredential(init?.body) });
		}
		if (pathname.endsWith('.getRecord')) {
			return answers.read ?? json(400, { error: 'RecordNotFound' });
		}
		return json(404, { error: 'NotFound' });
	});
	return { handle: async () => answers.delegate ?? json(200, { token: 'a-delegation' }) };
}

const readAs = (holder: SpaceHolder | null) =>
	credentialSpaceReader(holder, hosts)
		.get(READ)
		.catch((e: unknown) => e);

beforeEach(() => clearSpaceLookups());
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('which failures mean the holder is not let in', () => {
	it.each([
		['the holder’s session does not read the space', 'delegate', 403, 'ScopeMissingError'],
		// A group host's own name for it, from a group's session.
		['a group host says the session does not read the space', 'delegate', 403, 'ScopeMissing'],
		['the authority does not let the holder in', 'exchange', 400, 'AccountNotAuthorized'],
		['the authority does not let the app in', 'exchange', 400, 'AppNotAuthorized'],
		['the authority does not say which it refused', 'exchange', 400, 'NotAuthorized'],
		// The spaces alpha answers this for an account it refuses, so as not to say the space exists.
		['the authority hides whether the space exists', 'exchange', 400, 'SpaceNotFound'],
		['the space was deleted', 'exchange', 400, 'SpaceDeleted']
	] as const)('%s', async (_why, step, status, error) => {
		const holder = network({ [step]: json(status, { error }) });
		expect(isSpaceAccessDenied(await readAs(holder))).toBe(true);
	});

	it.each([
		['the holder’s session has ended', { delegate: json(400, { error: 'InvalidToken' }) }],
		['the authority is down', { exchange: json(502, { error: 'SpaceNotFound' }) }],
		// A group its host switched off: not word that it is private, so an outage.
		['the repo was switched off', { exchange: json(400, { error: 'RepoDeactivated' }) }],
		// Let in, then refused one record: the record's answer, not the holder's access.
		['a read is refused after a credential', { read: json(400, { error: 'SpaceNotFound' }) }]
	] as const)('not when %s', async (_why, answers) => {
		const thrown = await readAs(network(answers));
		expect(thrown).toBeInstanceOf(Error);
		expect(isSpaceAccessDenied(thrown)).toBe(false);
	});

	it('not when nothing answers', async () => {
		network({});
		vi.stubGlobal('fetch', async () => {
			throw new TypeError('fetch failed');
		});
		expect(isSpaceAccessDenied(await readAs(null))).toBe(false);
	});

	it('not for an error of another kind', () => {
		expect(isSpaceAccessDenied(new Error('AccountNotAuthorized'))).toBe(false);
	});
});

describe('where each repo is looked up', () => {
	it('finds a PDS in the DID document, and asks once', async () => {
		const lookup = vi.fn(async () =>
			json(200, {
				'@context': ['https://www.w3.org/ns/did/v1'],
				id: 'did:web:someone.test',
				service: [
					{
						id: '#atproto_pds',
						type: 'AtprotoPersonalDataServer',
						serviceEndpoint: 'https://pds.someone.test'
					}
				]
			})
		);
		vi.stubGlobal('fetch', lookup);
		const first = await didSpaceHosts.repoHost('did:web:someone.test');
		const again = await didSpaceHosts.repoHost('did:web:someone.test');
		expect(new URL(first).origin).toBe('https://pds.someone.test');
		expect(again).toBe(first);
		expect(lookup).toHaveBeenCalledOnce();
	});

	it('gives up on a did:web that never answers', { timeout: 1000 }, async () => {
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(5));
		vi.stubGlobal(
			'fetch',
			(_input: unknown, init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
				})
		);
		await expect(didSpaceHosts.repoHost('did:web:stalled.test')).rejects.toBeDefined();
	});
});

it('preserves verified picture links, rejects tampering and scopes credentials to the reader', async () => {
	const kem = await fakeKemHost();
	const link = await CID.create(CID.CODEC_RAW, new Uint8Array([1, 2, 3]));
	const uri = [MEMBERS, GROUP_DID, READ.collection, READ.rkey].join('/');
	let exchanges = 0;
	let tamper = false;
	vi.stubGlobal('fetch', async (input: URL | string, init: RequestInit) => {
		if (String(input).endsWith('authorizeSpaceSync')) {
			exchanges++;
			return json(200, { credential: testCredential(init.body) });
		}
		const signed = await kem.recordAnswer(new Headers(init.headers), {
			uri,
			cid: '',
			value: { ref: CID.toCidLink(link) }
		});
		return Response.json(
			{ uri, cid: signed.cid, value: tamper ? {} : { ref: { $link: CID.toString(link) } } },
			{ headers: signed.headers }
		);
	});
	const make = () => credentialSpaceReader(null, { ...hosts, kemKey: async () => kem.did });
	const reader = make();
	expect((await reader.get(READ))?.value).toEqual({ ref: { $link: CID.toString(link) } });
	tamper = true;
	await expect(reader.get(READ)).rejects.toMatchObject({ kind: 'unavailable' });
	expect(exchanges).toBe(1);
	await expect(make().get(READ)).rejects.toMatchObject({ kind: 'unavailable' });
	expect(exchanges).toBe(2);
});

it('lists the writers with records, marking one whose repo was emptied and dropping one removed', async () => {
	const bytes = (data: Uint8Array) => ({
		$bytes: Buffer.from(data).toString('base64').replace(/=+$/, '')
	});
	const row = (repo: string, data?: Uint8Array) => ({
		$type: `com.atproto.space.defs#${data ? 'repoWrite' : 'repoRemoved'}`,
		repo,
		repoRev: '3lrev',
		spaceRev: '3lrev',
		...(data ? { data: bytes(data) } : {})
	});
	// As a group host pages: a cursor with every page that has entries, so the last one is empty.
	const pages: Record<string, unknown> = {
		'': {
			repos: [
				row('did:plc:alice', new Uint8Array(32).fill(1)),
				row('did:plc:bob', new Uint8Array(32).fill(2)),
				row('did:plc:carol', new LtHash().digest())
			],
			cursor: 'a'
		},
		a: { repos: [row('did:plc:bob')], cursor: 'b' },
		b: { repos: [] }
	};
	vi.stubGlobal('fetch', async (input: URL | string, init?: RequestInit) => {
		const { pathname, searchParams } = new URL(String(input));
		return pathname.endsWith('.authorizeSpaceSync')
			? json(200, { credential: testCredential(init?.body) })
			: json(200, pages[searchParams.get('cursor') ?? '']);
	});
	expect(await credentialSpaceReader(null, hosts).writers(MEMBERS)).toEqual([
		{ did: 'did:plc:alice', empty: false },
		{ did: 'did:plc:carol', empty: true }
	]);
});
