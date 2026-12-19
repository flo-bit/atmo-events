import { CODEC_RAW, fromString, toString } from '@atcute/cid';

const suffix = '.host.bsky.network';
const path = '/xrpc/com.atproto.sync.getBlob';
export const anonymous = {
	credentials: 'omit',
	referrerPolicy: 'no-referrer',
	redirect: 'error'
} as const;

// Both ends reconstruct the public request. A caller cannot supply an origin,
// arbitrary XRPC path or the destination of the second request.
export function publicBlob(params: URLSearchParams) {
	const shard = params.get('shard');
	const did = params.get('did');
	const cid = params.get('cid');
	if (
		params.size !== 3 ||
		!shard ||
		!/^[a-z0-9]{1,40}\.us-(east|west)$/.test(shard) ||
		!did ||
		!/^did:plc:[a-z2-7]{24}$/.test(did) ||
		!cid ||
		!/^bafkrei[a-z2-7]{52}$/.test(cid)
	)
		return;
	try {
		const parsed = fromString(cid);
		if (parsed.codec !== CODEC_RAW || toString(parsed) !== cid) return;
	} catch {
		return;
	}
	const host = shard + suffix;
	const bucket = `${host.replaceAll('.', '-')}-public.8443bac20f1f475b04c034a0d98c7ed9.r2.cloudflarestorage.com`;
	const prefix = `https://${bucket}/blocks/${encodeURIComponent(did)}/${cid}?`;
	return {
		did,
		shard,
		url: `https://${host}${path}?${new URLSearchParams({ did, cid })}`,
		accepts: (location: string) =>
			location.length <= 4096 &&
			location.startsWith(prefix) &&
			!/[#\s]/.test(location) &&
			new URL(location).searchParams.has('X-Amz-Signature')
	};
}

// The AT loader already coalesces concurrent blob reads per host and checks
// sizes and CIDs. Keep its abort signal through resolution and body streaming.
export const tileFetch: typeof fetch = async (input, init) => {
	const url = new URL(input instanceof Request ? input.url : input);
	const options = { ...anonymous, signal: init?.signal, cache: 'no-store' as const };
	if (url.pathname === path && url.hostname.endsWith(suffix)) {
		const params = new URLSearchParams(url.search);
		params.set('shard', url.hostname.slice(0, -suffix.length));
		const blob = publicBlob(params);
		if (blob && url.href === blob.url) {
			// Browser manual redirects conceal Location. Resolve it once on the
			// server, without a duplicate browser trip to the PDS for each file.
			const answer = await fetch(`/api/tile-blob?${params}`, {
				...options,
				mode: 'same-origin',
				headers: { 'X-Tile-Blob': '1' }
			});
			if (answer.status === 204) return fetch(blob.url, options);
			if (!answer.ok) return answer;
			const location = await answer.text();
			if (!blob.accepts(location)) throw new Error('Unsupported blob location');
			try {
				return await fetch(location, options);
			} catch {
				throw new Error('Could not fetch public blob');
			}
		}
	}
	// DID documents, records and ordinary PDS reads never follow redirects.
	const accept = new Headers(init?.headers).get('accept');
	return fetch(url, { ...anonymous, signal: init?.signal, ...(accept && { headers: { accept } }) });
};
