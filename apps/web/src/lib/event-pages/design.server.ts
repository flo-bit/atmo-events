import { error } from '@sveltejs/kit';
import type { Client } from '@atcute/client';
import type { Did } from '@atcute/lexicons';
import { isRecordKey } from '@atcute/lexicons/syntax';
import { EVENT_COLLECTION } from '../private-events/ids';
import { creatorAllowed } from './creators';
import { pinned, type PageRef } from './page';
import { publicEventValue, updatePreview, type PreviewChange } from './link-preview.server';

// Read from the account, not the index. Patch only the invitation and its preview.
export async function publicDesignEvent(client: Client, repo: Did, rkey: string) {
	if (!creatorAllowed(repo) || !isRecordKey(rkey)) error(404, 'Event unavailable.');
	const key = { repo, collection: EVENT_COLLECTION, rkey } as const;
	const found = await client.get('com.atproto.repo.getRecord', { params: key });
	if (
		!found.ok ||
		!found.data.cid ||
		found.data.uri !== `at://${repo}/${EVENT_COLLECTION}/${rkey}` ||
		!publicEventValue(found.data.value)
	)
		error(404, 'Event unavailable.');
	return { key, cid: found.data.cid, value: found.data.value };
}

export async function savePublicDesign(
	client: Client,
	repo: Did,
	rkey: string,
	cid: string,
	pin: PageRef | null,
	change?: PreviewChange
) {
	if (pin && !pinned(pin, repo)) error(400, 'Choose your own template.');
	const { key, value, cid: current } = await publicDesignEvent(client, repo, rkey);
	if (current !== cid) error(409, 'Reload this event.');
	const record = { ...value };
	if (pin) record.atmoPage = { uri: pin.uri, cid: pin.cid };
	else delete record.atmoPage;
	await updatePreview(client, repo, rkey, record, change);
	const result = await client.post('com.atproto.repo.putRecord', {
		input: { ...key, record, swapRecord: current }
	});
	if (!result.ok) error(result.data.error === 'InvalidSwap' ? 409 : 502, 'Design not saved.');
	return result.data.cid;
}
