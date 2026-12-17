import { isRecordKey } from '@atcute/lexicons/syntax';
import { isTileDid } from '@atmo-dev/kit/tiles-data';
import { privateInvitationHost } from '../private-events/guest-responses';
import { EVENT_COLLECTION } from '../private-events/ids';

// Public build configuration, shared by the UI and the Worker. A typo must never
// partially enable a rollout. No handles, wildcards, or implicit default creator.
function creators(): string[] {
	const list = import.meta.env.VITE_EVENT_TILE_CREATORS;
	if (import.meta.env.VITE_EVENT_TILES !== '1' || typeof list !== 'string') return [];
	const dids = list.split(',').map((did) => did.trim());
	return dids.every(isTileDid) ? dids : [];
}

export function pagesEnabled() {
	return creators().length > 0;
}

export function creatorAllowed(did: string) {
	return creators().includes(did);
}

export function privateCreatorAllowed(did: string) {
	return (
		import.meta.env.VITE_PRIVATE_EVENT_TILES === '1' &&
		privateInvitationHost(did) &&
		creatorAllowed(did)
	);
}

// Only the resolved envelope identifies the repository, never a handle, viewer,
// or a field of the author-controlled record value.
export function allowedPublicEvent(record: { did: string; uri: string; rkey: string }) {
	return (
		creatorAllowed(record.did) &&
		isRecordKey(record.rkey) &&
		record.uri === `at://${record.did}/${EVENT_COLLECTION}/${record.rkey}`
	);
}
