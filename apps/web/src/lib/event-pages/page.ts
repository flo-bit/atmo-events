import { CODEC_DCBOR, fromString, toString } from '@atcute/cid';
import { parseTilePointer, TILE_COLLECTION } from '@atmo-dev/kit/tiles-data';
import type { EditorAdapter } from '@atmo-dev/kit/events-data';
import { EVENT_COLLECTION, RSVP_COLLECTION } from '../private-events/ids';

export const publishScopes = [
	`repo:${TILE_COLLECTION}?action=create`,
	'blob:application/octet-stream'
];
export type PageRef = { uri: string; cid: string };
export type Choice = PageRef & { name: string; artwork?: string; supportsPreview?: true };
export type Answer = 'going' | 'interested';
export type AnswerState = { rkey: string; status: Answer } | null;
export type Counts = { going: number; interested: number };
export type TileWrite = {
	op: 'putRecord' | 'deleteRecord';
	collection: string;
	rkey: string;
	space?: string;
	record?: Record<string, unknown>;
};
export type Target = { uri: string; cid: string; rkey: string; space?: string };

// Publisher trust never grants permission to create invitations or to act as the event host.
export const presetPublisher = 'did:plc:b63bmauox6z5rbibwrhxrdnw';
export function publisherAllowed(host: string, publisher: string) {
	return publisher === host || publisher === presetPublisher;
}

export function pinned(value: unknown, did: string) {
	const pointer = parseTilePointer(value);
	if (!pointer?.cid || !publisherAllowed(did, pointer.did)) return null;
	try {
		const cid = fromString(pointer.cid);
		return cid.codec === CODEC_DCBOR && toString(cid) === pointer.cid
			? { ...pointer, cid: pointer.cid }
			: null;
	} catch {
		return null;
	}
}

export function eventPage(value: unknown, did: string): PageRef | null {
	const pointer = pinned((value as { atmoPage?: unknown } | null)?.atmoPage, did);
	return pointer ? { uri: pointer.uri, cid: pointer.cid } : null;
}

// The calendar editor rebuilds the record. Carry the extension through even with the feature off.
export function withPage(
	adapter: EditorAdapter,
	did: string,
	page: () => PageRef | null
): EditorAdapter {
	return {
		...adapter,
		putRecord(input) {
			if (input.collection !== EVENT_COLLECTION) return adapter.putRecord(input);
			const record = { ...input.record };
			delete record.atmoPage;
			// The server restores eligible pixels from the live record, never the draft.
			delete record.atmoLinkPreview;
			const selected = page();
			if (selected) {
				if (!pinned(selected, did)) throw new Error('Choose a supported invitation.');
				record.atmoPage = { uri: selected.uri, cid: selected.cid };
			}
			return adapter.putRecord({ ...input, record });
		}
	};
}

export function acceptsAnswers(value: unknown) {
	const event = value as {
		status?: string;
		rsvpExpected?: boolean;
		additionalData?: { externalSource?: { rsvpMode?: string } };
	};
	const status = typeof event?.status === 'string' ? event.status.trim().split('#').pop() : '';
	return (
		!!event &&
		status !== 'cancelled' &&
		status !== 'postponed' &&
		event.rsvpExpected !== false &&
		event.additionalData?.externalSource?.rsvpMode !== 'external_only'
	);
}

function only(value: object, keys: string[]) {
	return !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key));
}

// null means cancellation; undefined means refused. Never pass any part of the tile's record to a PDS.
export function answerFor(
	target: Target,
	request: TileWrite,
	existing: boolean
): Answer | null | undefined {
	if (
		request.collection !== RSVP_COLLECTION ||
		request.rkey !== target.rkey ||
		request.space !== target.space ||
		!only(request, ['op', 'collection', 'rkey', 'space', 'record'])
	)
		return;
	const record = request.record;
	if (request.op === 'deleteRecord') return existing && record === undefined ? null : undefined;
	if (
		request.op !== 'putRecord' ||
		!record ||
		!only(record, ['$type', 'status', 'subject', 'createdAt']) ||
		record.$type !== RSVP_COLLECTION
	)
		return;
	const subject = record.subject as PageRef;
	if (
		!subject ||
		!only(subject, ['uri', 'cid']) ||
		subject.uri !== target.uri ||
		subject.cid !== target.cid
	)
		return;
	if (
		record.createdAt !== undefined &&
		(typeof record.createdAt !== 'string' ||
			!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(record.createdAt) ||
			!Number.isFinite(Date.parse(record.createdAt)))
	)
		return;
	if (record.status === `${RSVP_COLLECTION}#going`) return 'going';
	if (record.status === `${RSVP_COLLECTION}#interested`) return 'interested';
}
