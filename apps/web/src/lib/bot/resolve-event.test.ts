import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@atcute/client';

const { getEventRecordFromContrail, getPDS, fetchOtherServer, LIMITED } = vi.hoisted(() => ({
	getEventRecordFromContrail: vi.fn(),
	getPDS: vi.fn(async () => 'https://pds.example'),
	fetchOtherServer: vi.fn(),
	LIMITED: { limited: true }
}));
vi.mock('#lib/contrail.js', () => ({ getEventRecordFromContrail }));
vi.mock('@svelte-atproto/oauth/helper', () => ({ getPDS }));
// Calls to a server someone else chose: no redirect followed, and a time limit (tested there).
vi.mock('#lib/spaces/server/other-servers.js', () => ({
	fetchOtherServer,
	timeLimitedNetwork: () => LIMITED
}));
import { loadEvent } from './resolve-event';

afterEach(() => {
	vi.clearAllMocks();
});

describe('bot event RSVP preference', () => {
	it.each([undefined, true, false])(
		'preserves rsvpExpected=%s from the index',
		async (rsvpExpected) => {
			getEventRecordFromContrail.mockResolvedValue({
				uri: 'at://event',
				cid: 'cid',
				value: { rsvpExpected }
			});
			const result = await loadEvent({} as Client, 'did:plc:host', 'event');
			expect(result?.rsvpExpected).toBe(rsvpExpected);
		}
	);

	it('preserves an explicit false when falling back to the owner’s PDS', async () => {
		getEventRecordFromContrail.mockResolvedValue(null);
		fetchOtherServer.mockResolvedValue(
			Response.json({ uri: 'at://event', cid: 'cid', value: { rsvpExpected: false } })
		);
		const result = await loadEvent({} as Client, 'did:plc:host', 'event');
		expect(result?.rsvpExpected).toBe(false);
	});
});

describe('the bot reading an event from its owner’s server', () => {
	it('finds the server and reads from it within a time limit, following no redirect', async () => {
		getEventRecordFromContrail.mockResolvedValue(null);
		fetchOtherServer.mockResolvedValue(Response.json({ uri: 'at://event', cid: 'cid', value: {} }));
		await loadEvent({} as Client, 'did:plc:host', 'the event');
		expect(getPDS).toHaveBeenCalledExactlyOnceWith('did:plc:host', { network: LIMITED });
		expect(fetchOtherServer).toHaveBeenCalledOnce();
		const [url, init] = fetchOtherServer.mock.calls[0];
		expect(url).toBeInstanceOf(URL);
		expect(String(url)).toBe(
			'https://pds.example/xrpc/com.atproto.repo.getRecord' +
				'?repo=did%3Aplc%3Ahost&collection=community.lexicon.calendar.event&rkey=the%20event'
		);
		expect(init).toEqual({ method: 'GET' });
	});

	it('takes a redirect for no event, and goes nowhere', async () => {
		getEventRecordFromContrail.mockResolvedValue(null);
		fetchOtherServer.mockResolvedValue(
			new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } })
		);
		expect(await loadEvent({} as Client, 'did:plc:host', 'event')).toBeNull();
		expect(fetchOtherServer).toHaveBeenCalledOnce();
	});

	it('takes a server that never answers in time for no event', async () => {
		getEventRecordFromContrail.mockResolvedValue(null);
		fetchOtherServer.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
		expect(await loadEvent({} as Client, 'did:plc:host', 'event')).toBeNull();
		getPDS.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
		expect(await loadEvent({} as Client, 'did:plc:host', 'event')).toBeNull();
	});

	it('reads no more of an answer than a record can be', async () => {
		getEventRecordFromContrail.mockResolvedValue(null);
		const huge = JSON.stringify({ uri: 'at://event', cid: 'cid', value: { x: 'x'.repeat(3e6) } });
		fetchOtherServer.mockResolvedValue(new Response(huge));
		expect(await loadEvent({} as Client, 'did:plc:host', 'event')).toBeNull();
		// And what is not JSON is no event.
		fetchOtherServer.mockResolvedValue(new Response('<html>'));
		expect(await loadEvent({} as Client, 'did:plc:host', 'event')).toBeNull();
	});

	it('asks no server at all when the index has the event', async () => {
		getEventRecordFromContrail.mockResolvedValue({ uri: 'at://event', cid: 'cid', value: {} });
		await loadEvent({} as Client, 'did:plc:host', 'event');
		expect(getPDS).not.toHaveBeenCalled();
		expect(fetchOtherServer).not.toHaveBeenCalled();
	});
});
