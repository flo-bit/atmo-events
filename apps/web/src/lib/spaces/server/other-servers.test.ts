import { describe, expect, it, vi } from 'vitest';
import { generateClientAssertionKey, OAuthSession } from '@atcute/oauth-node-client';
import { fetchOtherServer, guardedSession, timeLimitedNetwork } from './other-servers';

// A network on the public atproto network holds the runtime's own fetch, and on Workers that fetch
// refuses to run as a method of another object. vite dev doesn't refuse, so only a built Worker
// showed this. This stands in for it, held directly, with no wrapper to hide the call.
const runtimeFetch = vi.hoisted(
	() =>
		function (this: unknown, input?: unknown, init?: RequestInit): Promise<Response> {
			if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
			if (String(input).includes('stalled')) {
				return new Promise((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
				});
			}
			return Promise.resolve(new Response('answered'));
		}
);
vi.mock('#lib/atproto/network.js', async () => {
	const { createAtprotoNetwork } = await import('@svelte-atproto/oauth/network');
	const network = createAtprotoNetwork({ fetch: runtimeFetch });
	return { atprotoNetwork: () => network };
});

describe('calls to the runtime fetch', () => {
	it('fetchOtherServer gets an answer', async () => {
		const res = await fetchOtherServer(new URL('https://pds.test/xrpc/x'), { method: 'GET' });
		expect(await res.text()).toBe('answered');
	});

	it('the identity lookups get an answer', async () => {
		const res = await timeLimitedNetwork().fetch('https://plc.test/did:plc:abc');
		expect(await res.text()).toBe('answered');
	});

	// The library stops the loser of its DNS and https race this way.
	it('an identity lookup still stops when its own signal does', { timeout: 1000 }, async () => {
		const own = new AbortController();
		const lookup = timeLimitedNetwork().fetch('https://stalled.test/', { signal: own.signal });
		own.abort();
		await expect(lookup).rejects.toBeDefined();
	});
});

// The OAuth library's own session, as `restoreSession` hands one out, over a server that answers
// what a test tells it to. What matters is what reaches the runtime's fetch: every request the
// library makes for one call, its retries included.
describe('a stored session, guarded', () => {
	type Seen = { url: string; redirect: RequestRedirect; signal: AbortSignal; auth: string | null };

	async function session(answers: (() => Response)[]) {
		const seen: Seen[] = [];
		const send = async (request: Request) => {
			seen.push({
				url: request.url,
				redirect: request.redirect,
				signal: request.signal,
				auth: request.headers.get('authorization')
			});
			return (answers.shift() ?? (() => Response.json({ ok: true })))();
		};
		let token = 'first';
		const made = new OAuthSession(
			{
				dpopKey: await generateClientAssertionKey('test'),
				dpopNonces: { get: async () => undefined, set: async () => {} },
				serverMetadata: {}
			} as never,
			'did:plc:hosthosthosthosthosthost',
			{
				getSession: async (_did: string, refresh: unknown) => {
					if (refresh === true) token = 'fresh';
					return {
						tokenSet: { aud: 'https://pds.test', token_type: 'DPoP', access_token: token }
					};
				},
				deleteStored: async () => {}
			} as never,
			send as never
		);
		return { seen, made };
	}

	const challenge = (error: string, nonce?: string) => () =>
		new Response('{}', {
			status: 401,
			headers: {
				'www-authenticate': `DPoP error="${error}"`,
				...(nonce ? { 'dpop-nonce': nonce } : {})
			}
		});

	it('sends every request with redirects off and a time limit', async () => {
		const { seen, made } = await session([]);
		const res = await guardedSession(made)('/xrpc/com.example.read?x=1', { method: 'GET' });
		expect(res.status).toBe(200);
		expect(seen).toHaveLength(1);
		expect(seen[0].url).toBe('https://pds.test/xrpc/com.example.read?x=1');
		expect(seen[0].redirect).toBe('manual');
		expect(seen[0].signal.aborted).toBe(false);
	});

	it('keeps both on the library’s retry with a new nonce', async () => {
		const { seen, made } = await session([challenge('use_dpop_nonce', 'n1')]);
		const res = await guardedSession(made)('/xrpc/com.example.read', { method: 'GET' });
		expect(res.status).toBe(200);
		expect(seen.map((one) => one.redirect)).toEqual(['manual', 'manual']);
		expect(seen[1].signal.aborted).toBe(false);
	});

	it('keeps both on the library’s retry with a fresh token', async () => {
		const { seen, made } = await session([challenge('invalid_token')]);
		const whole = new AbortController();
		const res = await guardedSession(made, whole.signal)('/xrpc/com.example.write', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{}'
		});
		expect(res.status).toBe(200);
		expect(seen.map((one) => one.auth)).toEqual(['DPoP first', 'DPoP fresh']);
		expect(seen.map((one) => one.redirect)).toEqual(['manual', 'manual']);
		// The retry is under the same limit as the first try.
		whole.abort();
		expect(seen.map((one) => one.signal.aborted)).toEqual([true, true]);
	});

	it('hands back a redirect as the answer it is, and goes nowhere', async () => {
		const { seen, made } = await session([
			() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.test/' } })
		]);
		const res = await guardedSession(made)('/xrpc/com.example.read', { method: 'GET' });
		expect(res.status).toBe(302);
		expect(res.ok).toBe(false);
		expect(seen.map((one) => one.url)).toEqual(['https://pds.test/xrpc/com.example.read']);
	});

	it('stops with the caller’s own signal too, and never lets a caller turn redirects back on', async () => {
		const { seen, made } = await session([]);
		const own = new AbortController();
		await guardedSession(made)('/xrpc/com.example.read', {
			method: 'GET',
			redirect: 'follow',
			signal: own.signal
		});
		expect(seen[0].redirect).toBe('manual');
		own.abort();
		expect(seen[0].signal.aborted).toBe(true);
	});
});
