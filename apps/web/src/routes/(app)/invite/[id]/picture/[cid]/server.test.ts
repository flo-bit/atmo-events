import { beforeEach, describe, expect, it, vi } from 'vitest';

// How an invite link's picture is served. Who gets one is `readInvitePicture`'s to decide, and is
// tested with it (src/lib/private-events/server/invites.test.ts).
const read = vi.fn();
vi.mock('#lib/private-events/server/invites.js', () => ({ readInvitePicture: read }));

const { GET } = await import('./+server');

const ID = 'aaaaaaaaaaaaaaaaaaaaaa';
const CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const BYTES = new Uint8Array([137, 80, 78, 71]);

function request(headers: Record<string, string> = {}, params = { id: ID, cid: CID }) {
	return {
		params,
		request: new Request(`https://atmo.example/invite/${params.id}/picture/${params.cid}`, {
			headers
		}),
		locals: { session: null },
		cookies: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
		getClientAddress: () => '192.0.2.7'
	} as never;
}

async function answer(res: Response) {
	return {
		status: res.status,
		body: new Uint8Array(await res.arrayBuffer()),
		headers: Object.fromEntries(res.headers)
	};
}

beforeEach(() => {
	read.mockReset();
	read.mockResolvedValue({ state: 'picture', bytes: BYTES, type: 'image/png' });
});

describe('a picture on an invite link’s page', () => {
	it('is served as the image the record says it is, and as nothing that could run', async () => {
		const event = request();
		const res = await answer(await GET(event));
		expect(res.status).toBe(200);
		expect(res.body).toEqual(BYTES);
		expect(res.headers).toEqual({
			'content-type': 'image/png',
			'x-content-type-options': 'nosniff',
			'content-security-policy': "default-src 'none'; sandbox",
			'cache-control': 'private, no-cache',
			etag: `"${CID}"`,
			'cross-origin-resource-policy': 'same-origin'
		});
		expect(read).toHaveBeenCalledExactlyOnceWith(event, { id: ID, cid: CID, held: false });
	});

	it('is kept by the browser alone, and asked about again before each use', async () => {
		const { headers } = await answer(await GET(request()));
		// Never a shared cache, and never shown again without asking: a copy must not outlive
		// the link or the pending invitation.
		expect(headers['cache-control']).toBe('private, no-cache');
		expect(headers['cache-control']).not.toMatch(/public|max-age|immutable/);
	});

	it('tells a browser that holds it so, with the same caching rules and no bytes', async () => {
		read.mockResolvedValue({ state: 'unchanged' });
		const res = await answer(await GET(request({ 'if-none-match': `"${CID}"` })));
		expect(read).toHaveBeenCalledWith(expect.anything(), { id: ID, cid: CID, held: true });
		expect(res.status).toBe(304);
		expect(res.body).toHaveLength(0);
		expect(res.headers).toMatchObject({ 'cache-control': 'private, no-cache', etag: `"${CID}"` });
	});

	it('takes a browser to hold it only when it names this very picture', async () => {
		for (const tag of ['"other"', CID, `W/"${CID}"`, '*', '']) {
			read.mockClear();
			await GET(request(tag ? { 'if-none-match': tag } : {}));
			expect(read).toHaveBeenCalledWith(expect.anything(), { id: ID, cid: CID, held: false });
		}
	});

	it('answers one way for everything that must not be told apart', async () => {
		read.mockResolvedValue({ state: 'none' });
		const res = await answer(await GET(request()));
		expect(res.status).toBe(404);
		expect(new TextDecoder().decode(res.body)).toBe('Not found');
		expect(res.headers).toEqual({
			'content-type': 'text/plain; charset=utf-8',
			'x-content-type-options': 'nosniff',
			'cache-control': 'no-store'
		});
	});

	it('says to try again for a limit and for a failure, uncached, and never why', async () => {
		for (const [state, status] of [
			['busy', 429],
			['unavailable', 503]
		] as const) {
			read.mockResolvedValue({ state });
			const res = await answer(await GET(request()));
			expect(res.status).toBe(status);
			expect(res.headers['cache-control']).toBe('no-store');
			expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
			expect(new TextDecoder().decode(res.body)).toBe('This picture could not be read right now.');
		}
	});
});
