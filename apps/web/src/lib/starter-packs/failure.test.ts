import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RepositoryRejection } from './failure';

const now = 1_798_000_000;
function delay(reset: string, remaining = '0', retry = '') {
	return new RepositoryRejection('write', {
		status: 429,
		headers: new Headers({
			'RateLimit-Reset': reset,
			'RateLimit-Remaining': remaining,
			'Retry-After': retry
		})
	}).retryMs;
}

describe('PDS backpressure', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(now * 1000);
	});
	afterEach(() => {
		vi.useRealTimers();
	});
	it('interprets an exhausted PDS reset as epoch seconds and respects the longer delay', () => {
		const reset = String(now + 10_800);
		expect(delay(reset)).toBe(10_800_000);
		expect(delay(reset, '0', '120')).toBe(10_800_000);
		expect(delay(reset, '0', new Date((now + 11_000) * 1000).toUTCString())).toBe(11_000_000);
		expect(delay(reset, '0', 'invalid')).toBe(10_800_000);
	});
	it('ignores malformed, stale and non-exhausted hints and caps both inputs at a day', () => {
		expect(delay(String(now + 90_000))).toBe(86_400_000);
		expect(delay('bad', '0', '999999')).toBe(86_400_000);
		expect(delay(String(now - 1))).toBe(0);
		expect(delay(`${now + 60}.5`)).toBe(0);
		expect(delay(String(now + 60), '2')).toBe(0);
		expect(delay(String(now + 60), '')).toBe(0);
	});
});
