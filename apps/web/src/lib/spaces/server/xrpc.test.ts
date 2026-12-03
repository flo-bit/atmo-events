import { describe, expect, it, vi } from 'vitest';
import { isRecordNotFound, readXrpc, xrpc, XrpcError, XrpcTooLong, type XrpcHandle } from './xrpc';

const answering = (status: number, body: unknown) =>
	vi.fn<XrpcHandle>(async () => new Response(JSON.stringify(body), { status }));

describe('xrpc', () => {
	it('sends a query as GET with its parameters encoded', async () => {
		const handle = answering(200, { value: {} });
		await xrpc(handle, 'com.atproto.repo.getRecord', { query: { repo: 'did:plc:g', rkey: 'a b' } });
		expect(handle).toHaveBeenCalledWith(
			'/xrpc/com.atproto.repo.getRecord?repo=did%3Aplc%3Ag&rkey=a+b',
			{ method: 'GET' }
		);
	});

	it('sends a body as JSON and returns the answer', async () => {
		const handle = answering(200, { uri: 'at://x' });
		expect(await xrpc(handle, 'com.atproto.repo.putRecord', { body: { a: 1 } })).toEqual({
			uri: 'at://x'
		});
		const [, init] = handle.mock.calls[0];
		expect(init).toMatchObject({ method: 'POST', body: '{"a":1}' });
	});

	it('throws a typed error that keeps the code but never the PDS message', async () => {
		const handle = answering(400, { error: 'RecordNotFound', message: 'secret typed text' });
		const failure = await xrpc(handle, 'com.atproto.repo.getRecord', { query: {} }).catch(
			(e: unknown) => e
		);
		expect(failure).toBeInstanceOf(XrpcError);
		expect(failure).toMatchObject({
			nsid: 'com.atproto.repo.getRecord',
			status: 400,
			error: 'RecordNotFound'
		});
		expect((failure as Error).message).not.toContain('secret');
		expect(isRecordNotFound(failure)).toBe(true);
	});

	it('does not read a 5xx or a body without an error name as absent', async () => {
		const outage = await xrpc(answering(502, {}), 'x.y', { query: {} }).catch((e: unknown) => e);
		expect(isRecordNotFound(outage)).toBe(false);
		expect(outage).toMatchObject({ status: 502, error: null });
	});
});

describe('an answer from a server that is not trusted with this Worker’s memory', () => {
	const body = (bytes: number) => JSON.stringify({ filler: 'x'.repeat(bytes) });

	it('is read as before when it is within the limit', async () => {
		const handle = vi.fn<XrpcHandle>(async () => Response.json({ uri: 'at://x' }));
		expect(await xrpc(handle, 'com.example.get', { query: {} }, { maxBytes: 1000 })).toEqual({
			uri: 'at://x'
		});
		const refused = vi.fn<XrpcHandle>(async () =>
			Response.json({ error: 'RecordNotFound' }, { status: 400 })
		);
		const failure = await xrpc(refused, 'com.example.get', { query: {} }, { maxBytes: 1000 }).catch(
			(e: unknown) => e
		);
		expect(isRecordNotFound(failure)).toBe(true);
	});

	it('throws past the limit, whether or not the server said how long it is', async () => {
		const said: Record<string, string>[] = [{}, { 'content-length': '5000' }];
		for (const headers of said) {
			const handle = vi.fn<XrpcHandle>(async () => new Response(body(5000), { headers }));
			await expect(
				xrpc(handle, 'com.example.get', { query: {} }, { maxBytes: 1000 })
			).rejects.toBeInstanceOf(XrpcTooLong);
		}
	});

	it('stops reading a body that never ends', async () => {
		let pulled = 0;
		const endless = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled++;
				controller.enqueue(new Uint8Array(1000).fill(120));
			}
		});
		const handle = vi.fn<XrpcHandle>(async () => new Response(endless));
		await expect(
			xrpc(handle, 'com.example.get', { query: {} }, { maxBytes: 10_000 })
		).rejects.toBeInstanceOf(XrpcTooLong);
		expect(pulled).toBeLessThan(20);
	});

	it('does not take a failure too long to read for an empty one', async () => {
		const res = new Response(body(5000), { status: 400 });
		expect(await readXrpc(res, 1000)).toBeNull();
		// Within the limit and not JSON, it reads as empty, as without a limit.
		expect(await readXrpc(new Response('not json', { status: 502 }), 1000)).toEqual({
			ok: false,
			status: 502,
			error: null
		});
		expect(await readXrpc(new Response('"text"'), 1000)).toEqual({
			ok: true,
			status: 200,
			data: {}
		});
	});

	it('names the call and nothing from the answer', async () => {
		const handle = vi.fn<XrpcHandle>(async () => new Response(body(5000)));
		const failure = (await xrpc(handle, 'com.example.get', { query: {} }, { maxBytes: 10 }).catch(
			(e: unknown) => e
		)) as Error;
		expect(failure.name).toBe('XrpcTooLong');
		expect(failure.message).not.toContain('xxx');
	});
});
