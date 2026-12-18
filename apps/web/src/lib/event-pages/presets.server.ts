import { encode } from '@atcute/cbor';
import { CODEC_DCBOR, create, toString } from '@atcute/cid';
import { TILE_COLLECTION } from '@atmo-dev/kit/tiles-data';
import { readXrpc } from '../spaces/server/xrpc';
import { atprotoNetwork, serviceUrl } from '../atproto/network';
import { pinned, presetPublisher, publisherAllowed, type Choice, type PageRef } from './page';
import { invitationChoice } from './publish.server';

// Only the approved publisher's public PDS. Never use a host session, viewer
// headers, a template URL, or any part of an event to discover these records.
const origin = 'https://stropharia.us-west.host.bsky.network';
async function read(
	method: 'listRecords' | 'getRecord',
	params: Record<string, string>,
	signal: AbortSignal
) {
	const network = atprotoNetwork();
	if (network.isolated || serviceUrl('plc') !== 'https://plc.directory')
		throw new Error('Public presets unavailable.');
	const url = new URL(`/xrpc/com.atproto.repo.${method}`, origin);
	url.search = new URLSearchParams({
		repo: presetPublisher,
		collection: TILE_COLLECTION,
		...params
	}).toString();
	network.assertUrl(url.href);
	const { fetch: send } = network;
	const result = await readXrpc(
		await send(url, {
			signal,
			credentials: 'omit',
			redirect: 'error',
			referrerPolicy: 'no-referrer'
		}),
		2 * 1024 * 1024
	);
	if (!result?.ok) throw new Error('Presets unavailable.');
	return result.data;
}

async function verified(record: unknown) {
	if (!record || typeof record !== 'object') return null;
	const { uri, cid, value } = record as Record<string, unknown>;
	if (typeof uri !== 'string' || typeof cid !== 'string' || !value || typeof value !== 'object')
		return null;
	const choice = invitationChoice(presetPublisher, {
		uri,
		cid,
		value: value as Record<string, unknown>
	});
	if (!choice) return null;
	try {
		return toString(await create(CODEC_DCBOR, encode(value) as Uint8Array<ArrayBuffer>)) === cid
			? choice
			: null;
	} catch {
		return null;
	}
}

export async function listPresets(host: string) {
	const result: Choice[] = [];
	if (host === presetPublisher || !publisherAllowed(host, presetPublisher)) return result;
	const signal = AbortSignal.timeout(6000);
	const seen = new Set<string>();
	let cursor = '';
	for (let i = 0; i < 4; i++) {
		const data = await read('listRecords', { limit: '25', ...(cursor && { cursor }) }, signal);
		if (!Array.isArray(data.records)) break;
		for (const record of data.records.slice(0, 25)) {
			const choice = await verified(record);
			if (choice && !result.some((other) => other.uri === choice.uri)) result.push(choice);
		}
		if (
			typeof data.cursor !== 'string' ||
			!data.cursor ||
			data.cursor.length > 1024 ||
			seen.has(data.cursor)
		)
			break;
		cursor = data.cursor;
		seen.add(cursor);
	}
	return result;
}

export async function currentPreset(pin: PageRef) {
	const pointer = pinned(pin, presetPublisher);
	if (!pointer || pointer.did !== presetPublisher) return false;
	const record = await read('getRecord', { rkey: pointer.rkey }, AbortSignal.timeout(6000));
	return record.uri === pin.uri && record.cid === pin.cid && !!(await verified(record));
}
