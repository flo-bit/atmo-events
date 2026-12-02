import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	prune: vi.fn<(db: unknown, options?: { limit?: number }) => Promise<number>>(async () => 2)
}));
vi.mock('@svelte-atproto/oauth/server/stores/cloudflare', () => ({
	pruneD1Sessions: mocks.prune
}));
import { pruneOAuthSessions } from './prune';

const db = {} as D1Database;
beforeEach(() => {
	vi.resetAllMocks();
	mocks.prune.mockResolvedValue(2);
});

describe('pruning stored OAuth sessions from the every-minute cron', () => {
	it('prunes in one minute of the day', async () => {
		vi.spyOn(console, 'log').mockImplementation(() => {});
		expect(await pruneOAuthSessions(db, new Date('2026-12-02T03:17:30Z'))).toBe(2);
		expect(mocks.prune).toHaveBeenCalledExactlyOnceWith(db, { limit: 1000 });
	});
	it('does nothing in the other 1439', async () => {
		let runs = 0;
		for (let minute = 0; minute < 24 * 60; minute++) {
			const at = new Date(Date.UTC(2026, 11, 2, 0, minute));
			if ((await pruneOAuthSessions(db, at)) !== null) runs++;
		}
		expect(runs).toBe(1);
		expect(mocks.prune).toHaveBeenCalledOnce();
	});
	it('goes on while a call deletes all it may, and stops after five', async () => {
		vi.spyOn(console, 'log').mockImplementation(() => {});
		const due = new Date('2026-12-02T03:17:00Z');
		mocks.prune.mockResolvedValueOnce(1000).mockResolvedValueOnce(1000).mockResolvedValueOnce(7);
		expect(await pruneOAuthSessions(db, due)).toBe(2007);
		expect(mocks.prune).toHaveBeenCalledTimes(3);

		mocks.prune.mockReset();
		mocks.prune.mockResolvedValue(1000);
		expect(await pruneOAuthSessions(db, due)).toBe(5000);
		expect(mocks.prune).toHaveBeenCalledTimes(5);
	});
});
