import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	generateClientAssertionKey,
	MemoryStore,
	OAuthClient,
	OAuthSession
} from '@atcute/oauth-node-client';
import { createAtprotoNetwork } from '@svelte-atproto/oauth/network';
import {
	fetchOtherServer,
	guardedSession,
	oauthNetwork,
	timeLimitedNetwork,
	withOAuthLimits
} from './other-servers';

// A test that times out never reaches its own clean-up, and a time limit left cut short would fail
// the tests after it for no reason of theirs.
afterEach(() => {
	vi.restoreAllMocks();
});

/** Every time limit asked for while `run` runs, in milliseconds, each cut to `ms` so that a test
 *  can watch one run out. */
async function withShortLimits<T>(ms: number, run: (asked: number[]) => Promise<T>): Promise<T> {
	const real = AbortSignal.timeout.bind(AbortSignal);
	const asked: number[] = [];
	const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((limit) => {
		asked.push(limit);
		return real(ms);
	});
	try {
		return await run(asked);
	} finally {
		spy.mockRestore();
	}
}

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
			'did:plc:hosthosthosthosthosthost',
			{
				getSession: async (_sessionId: string, refresh: unknown) => {
					if (refresh === true) token = 'fresh';
					return {
						tokenSet: {
							sub: 'did:plc:hosthosthosthosthosthost',
							aud: 'https://pds.test',
							token_type: 'DPoP',
							access_token: token
						}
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
		// A request has a signal of its own even when none was given, so "not aborted" proves
		// nothing: the limit asked for is checked, and that it is the request's that runs out.
		await withShortLimits(20, async (asked) => {
			const res = await guardedSession(made)('/xrpc/com.example.read?x=1', { method: 'GET' });
			expect(res.status).toBe(200);
			expect(asked).toEqual([8_000]);
			expect(seen).toHaveLength(1);
			expect(seen[0].url).toBe('https://pds.test/xrpc/com.example.read?x=1');
			expect(seen[0].redirect).toBe('manual');
			expect(seen[0].signal.aborted).toBe(false);
			await new Promise((done) => setTimeout(done, 60));
			expect(seen[0].signal.aborted).toBe(true);
		});
	});

	it('gives up on a server that never answers', async () => {
		// A session whose server ignores everything but the end of the request's signal.
		const stalled = {
			handle: (_pathname: string, init: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
				})
		};
		await withShortLimits(20, async () => {
			await expect(
				guardedSession(stalled)('/xrpc/com.example.read', { method: 'GET' })
			).rejects.toMatchObject({ name: 'TimeoutError' });
		});
	});

	it('keeps both on the library’s retry with a new nonce', async () => {
		const { seen, made } = await session([challenge('use_dpop_nonce', 'n1')]);
		const res = await guardedSession(made)('/xrpc/com.example.read', { method: 'GET' });
		expect(res.status).toBe(200);
		expect(seen.map((one) => one.redirect)).toEqual(['manual', 'manual']);
		expect(seen[1].signal.aborted).toBe(false);
	});

	it('keeps the time limit on the retry: it runs out for the second request too', async () => {
		const { seen, made } = await session([challenge('use_dpop_nonce', 'n1')]);
		await withShortLimits(20, async (asked) => {
			await guardedSession(made)('/xrpc/com.example.read', { method: 'GET' });
			// One limit for the call, carried by both requests.
			expect(asked).toEqual([8_000]);
			expect(seen).toHaveLength(2);
			await new Promise((done) => setTimeout(done, 60));
			expect(seen.map((one) => one.signal.aborted)).toEqual([true, true]);
		});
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

// The network the OAuth library is given. The library calls fetch in two shapes, and the limit has
// to hold for both without dropping a signal the request already has.
describe('the network the OAuth library sends everything through', () => {
	type Seen = {
		shape: 'address' | 'request';
		url: string;
		method: string;
		redirect: RequestRedirect | undefined;
		signal: AbortSignal | undefined;
	};

	/** A network over a transport that records what reaches it, and stalls an address that says so
	 *  until its signal ends it. */
	function network() {
		const seen: Seen[] = [];
		const transport = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const request = input instanceof Request ? input : undefined;
			const url = request ? request.url : String(input);
			const signal = init?.signal ?? request?.signal ?? undefined;
			seen.push({
				shape: request ? 'request' : 'address',
				url,
				method: (init?.method ?? request?.method ?? 'GET').toUpperCase(),
				redirect: init?.redirect ?? request?.redirect,
				signal
			});
			if (!url.includes('stalled')) return Promise.resolve(Response.json({ ok: true }));
			return new Promise((_resolve, reject) => {
				signal?.addEventListener('abort', () => reject(signal.reason));
			});
		};
		return { seen, limited: withOAuthLimits(createAtprotoNetwork({ fetch: transport })) };
	}

	it('gives a read 8 seconds and anything else 20, in either shape a library calls fetch in', async () => {
		const { limited } = network();
		await withShortLimits(5_000, async (asked) => {
			await limited.fetch('https://as.test/.well-known/oauth-authorization-server', {
				headers: { accept: 'application/json' },
				redirect: 'manual'
			});
			await limited.fetch(new Request('https://pds.test/xrpc/com.example.read'));
			await limited.fetch('https://as.test/oauth/token', { method: 'POST', body: 'a=b' });
			await limited.fetch(
				new Request('https://as.test/oauth/token', { method: 'POST', body: 'a=b' })
			);
			await limited.fetch(new Request('https://pds.test/x', { method: 'DELETE' }));
			expect(asked).toEqual([8_000, 8_000, 20_000, 20_000, 20_000]);
		});
	});

	it('ends a request that never answers, in either shape', async () => {
		const { limited } = network();
		await withShortLimits(20, async () => {
			await expect(limited.fetch('https://stalled.test/a')).rejects.toMatchObject({
				name: 'TimeoutError'
			});
			await expect(limited.fetch(new Request('https://stalled.test/b'))).rejects.toMatchObject({
				name: 'TimeoutError'
			});
			await expect(
				limited.fetch(new Request('https://stalled.test/c', { method: 'POST', body: 'x' }))
			).rejects.toMatchObject({ name: 'TimeoutError' });
		});
	});

	it('keeps a signal given as an option beside an address', async () => {
		const { limited } = network();
		const own = new AbortController();
		const pending = limited.fetch('https://stalled.test/a', { signal: own.signal });
		own.abort(new Error('the caller gave up'));
		await expect(pending).rejects.toThrow('the caller gave up');
	});

	// The shape the trap is in: the OAuth library signs a `Request` and passes it alone, so the
	// signal is the request's own. It is a stored session's whole-use limit, or the deadline of
	// the lock a token refresh runs under.
	it('keeps the signal of a request passed alone, which looking only at options would drop', async () => {
		const { seen, limited } = network();
		const own = new AbortController();
		const pending = limited.fetch(
			new Request('https://stalled.test/token', {
				method: 'POST',
				body: 'grant_type=refresh_token',
				signal: own.signal
			})
		);
		own.abort(new Error('the lock ran out'));
		await expect(pending).rejects.toThrow('the lock ran out');
		expect(seen[0].shape).toBe('request');
	});

	it('ends with whichever comes first: its own signal or the limit', async () => {
		const { limited } = network();
		const never = new AbortController();
		await withShortLimits(20, async () => {
			await expect(
				limited.fetch(new Request('https://stalled.test/a', { signal: never.signal }))
			).rejects.toMatchObject({ name: 'TimeoutError' });
		});
	});

	it('sends nothing but a read on to a redirect’s target, and leaves a read as it was asked', async () => {
		const { seen, limited } = network();
		await limited.fetch('https://as.test/oauth/token', { method: 'POST', body: 'a=b' });
		await limited.fetch(new Request('https://as.test/oauth/revoke', { method: 'POST', body: 'a' }));
		// Even when asked to follow.
		await limited.fetch('https://as.test/oauth/par', {
			method: 'post',
			body: 'a=b',
			redirect: 'follow'
		});
		await limited.fetch('https://pds.test/xrpc/com.example.read');
		await limited.fetch('https://plc.test/did:plc:abc', { redirect: 'manual' });
		await limited.fetch(new Request('https://pds.test/xrpc/com.example.read'));
		expect(seen.map((one) => `${one.method} ${one.redirect}`)).toEqual([
			'POST manual',
			'POST manual',
			'POST manual',
			'GET undefined',
			'GET manual',
			'GET follow'
		]);
	});

	it('sends a request’s body and headers on unchanged', async () => {
		const bodies: string[] = [];
		const limited = withOAuthLimits(
			createAtprotoNetwork({
				fetch: async (input, init) => {
					const request = new Request(input, init);
					bodies.push(`${request.headers.get('dpop')}|${await request.text()}`);
					return Response.json({});
				}
			})
		);
		await limited.fetch(
			new Request('https://as.test/oauth/token', {
				method: 'POST',
				headers: { dpop: 'proof', 'content-type': 'application/x-www-form-urlencoded' },
				body: 'grant_type=refresh_token&refresh_token=r'
			})
		);
		expect(bodies).toEqual(['proof|grant_type=refresh_token&refresh_token=r']);
	});

	it('runs the runtime’s own fetch as the runtime wants it run', async () => {
		// `runtimeFetch` above throws "Illegal invocation" when it is run as a method.
		const res = await oauthNetwork().fetch('https://pds.test/xrpc/x');
		expect(await res.text()).toBe('answered');
		const posted = await oauthNetwork().fetch(new Request('https://pds.test/', { method: 'POST' }));
		expect(await posted.text()).toBe('answered');
	});

	it('leaves an isolated network isolated: its addresses are still checked, its redirects refused', async () => {
		const inner = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			void init;
			return Response.json({});
		});
		const isolated = createAtprotoNetwork({
			mode: 'isolated',
			namespace: 'test',
			allowedOrigins: ['https://inside.test'],
			plc: 'https://inside.test',
			doh: 'https://inside.test',
			fetch: inner
		});
		const limited = withOAuthLimits(isolated);
		expect(limited.isolated).toBe(true);
		expect(limited.assertUrl).toBe(isolated.assertUrl);
		await expect(limited.fetch('https://outside.test/x')).rejects.toThrow(/outside/);
		await limited.fetch('https://inside.test/x', { method: 'POST', body: 'a' });
		// The profile's own rule wins underneath, and the limit is still there.
		expect(inner.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
		expect(inner.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
	});
});

// The two guards together, as they are in the deployed app: a stored session's requests go out
// through `guardedSession`, are signed by the OAuth library, which hands the runtime a `Request`
// and nothing beside it, and then pass through the library's network.
describe('a guarded session over the OAuth network', () => {
	async function stalledSession() {
		const shapes: string[] = [];
		const stalls = ((input: RequestInfo | URL, init?: RequestInit) => {
			shapes.push(
				input instanceof Request && init?.signal === undefined ? 'request alone' : 'other'
			);
			const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
			return new Promise<Response>((_resolve, reject) => {
				signal?.addEventListener('abort', () => reject(signal.reason));
			});
		}) as typeof globalThis.fetch;
		// What reaches the network from the library, before the network adds its limit.
		const arrives: string[] = [];
		const limited = withOAuthLimits(createAtprotoNetwork({ fetch: stalls }));
		const made = new OAuthSession(
			{
				dpopKey: await generateClientAssertionKey('test'),
				dpopNonces: { get: async () => undefined, set: async () => {} },
				serverMetadata: {}
			} as never,
			'did:plc:hosthosthosthosthosthost',
			'did:plc:hosthosthosthosthosthost',
			{
				getSession: async () => ({
					tokenSet: {
						sub: 'did:plc:hosthosthosthosthosthost',
						aud: 'https://pds.stalled.test',
						token_type: 'DPoP',
						access_token: 't'
					}
				}),
				deleteStored: async () => {}
			} as never,
			((input: RequestInfo | URL, init?: RequestInit) => {
				arrives.push(input instanceof Request && init === undefined ? 'request alone' : 'other');
				return limited.fetch(input, init);
			}) as never
		);
		return { made, arrives, shapes };
	}

	it('still ends with the whole use’s limit, which rides on the request the library signed', async () => {
		const { made, arrives } = await stalledSession();
		const whole = new AbortController();
		const pending = guardedSession(made, whole.signal)('/xrpc/com.example.write', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{}'
		});
		// Let the library sign and send it.
		await new Promise((done) => setTimeout(done, 50));
		// The shape the trap is in.
		expect(arrives).toEqual(['request alone']);
		whole.abort(new Error('the whole use ran out'));
		await expect(pending).rejects.toThrow('the whole use ran out');
	});

	it('ends with the request’s own 8 seconds before the network’s 20 for a write', async () => {
		const { made } = await stalledSession();
		const real = AbortSignal.timeout.bind(AbortSignal);
		const asked: number[] = [];
		// The session's limit is cut short; the network's is left far away.
		const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
			asked.push(ms);
			return real(ms === 8_000 ? 20 : 60_000);
		});
		try {
			await expect(
				guardedSession(made)('/xrpc/com.example.write', { method: 'POST', body: '{}' })
			).rejects.toMatchObject({ name: 'TimeoutError' });
			expect(asked).toEqual([8_000, 20_000]);
		} finally {
			spy.mockRestore();
		}
	});
});

// The gap itself, with the OAuth library's own client: restoring a stored session reads the
// account's authorization server metadata first, with no time limit of its own, also when the
// stored token is still good.
describe('restoring a stored session whose server never answers', () => {
	const did = 'did:plc:attackerattackerattacker';

	async function client(fetch: typeof globalThis.fetch) {
		const sessions = new MemoryStore<string, unknown>();
		await sessions.set(did, {
			dpopKey: await generateClientAssertionKey('k'),
			authMethod: { method: 'none' },
			tokenSet: {
				iss: 'https://as.stalled.test',
				sub: did,
				aud: 'https://pds.stalled.test',
				scope: 'atproto',
				access_token: 'a',
				refresh_token: 'r',
				token_type: 'DPoP',
				expires_at: Date.now() + 3_600_000
			}
		});
		return new OAuthClient({
			metadata: { redirect_uris: ['http://127.0.0.1:5454/oauth/callback'], scope: 'atproto' },
			actorResolver: {
				resolve: async () => {
					throw new Error('unused');
				}
			},
			fetch,
			stores: { sessions, states: new MemoryStore() }
		} as never);
	}

	const asked: string[] = [];
	/** Answers when a request's signal ends it, and not before. */
	const stalls = ((input: RequestInfo | URL, init?: RequestInit) => {
		asked.push(String(input instanceof Request ? input.url : input));
		const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
		return new Promise<Response>((_resolve, reject) => {
			signal?.addEventListener('abort', () => reject(signal.reason));
		});
	}) as typeof globalThis.fetch;

	it('waits without end on the library’s own, which is what held the cron', async () => {
		asked.length = 0;
		const restoring = (await client(stalls)).restore(did as never).then(
			() => 'restored',
			() => 'gave up'
		);
		const waited = new Promise((done) => setTimeout(() => done('still waiting'), 300));
		expect(await Promise.race([restoring, waited])).toBe('still waiting');
		expect(asked).toEqual(['https://as.stalled.test/.well-known/oauth-authorization-server']);
	});

	it('gives up within the limit through the network the app now hands it', async () => {
		asked.length = 0;
		const limited = withOAuthLimits(createAtprotoNetwork({ fetch: stalls }));
		await withShortLimits(30, async (limits) => {
			const restoring = (await client(limited.fetch)).restore(did as never).then(
				() => 'restored',
				() => 'gave up'
			);
			const waited = new Promise((done) => setTimeout(() => done('still waiting'), 1_000));
			expect(await Promise.race([restoring, waited])).toBe('gave up');
			// The library's own 30 seconds for reading the stored session, then the read of the
			// server's metadata, under the 8 second limit for a read.
			expect(limits).toEqual([30_000, 8_000]);
		});
		expect(asked).toEqual(['https://as.stalled.test/.well-known/oauth-authorization-server']);
	});
});
