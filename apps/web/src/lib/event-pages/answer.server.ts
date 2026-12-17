import { error } from '@sveltejs/kit';
import type { Client } from '@atcute/client';
import type { Did } from '@atcute/lexicons';
import { RSVP_COLLECTION } from '../private-events/ids';
import { acceptsAnswers, eventPage, type Answer, type PageRef, type Target } from './page';

export type Change = Target & {
	account: string;
	page: PageRef;
	status: Answer | null;
	existing: boolean;
};

export function authorizePage(
	change: Change,
	did: string,
	event: { uri: string; cid?: string | null; value: unknown } | null
) {
	const page = eventPage(event?.value, did);
	if (
		!event ||
		event.uri !== change.uri ||
		event.cid !== change.cid ||
		!acceptsAnswers(event.value) ||
		!page ||
		page.uri !== change.page.uri ||
		page.cid !== change.page.cid
	)
		error(409, 'Reload this event.');
}

// A fresh key is create-only. For edits, check the exact slot on the viewer's own server,
// then compare and swap so even a concurrent change cannot clobber an unrelated record.
export async function writeAnswer(client: Client, repo: Did, change: Change) {
	if (change.space !== undefined || change.account !== repo) error(403, 'Wrong account or event.');
	const key = { repo, collection: RSVP_COLLECTION, rkey: change.rkey } as const;
	let swapRecord: string | null = null;
	if (change.existing) {
		const found = await client.get('com.atproto.repo.getRecord', { params: key });
		if (!found.ok) error(409, 'Reload your RSVP.');
		const { value, uri, cid } = found.data;
		if (
			!cid ||
			uri !== `at://${repo}/${RSVP_COLLECTION}/${change.rkey}` ||
			value.$type !== RSVP_COLLECTION ||
			(value.subject as PageRef | undefined)?.uri !== change.uri
		)
			error(409, 'Reload your RSVP.');
		swapRecord = cid;
	}
	if (change.status === null) {
		if (!swapRecord) error(409, 'No RSVP to cancel.');
		const result = await client.post('com.atproto.repo.deleteRecord', {
			input: { ...key, swapRecord }
		});
		if (!result.ok) error(409, 'RSVP not cancelled.');
		return null;
	}
	const record = {
		$type: RSVP_COLLECTION,
		status: `${RSVP_COLLECTION}#${change.status}`,
		subject: { uri: change.uri, cid: change.cid },
		createdAt: new Date().toISOString(),
		createdWith: 'https://atmo.rsvp'
	};
	const result = await client.post('com.atproto.repo.putRecord', {
		input: { ...key, record, swapRecord }
	});
	if (!result.ok) error(409, 'RSVP not saved.');
	return { uri: result.data.uri, cid: result.data.cid };
}
