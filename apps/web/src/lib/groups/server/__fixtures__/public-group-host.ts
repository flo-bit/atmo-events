// A public group at its group host, for tests, over HTTP, as Contrail reads it: the group's DID
// document, a credential for each of its two spaces, and in each the published policy and the
// group's own repo, sealed by @atproto/space as on a real host. A test routes its network here
// and lets Contrail fill its own tables. The group never changes, and everyone is let in.
import {
	COMMIT_MAC_PROFILE,
	createCommitMacHeaders,
	parseMacRequest,
	RepoCommit,
	serializeRecord,
	writeRepoStar
} from '@atproto/space';
import { membersSpaceUri, metaSpaceUri } from '@atmo-dev/groups/ids';
import { testCredential } from '#lib/spaces/server/__fixtures__/credential.js';
import { fakeKemHost } from '#lib/spaces/server/__fixtures__/space-mac-host.js';

type Did = `did:plc:${string}`;
const POLICY = 'com.atproto.space.policy';
const REV = '3kaaaaaaaaaaa';
const createdAt = '2026-10-01T00:00:00.000Z';

export async function publicGroupHost(group: Did, origin: string, name: string, member: Did) {
	const kem = await fakeKemHost();
	const document = {
		id: group,
		verificationMethod: [
			{ id: '#atproto_kem', type: 'Multikey', controller: group, publicKeyMultibase: kem.multibase }
		],
		service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: origin }]
	};
	const policy = (publicRead: boolean) => ({
		$type: POLICY,
		policy: { $type: 'org.atgrp.policy', publicRead, grants: [{ role: 'member', read: true }] }
	});
	/** The group's records in each space, the policy first, by collection as an archive has them. */
	const spaces: Record<string, [string, string, object][]> = {
		[metaSpaceUri(group)]: [
			[POLICY, 'self', policy(true)],
			['org.atgrp.about', 'self', { displayName: name, createdAt }],
			['org.atgrp.config', 'self', { joinPolicy: 'open' }]
		],
		[membersSpaceUri(group)]: [
			[POLICY, 'self', policy(false)],
			['org.atgrp.membership', member, { roles: ['member'], createdAt }]
		]
	};

	return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const request = new Request(input, init);
		const { hostname, pathname, searchParams: query } = new URL(request.url);
		if (hostname === 'plc.directory') return Response.json(document);
		const method = pathname.replace('/xrpc/com.atproto.space.', '');
		if (method === 'authorizeSpaceSync')
			return Response.json({ spaceRev: REV, credential: testCredential(await request.text()) });

		const space = query.get('space') as `at:space/${Did}/org.atgrp.${'meta' | 'members'}/self`;
		const repo = query.get('repo') ?? group;
		if (repo !== group) return Response.json({ error: 'RepoNotFound' }, { status: 400 });
		if (method === 'getRecord') {
			const uri = `${space}/${group}/${POLICY}/self`;
			const value = spaces[space][0][2];
			const { cid, headers } = await kem.recordAnswer(request.headers, { uri, cid: '', value });
			return Response.json({ uri, cid, value }, { headers });
		}
		const records = await Promise.all(
			spaces[space].map(([type, rkey, value]) =>
				serializeRecord(type as typeof POLICY, rkey, { $type: type, ...value })
			)
		);
		const commit = RepoCommit.fromRecords(records).toCommit({ space, repo: group, rev: REV });
		if (method === 'listWriters') {
			const data = { $bytes: Buffer.from(commit.data).toString('base64') };
			const $type = 'com.atproto.space.defs#repoWrite';
			return Response.json({ repos: [{ $type, repo, repoRev: REV, data, spaceRev: REV }] });
		}
		if (method !== 'getRepo') throw new Error(`The fake group host has no ${method}`);
		const mac = parseMacRequest(request.headers.get('accept-signature')!, COMMIT_MAC_PROFILE)!;
		const sharedSecret = kem.sharedSecret(mac.keyShare);
		const { headers } = createCommitMacHeaders(commit, { ...mac, sharedSecret });
		const chunks: Uint8Array[] = [];
		for await (const chunk of writeRepoStar(commit, records)) chunks.push(chunk);
		return new Response(Buffer.concat(chunks), { headers });
	};
}
