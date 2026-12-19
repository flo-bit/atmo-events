import { isRecordKey } from '@atcute/lexicons/syntax';
import { EVENT_COLLECTION, eventUri, singleEvent } from '../private-events/ids';
import { invitationCover, invitePictureUrl, pictureUrl } from '../private-events/pictures';
import type { PageRef } from './page';

// Structural so Kit versions without the optional adapter still typecheck.
type CoverPolicy = {
	blob?: {
		uri: string;
		recordCid: string;
		cid: string;
		mimeType: string;
		size: number;
		get: (signal: AbortSignal) => Promise<Blob>;
	};
};

// Only the host knows how to retrieve the bytes. No URL, invite ID, session or
// public fallback for a Space goes into the serialized presentation.
export function coverPolicy(
	did: string,
	event: PageRef,
	value: Record<string, unknown>,
	source: 'public' | 'member' | { inviteId: string }
): CoverPolicy {
	const cover = invitationCover(value.media);
	const key = event.uri.split('/').pop();
	if (!cover || !key || !isRecordKey(key) || !event.cid) return {};
	const expected =
		source === 'public'
			? `at://${did}/${EVENT_COLLECTION}/${key}`
			: eventUri(singleEvent(did, key));
	if (event.uri !== expected) return {};
	const { content } = cover;
	const {
		mimeType,
		size,
		ref: { $link: cid }
	} = content;
	const path =
		source === 'public'
			? `/p/${encodeURIComponent(did)}/e/${encodeURIComponent(key)}/picture/${cid}`
			: (source === 'member' ? pictureUrl(key) : invitePictureUrl(source.inviteId))({
					did,
					blob: content
				});
	if (!path) return {};
	const { uri, cid: recordCid } = event;
	let cached: Blob | undefined;
	const load = async (signal: AbortSignal) => {
		const headers = new Headers({ 'x-atmo-event-cid': recordCid });
		if (typeof source === 'object') headers.set('x-atmo-event-uri', uri);
		if (cached) headers.set('if-none-match', `"${cid}"`);
		const response = await fetch(path, {
			signal,
			mode: 'same-origin',
			credentials: source === 'public' ? 'omit' : 'same-origin',
			cache: 'no-store',
			redirect: 'error',
			referrerPolicy: 'no-referrer',
			headers
		});
		if (cached && response.status === 304) return cached;
		// These same-origin routes bound the actual byte stream. Kit additionally
		// verifies the raw CID, image signature and decoding before handing it on.
		if (
			response.status !== 200 ||
			response.redirected ||
			response.headers.get('content-type') !== mimeType ||
			Number(response.headers.get('content-length')) > size
		)
			throw new Error('Cover unavailable');
		const image = await response.blob();
		if (image.size !== size || image.type !== mimeType) throw new Error('Cover unavailable');
		signal.throwIfAborted();
		if (source === 'public') cached = image;
		return image;
	};

	// Public gallery players share one lazy download for this exact event version.
	// Never cache a private grant: each request must pass live member or link proof.
	let shared: { controller: AbortController; image: Promise<Blob>; readers: number } | undefined;
	async function publicImage(signal: AbortSignal) {
		if (!shared) {
			const controller = new AbortController();
			const image = load(AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]));
			shared = { controller, image, readers: 0 };
		}
		const job = shared;
		job.readers++;
		function leave() {
			if (--job.readers === 0) {
				shared = undefined;
				job.controller.abort();
			}
		}
		signal.addEventListener('abort', leave, { once: true });
		try {
			return await job.image;
		} finally {
			signal.removeEventListener('abort', leave);
			if (!signal.aborted) leave();
		}
	}
	async function get(signal: AbortSignal) {
		signal.throwIfAborted();
		const image = await (source === 'public' ? publicImage(signal) : load(signal));
		signal.throwIfAborted();
		return image;
	}
	return { blob: { uri, recordCid, cid, mimeType, size, get } };
}
