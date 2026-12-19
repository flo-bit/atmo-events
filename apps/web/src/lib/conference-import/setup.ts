import type { Did } from '@atcute/lexicons';
import { getRecord } from '@svelte-atproto/oauth/helper';
import { atprotoNetwork } from '../atproto/network';
import { putRecord } from '../atproto/repo.remote';
import { EVENT_COLLECTION } from './transform';

// Setup rewrites the full parent event, unlike the individual talk imports.
// Guard the version we actually copied, not just the later server-side read.
export async function setupConference(did: Did, rkey: string, timezone: string) {
	const fresh = await getRecord({
		did,
		collection: EVENT_COLLECTION,
		rkey,
		network: atprotoNetwork()
	});
	if (
		fresh?.uri !== `at://${did}/${EVENT_COLLECTION}/${rkey}` ||
		typeof fresh.cid !== 'string' ||
		!fresh.cid ||
		fresh.value?.$type !== EVENT_COLLECTION
	)
		throw new Error('Reload this event.');
	const value: Record<string, unknown> = fresh.value;
	const additionalData = {
		...(value.additionalData as Record<string, unknown>),
		type: 'conference'
	};
	await putRecord({
		collection: EVENT_COLLECTION,
		rkey,
		editing: { did, rkey, cid: fresh.cid },
		record: { ...value, additionalData, timezone: value.timezone || timezone.trim() }
	});
}
