import { encode } from '@atcute/cbor';
import { CODEC_DCBOR, CODEC_RAW, create, fromString, toString } from '@atcute/cid';
import { TILE_COLLECTION } from '@atmo-dev/kit/tiles-data';
import { readXrpc } from '../spaces/server/xrpc';
import { atprotoNetwork, serviceUrl } from '../atproto/network';
import { pinned, presetPublisher, publisherAllowed, type Choice, type PageRef } from './page';
import { invitationCategory } from './folder';
import { invitationChoice } from './publish.server';

// Neither source receives host, viewer or event data. Check isolation even on cache hits.
function publicNetwork() {
	const network = atprotoNetwork();
	if (network.isolated || serviceUrl('plc') !== 'https://plc.directory')
		throw new Error('Public presets unavailable.');
	return network;
}

async function read(url: URL, signal: AbortSignal) {
	const network = publicNetwork();
	network.assertUrl(url.href);
	const { fetch: send } = network;
	const response = await send(url, {
		signal,
		credentials: 'omit',
		redirect: 'error',
		referrerPolicy: 'no-referrer'
	});
	if (response.status === 429 && url.origin === 'https://apps.atmo.tools')
		retryAfter = Date.now() + 60_000;
	const result = await readXrpc(response, 2 * 1024 * 1024);
	if (!result?.ok) throw new Error('Presets unavailable.');
	return { data: result.data, headers: response.headers };
}

const thumbnail = `https://cdn.bsky.app/img/feed_thumbnail/plain/${presetPublisher}/`;
function artwork(shot: unknown) {
	if (typeof shot !== 'string' || !shot.startsWith(thumbnail) || !shot.endsWith('@webp')) return;
	const id = shot.slice(thumbnail.length, -5);
	if (id.length !== 59) return;
	try {
		const cid = fromString(id);
		if (cid.codec === CODEC_RAW && toString(cid) === id) return shot;
	} catch {
		// An invalid thumbnail does not invalidate a usable pin.
	}
}

function indexedChoice(value: unknown): Choice | null {
	if (!value || typeof value !== 'object') return null;
	const app = value as Record<string, unknown>;
	const author = app.author as { did?: unknown } | null;
	if (
		author?.did !== presetPublisher ||
		(app.covered !== undefined && app.covered !== false) ||
		(app.labels !== undefined && (!Array.isArray(app.labels) || app.labels.length)) ||
		!Array.isArray(app.categories) ||
		!app.categories.includes(invitationCategory)
	)
		return null;
	const pointer = pinned(app, presetPublisher);
	if (pointer?.did !== presetPublisher || pointer.uri !== app.uri) return null;
	const name = typeof app.name === 'string' && app.name.trim().slice(0, 100);
	return {
		uri: pointer.uri,
		cid: pointer.cid,
		name: name || pointer.rkey,
		artwork: artwork(app.screenshot)
	};
}

// One completed public listing per Worker isolate. Never share request-bound I/O,
// extend the index's freshness window, or fall back to unmoderated PDS listings.
let cached: { choices: Choice[]; expires: number } | undefined;
let retryAfter = 0;
function freshness(headers: Headers) {
	const control = headers.get('cache-control') ?? '';
	if (/no-store|no-cache|private/i.test(control)) return 0;
	const ttl = control.match(/\bs-maxage=(\d+)\b/i) ?? control.match(/\bmax-age=(\d+)\b/i);
	return Math.min(60, Number(ttl?.[1] ?? 0)) - Number(headers.get('age') ?? 0);
}

export async function listPresets(host: string) {
	if (host === presetPublisher || !publisherAllowed(host, presetPublisher)) return [];
	publicNetwork();
	if (cached && cached.expires > Date.now()) return cached.choices;
	if (retryAfter > Date.now()) throw new Error('Presets unavailable.');
	const signal = AbortSignal.timeout(6000);
	const choices: Choice[] = [];
	const endpoint = `https://apps.atmo.tools/xrpc/tools.atmo.apps.listByAuthor?actor=${presetPublisher}&limit=50`;
	let cursor = '';
	let expires = Date.now() + 60_000;
	for (let i = 0; i < 2; i++) {
		const url = new URL(endpoint);
		if (cursor) url.searchParams.set('cursor', cursor);
		const { data, headers } = await read(url, signal);
		if (!Array.isArray(data.apps)) throw new Error('Presets unavailable.');
		expires = Math.min(expires, Date.now() + freshness(headers) * 1000);
		for (const app of data.apps.slice(0, 50)) {
			const choice = indexedChoice(app);
			if (choice && !choices.some((other) => other.uri === choice.uri)) choices.push(choice);
		}
		if (typeof data.cursor !== 'string' || !data.cursor || data.cursor.length > 1024) break;
		cursor = data.cursor;
	}
	if (expires > Date.now()) cached = { choices, expires };
	return choices;
}

// Discovery metadata never authorizes attachment. Re-read and hash the live record on save.
export async function currentPreset(pin: PageRef) {
	const pointer = pinned(pin, presetPublisher);
	if (!pointer || pointer.did !== presetPublisher) return false;
	const url = new URL(
		'https://stropharia.us-west.host.bsky.network/xrpc/com.atproto.repo.getRecord'
	);
	url.search = new URLSearchParams({
		repo: presetPublisher,
		collection: TILE_COLLECTION,
		rkey: pointer.rkey
	}).toString();
	const { data } = await read(url, AbortSignal.timeout(6000));
	const { uri, cid, value } = data;
	if (uri !== pin.uri || cid !== pin.cid || !value || typeof value !== 'object') return false;
	if (!invitationChoice(presetPublisher, { uri, cid, value: value as Record<string, unknown> }))
		return false;
	try {
		return toString(await create(CODEC_DCBOR, encode(value) as Uint8Array<ArrayBuffer>)) === cid;
	} catch {
		return false;
	}
}
