// A repo host's side of the record MAC, for fakes: one KEM key that every fake repo publishes
// as `#atproto_kem`, and a record read's answer as a host gives it, computed by @atproto/space as
// on a real host. Contrail Spaces verifies these responses in the reader tests.
import { encode } from '@atcute/cbor';
import { CODEC_DCBOR, create, toString } from '@atcute/cid';
import { P256Keypair } from '@atproto/crypto';
import { parseCid } from '@atproto/lex-data';
import {
	createRecordMacHeaders,
	decapsulate,
	parseMacRequest,
	RECORD_MAC_PROFILE,
	SpaceMacError
} from '@atproto/space';

/** The request header a reader asks for the MAC in. */
const MAC_REQUEST_HEADER = 'accept-signature';

/** The CID of a record's DRISL encoding. */
const recordCid = async (value: unknown) => toString(await create(CODEC_DCBOR, encode(value)));

type AtUriString = Parameters<typeof createRecordMacHeaders>[0];

export interface FakeKemHost {
	/** The key as a did:key, what `SpaceHosts.kemKey` resolves to. */
	did: string;
	/** The key as a DID document's `publicKeyMultibase`. */
	multibase: string;
	/** The secret a reader's key share makes with the key, for a MAC over something else. */
	sharedSecret(keyShare: Parameters<typeof decapsulate>[1]): Uint8Array;
	/** A record read's CID and headers. A read that asks for a MAC gets what a
	 *  host serves it: the value's real CID and the MAC over it. Any other keeps
	 *  the fake's CID and gets no MAC. */
	recordAnswer(
		request: Headers,
		record: { uri: string; cid: string; value: unknown }
	): Promise<{ cid: string; headers: Record<string, string> }>;
}

function macRequestOf(request: Headers) {
	try {
		return parseMacRequest(request.get(MAC_REQUEST_HEADER) ?? undefined, RECORD_MAC_PROFILE);
	} catch (e) {
		if (e instanceof SpaceMacError) return undefined;
		throw e;
	}
}

export async function fakeKemHost(): Promise<FakeKemHost> {
	const pair = await P256Keypair.create();
	const did = pair.did();
	return {
		did,
		multibase: did.slice('did:key:'.length),
		sharedSecret: (keyShare) => decapsulate(pair, keyShare),
		async recordAnswer(request, { uri, cid, value }): ReturnType<FakeKemHost['recordAnswer']> {
			const asked = macRequestOf(request);
			if (!asked) return { cid, headers: {} };
			const real = await recordCid(value);
			const sharedSecret = decapsulate(pair, asked.keyShare);
			const { headers } = createRecordMacHeaders(uri as AtUriString, parseCid(real), {
				...asked,
				sharedSecret
			});
			return { cid: real, headers };
		}
	};
}
