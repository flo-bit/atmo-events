import { beforeEach, describe, expect, it, vi } from 'vitest';
import { waitUntil } from 'cloudflare:workers';

const init = vi.hoisted(() => vi.fn<(db: unknown, options: unknown) => Promise<void>>());
vi.mock('@atmo-dev/contrail', async (original) => ({
	...(await original<typeof import('@atmo-dev/contrail')>()),
	Contrail: class {
		init = init;
	}
}));
vi.mock('@atmo-dev/contrail/server', () => ({ createHandler: () => vi.fn() }));
import { ensureInit } from './index';

const database = () => ({}) as D1Database;
beforeEach(() => {
	init.mockReset();
	vi.mocked(waitUntil).mockReset();
});

describe('initializing contrail once per isolate', () => {
	it('gives each request its own init while none has finished, then runs none', async () => {
		const db = database();
		const finish: Array<() => void> = [];
		init.mockImplementation(() => new Promise<void>((resolve) => finish.push(resolve)));

		// The first request's init never settles, as when its request ended before it did.
		void ensureInit(db);
		const second = ensureInit(db);
		expect(init).toHaveBeenCalledTimes(2);
		finish[1]();
		await second;

		await ensureInit(db);
		expect(init).toHaveBeenCalledTimes(2);
	});

	it('keeps an init going after its request, for contrail`s own waiters', async () => {
		init.mockResolvedValue();
		await ensureInit(database());
		expect(waitUntil).toHaveBeenCalledExactlyOnceWith(expect.any(Promise));
	});

	it('runs again after a failed init', async () => {
		const db = database();
		init.mockRejectedValueOnce(new Error('D1 DB is overloaded'));
		await expect(ensureInit(db)).rejects.toThrow('overloaded');
		init.mockResolvedValue();
		await ensureInit(db);
		expect(init).toHaveBeenCalledTimes(2);
	});
});
