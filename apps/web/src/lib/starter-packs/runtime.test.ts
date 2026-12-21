import { ClientResponseError } from '@atcute/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
	getBotHandle: vi.fn(),
	waitForPackIndex: vi.fn(),
	flush: vi.fn(),
	getOrCreate: vi.fn(),
	mappings: vi.fn(),
	reconcile: vi.fn(),
	defer: vi.fn()
}));
vi.mock('#lib/bot/session.js', () => ({ getBotHandle: mocks.getBotHandle }));
vi.mock('./indexed', () => ({ waitForPackIndex: mocks.waitForPackIndex }));
vi.mock('#lib/contrail/index.js', () => ({ getServerClient: () => ({}) }));
vi.mock('./service', () => ({
	StarterPackService: class {
		getOrCreate = mocks.getOrCreate;
		stage = 'write';
		mappings = async () =>
			(await mocks.mappings()).map((m: { event: string }) => ({ ...m, key: m.event }));
		reconcile = mocks.reconcile;
		defer = mocks.defer;
	}
}));
import { RepositoryRejection } from './failure';
import { getEventStarterPack, syncEventStarterPacks } from './runtime';
const DB = {} as D1Database;
const state = new Map<string, string>();
const kv = {
	get: vi.fn(async (key: string) => JSON.parse(state.get(key) ?? 'null')),
	put: vi.fn(async (key: string, value: string) => {
		state.set(key, value);
	})
};
const env = {
	BOT_IDENTIFIER: 'bot.test',
	BOT_APP_PASSWORD: 'secret',
	DB,
	BOT_SESSIONS: kv
} as unknown as Cloudflare.Env;
beforeEach(() => {
	vi.resetAllMocks();
	state.clear();
	mocks.getBotHandle.mockResolvedValue({ client: {}, did: 'did:plc:bot', flush: mocks.flush });
	mocks.mappings.mockResolvedValue([]);
});
describe('starter-pack background work', () => {
	it('rotates failed attempts independently of the repository and reports only aggregates', async () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		try {
			mocks.mappings.mockResolvedValue(
				Array.from({ length: 7 }, (_, i) => ({ event: `private${i}` }))
			);
			mocks.reconcile.mockRejectedValue(new Error('private payload'));
			await expect(syncEventStarterPacks(env, DB)).rejects.toThrow();
			expect(info).toHaveBeenCalledWith(
				expect.objectContaining({ due: 7, attempted: 5, failed: 5, deferred: 5, unstarted: 2 })
			);
			mocks.reconcile.mockResolvedValue(undefined);
			await syncEventStarterPacks(env, DB);
			expect(mocks.reconcile).toHaveBeenCalledTimes(7);
			expect(JSON.stringify([info.mock.calls, log.mock.calls])).not.toContain('private');
		} finally {
			log.mockRestore();
			info.mockRestore();
		}
	});
	it('stops on shared rejection, honors Retry-After and retries a different pack first', async () => {
		vi.useFakeTimers();
		try {
			mocks.mappings.mockResolvedValue([{ event: 'first' }, { event: 'second' }]);
			mocks.reconcile.mockRejectedValueOnce(
				new RepositoryRejection('write', {
					status: 429,
					headers: new Headers({ 'retry-after': '480' })
				})
			);
			await expect(syncEventStarterPacks(env, DB)).rejects.toThrow();
			await vi.advanceTimersByTimeAsync(479_999);
			await syncEventStarterPacks(env, DB);
			expect(mocks.getBotHandle).toHaveBeenCalledOnce();
			expect(mocks.reconcile).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(1);
			await syncEventStarterPacks(env, DB);
			expect(mocks.reconcile.mock.calls.map(([event]) => event)).toEqual([
				'first',
				'second',
				'first'
			]);
		} finally {
			vi.useRealTimers();
		}
	});
	it('isolates bare pack 5xx responses and resets the streak on success', async () => {
		mocks.mappings.mockResolvedValue(
			['large', 'small', 'other', 'last'].map((event) => ({ event }))
		);
		mocks.reconcile.mockImplementation(async (event: string) => {
			if (event === 'large' || event === 'other')
				throw new RepositoryRejection('write', { status: 502, headers: new Headers() });
		});
		await expect(syncEventStarterPacks(env, DB)).rejects.toThrow('Starter-pack');
		expect(mocks.reconcile.mock.calls.map(([event]) => event)).toEqual([
			'large',
			'small',
			'other',
			'last'
		]);
		expect(state.has('packs:v1:bot.test:until')).toBe(false);
	});
	it('opens the circuit after two consecutive server errors on distinct packs', async () => {
		mocks.mappings.mockResolvedValue(['a', 'b', 'c'].map((event) => ({ event })));
		mocks.reconcile
			.mockRejectedValueOnce(
				new RepositoryRejection('metadata', { status: 500, headers: new Headers() })
			)
			.mockRejectedValueOnce(
				new RepositoryRejection('write', { status: 502, headers: new Headers() })
			);
		await expect(syncEventStarterPacks(env, DB)).rejects.toThrow('Starter-pack');
		expect(mocks.reconcile).toHaveBeenCalledTimes(2);
		expect(state.has('packs:v1:bot.test:until')).toBe(true);
		await syncEventStarterPacks(env, DB);
		expect(mocks.getBotHandle).toHaveBeenCalledOnce();
	});
	it.each([
		['commit', 503, ''],
		['items', 502, ''],
		['write', 503, '900'],
		['write', 403, '']
	] as const)('stops immediately on shared %s %i backpressure', async (stage, status, retry) => {
		mocks.mappings.mockResolvedValue([{ event: 'a' }, { event: 'b' }]);
		mocks.reconcile.mockRejectedValueOnce(
			new RepositoryRejection(stage, { status, headers: new Headers({ 'Retry-After': retry }) })
		);
		await expect(syncEventStarterPacks(env, DB)).rejects.toThrow('Starter-pack');
		expect(mocks.reconcile).toHaveBeenCalledOnce();
		expect(state.has('packs:v1:bot.test:until')).toBe(true);
	});
	it('does not replace a visible longer cooldown or shorten its TTL after overlapping checks', async () => {
		mocks.mappings.mockResolvedValue([{ event: 'first' }]);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		mocks.reconcile
			.mockRejectedValueOnce(
				new RepositoryRejection('write', {
					status: 429,
					headers: new Headers({ 'retry-after': '86400' })
				})
			)
			.mockImplementationOnce(async () => {
				await gate;
				throw new RepositoryRejection('write', { status: 429, headers: new Headers() });
			});
		const first = expect(syncEventStarterPacks(env, DB)).rejects.toThrow('Starter-pack');
		const second = expect(syncEventStarterPacks(env, DB)).rejects.toThrow('Starter-pack');
		await first;
		const until = state.get('packs:v1:bot.test:until');
		release();
		await second;
		expect(until).toBeDefined();
		expect(state.get('packs:v1:bot.test:until')).toBe(until);
		expect(kv.put.mock.calls.filter(([key]) => key.endsWith(':until'))).toHaveLength(1);
	});
	it('backs off scheduled login on XRPC 429 without logging credentials or deferring packs', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.useFakeTimers();
		try {
			mocks.getBotHandle.mockRejectedValueOnce(
				new ClientResponseError({
					status: 429,
					headers: new Headers({ 'retry-after': '600' }),
					data: { error: 'private', message: 'secret' }
				})
			);
			await expect(syncEventStarterPacks(env, DB)).rejects.toThrow('Starter-pack');
			expect(error.mock.calls).toEqual([
				[{ message: 'packs.failed', stage: 'login', category: 'rate-limit', timeout: 'none' }]
			]);
			expect(state.has('packs:v1:bot.test')).toBe(false);
			await vi.advanceTimersByTimeAsync(599_999);
			await syncEventStarterPacks(env, DB);
			expect(mocks.getBotHandle).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(1);
			await syncEventStarterPacks(env, DB);
			expect(mocks.getBotHandle).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
			error.mockRestore();
		}
	});
	it('does not present a missing worklist as zero backlog or leak the provider error', async () => {
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			mocks.mappings.mockRejectedValue(new Error('private'));
			await expect(syncEventStarterPacks(env, DB)).rejects.toThrow('Starter-pack');
			expect(info).toHaveBeenCalledWith(
				expect.objectContaining({ due: null, unstarted: null, oldestAgeMs: null })
			);
			expect(error).toHaveBeenCalledWith({
				message: 'packs.failed',
				stage: 'mappings',
				category: 'other',
				timeout: 'none'
			});
		} finally {
			info.mockRestore();
			error.mockRestore();
		}
	});
	it('reports failed independent backoff persistence', async () => {
		mocks.mappings.mockResolvedValue([{ event: 'broken' }]);
		mocks.reconcile.mockRejectedValue(new Error('secret'));
		kv.put.mockRejectedValueOnce(new Error('secret'));
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		try {
			await expect(syncEventStarterPacks(env, DB)).rejects.toThrow('Starter-pack');
			expect(kv.put).toHaveBeenCalledOnce();
			expect(info).toHaveBeenCalledWith(
				expect.objectContaining({ failed: 1, deferred: 0, stop: 'failed' })
			);
		} finally {
			info.mockRestore();
		}
	});
	it('returns existing/created URLs and always flushes rotated credentials', async () => {
		mocks.getOrCreate.mockResolvedValue('https://bsky.app/starter-pack/bot/pack');
		expect(await getEventStarterPack(env, 'event')).toBe('https://bsky.app/starter-pack/bot/pack');
		expect(mocks.flush).toHaveBeenCalledTimes(1);
		expect(mocks.waitForPackIndex).toHaveBeenCalledWith(
			{},
			'https://bsky.app/starter-pack/bot/pack'
		);
		mocks.getOrCreate.mockRejectedValue(new Error('write failed'));
		await expect(getEventStarterPack(env, 'event')).rejects.toThrow('write failed');
		expect(mocks.flush).toHaveBeenCalledTimes(2);
	});
	it('does not authenticate when the bot is unconfigured', async () => {
		await syncEventStarterPacks({} as Cloudflare.Env, DB);
		expect(mocks.getBotHandle).not.toHaveBeenCalled();
	});
	it('uses the atproto worklist, skips recently attempted packs, and bounds each tick', async () => {
		mocks.mappings.mockResolvedValue([
			{ event: 'recent', lastAttemptAt: new Date().toISOString() },
			...Array.from({ length: 8 }, (_, n) => ({
				event: `event${n}`,
				lastAttemptAt: new Date(n * 1000).toISOString()
			}))
		]);
		await syncEventStarterPacks(env, DB);
		expect(mocks.reconcile.mock.calls.map(([uri]) => uri)).toEqual([
			'event0',
			'event1',
			'event2',
			'event3',
			'event4'
		]);
		expect(mocks.flush).toHaveBeenCalledTimes(1);
	});
	it('leaves near-deadline work due and reserves three seconds for cleanup', async () => {
		vi.useFakeTimers();
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		try {
			mocks.mappings.mockImplementationOnce(async () => {
				await new Promise((resolve) => setTimeout(resolve, 9_000));
				return [{ event: 'slow' }, { event: 'later' }];
			});
			mocks.reconcile.mockImplementationOnce(
				() => new Promise((resolve) => setTimeout(resolve, 14_000))
			);
			const run = syncEventStarterPacks(env, DB);
			await vi.advanceTimersByTimeAsync(23_000);
			await run;
			expect(mocks.reconcile).toHaveBeenCalledOnce();
			expect(info).toHaveBeenCalledWith(
				expect.objectContaining({ stop: 'budget', synced: 1, unstarted: 1 })
			);
		} finally {
			info.mockRestore();
			vi.useRealTimers();
		}
	});
	it('shares one run budget across packs, saves backoff and stops before starting later packs', async () => {
		vi.useFakeTimers();
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			mocks.mappings.mockResolvedValue([{ event: 'first' }, { event: 'slow' }, { event: 'later' }]);
			mocks.reconcile
				.mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 20_000)))
				.mockImplementationOnce(
					(_uri, signal: AbortSignal) =>
						new Promise((_resolve, reject) => {
							signal.addEventListener('abort', () => reject(signal.reason), { once: true });
						})
				);
			const failed = expect(syncEventStarterPacks(env, DB)).rejects.toThrow('Starter-pack');
			await vi.advanceTimersByTimeAsync(27_000);
			expect(mocks.flush).toHaveBeenCalledOnce();
			await failed;
			expect(mocks.reconcile.mock.calls.map(([uri]) => uri)).toEqual(['first', 'slow']);
			expect(mocks.reconcile.mock.calls[0][1]).toBe(mocks.reconcile.mock.calls[1][1]);
			expect(mocks.defer).not.toHaveBeenCalled();
			expect(mocks.flush).toHaveBeenCalledTimes(1);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
			log.mockRestore();
		}
	});
	it('isolates per-event failures and persists backoff rather than starving the next pack', async () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.mappings.mockResolvedValue([{ event: 'broken' }, { event: 'healthy' }]);
		mocks.reconcile.mockRejectedValueOnce(new Error('RSVP fetch failed'));
		await expect(syncEventStarterPacks(env, DB)).rejects.toThrow();
		expect(mocks.defer).not.toHaveBeenCalled();
		await syncEventStarterPacks(env, DB);
		expect(mocks.reconcile).toHaveBeenCalledTimes(2);
		expect(mocks.reconcile).toHaveBeenCalledWith('healthy', expect.any(AbortSignal));
		expect(mocks.flush).toHaveBeenCalledTimes(2);
		log.mockRestore();
	});
});
