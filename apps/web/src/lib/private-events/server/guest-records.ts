import * as lex from '@atcute/lexicons/validations';
import { mainSchema } from '../../../lexicon-types/types/rsvp/atmo/guestResponse';
import { spaceRecordUri } from '#lib/spaces/uri.js';
import { xrpc, XrpcError, type XrpcHandle } from '#lib/spaces/server/xrpc.js';
import { eventUri, privateEventSpace, singleEvent } from '../ids';
import { GUEST_RESPONSE_COLLECTION as collection } from '../scopes';
import type { GuestAction, GuestReply, HostReplies } from '../guest-responses';
import type { VerifiedInvite } from './invite-store';
import { MAX_RESPONSES, replyKeys } from './guest-store';
import { invitesDb } from './invites-db';
import { credentialSpaceReader } from '#lib/spaces/server/space-read.js';
import type { CallerSession } from './caller';

const cap = { maxBytes: 2 * 1024 * 1024 };
function target({ hostDid: repo, eventKey }: VerifiedInvite) {
	return { space: privateEventSpace(repo, eventKey), repo, collection };
}

function validate(value: unknown, uri: string) {
	const parsed = lex.safeParse(mainSchema, value);
	if (!parsed.ok || parsed.value.subject.uri !== uri) throw new Error('Invalid guest response');
	return parsed.value;
}

function reply({ name, status }: GuestReply): GuestReply {
	return { name, status };
}

// A visitor never lists responses. Their key comes from the receipt reservation, not the
// request. Even a compromised PDS cannot send arbitrary fields through the command result.
export async function oneReply(
	handle: XrpcHandle,
	event: VerifiedInvite,
	cid: string,
	rkey: string,
	input: GuestAction,
	recheck: () => Promise<void>
) {
	const query = { ...target(event), rkey };
	const uri = eventUri(singleEvent(event.hostDid, event.eventKey));
	const found = await xrpc(handle, 'com.atproto.space.getRecord', { query }, cap).catch((e) => {
		if (e instanceof XrpcError && e.status === 400 && e.error === 'RecordNotFound') return null;
		throw e;
	});
	if (found && found.uri !== spaceRecordUri(query.space, query.repo, collection, rkey))
		throw new Error('Wrong response');
	const current = found ? validate(found.value, uri) : null;
	await recheck();
	if (input.action !== 'save') {
		if (input.action === 'read') return current && reply(current);
		if (current) await xrpc(handle, 'com.atproto.space.deleteRecord', { body: query }, cap);
		return null;
	}
	if (
		current?.name === input.name &&
		current.status === input.status &&
		current.subject.cid === cid
	)
		return reply(current);
	const record = {
		$type: collection,
		subject: { uri, cid },
		name: input.name,
		status: input.status,
		createdAt: new Date().toISOString()
	};
	const saved = reply(validate(record, uri));
	await xrpc(handle, 'com.atproto.space.putRecord', { body: { ...query, record } }, cap);
	return saved;
}

/** Native event only. Even when account RSVPs come from the projection, acquire a fresh
 * credential as this viewer. No host session, record keys or declines on the member page. */
export async function memberReplies(caller: CallerSession, hostDid: string, eventKey: string) {
	const event = { hostDid, eventKey };
	const query = target(event);
	const { records, cutOff } = await credentialSpaceReader(caller).list({
		...query,
		max: MAX_RESPONSES
	});
	if (cutOff) throw new Error('Incomplete guest list');
	const replies: GuestReply[] = [];
	if (!records.length) return replies;
	const keys = await replyKeys(await invitesDb(), event);
	const uri = eventUri(singleEvent(hostDid, eventKey));
	for (const row of records) {
		if (
			row.collection !== collection ||
			row.uri !== spaceRecordUri(query.space, hostDid, collection, row.rkey) ||
			!keys.delete(row.rkey)
		)
			continue;
		const answer = validate(row.value, uri);
		if (answer.status !== 'notgoing') replies.push(reply(answer));
	}
	return replies;
}

export async function listReplies(handle: XrpcHandle, event: VerifiedInvite, keys: Set<string>) {
	const replies: HostReplies['replies'] = [];
	if (!keys.size) return replies;
	const uri = eventUri(singleEvent(event.hostDid, event.eventKey));
	let cursor: string | undefined;
	for (let page = 0; page < 5; page++) {
		const query = { ...target(event), limit: String(MAX_RESPONSES), ...(cursor ? { cursor } : {}) };
		const found = await xrpc(handle, 'com.atproto.space.listRecords', { query }, cap);
		if (!Array.isArray(found.records)) throw new Error('No guest records');
		for (const row of found.records) {
			if (row?.collection === collection && keys.delete(row.rkey))
				replies.push({ key: row.rkey, ...reply(validate(row.value, uri)) });
		}
		if (!found.cursor || !keys.size) return replies;
		if (typeof found.cursor !== 'string' || found.cursor === cursor) break;
		cursor = found.cursor;
	}
	throw new Error('Incomplete guest list');
}
