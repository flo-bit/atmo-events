import { describe, expect, it } from 'vitest';
import { memoryKV } from './__fixtures__/kv';
import { listKeys } from './kv';

describe('listKeys', () => {
	it('returns the rest of each key under the prefix, every page', async () => {
		const kv = memoryKV(2);
		for (const key of ['p:1', 'p:2', 'p:3', 'q:1']) await kv.put(key, '1');
		expect(await listKeys(kv, 'p:')).toEqual(['1', '2', '3']);
	});
});
