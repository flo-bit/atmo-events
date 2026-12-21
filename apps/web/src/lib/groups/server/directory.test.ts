import { describe, expect, it } from 'vitest';
import { directoryQuery } from './directory';

/** The bytes of the LIKE pattern listPublic makes of a word. */
const pattern = (word: string) =>
	new TextEncoder().encode(`%${word.replace(/[\\%_]/g, '\\$&')}%`).length;

describe('directoryQuery', () => {
	it('is the words of a search in lower case, one space apart, and nothing for none', () => {
		expect(directoryQuery('  Knit   CLUB ')).toBe('knit club');
		expect(directoryQuery('Über')).toBe('über');
		for (const blank of [null, undefined, '', '   ']) expect(directoryQuery(blank)).toBeUndefined();
	});

	it('keeps the first eight words, as listPublic takes no more', () => {
		expect(directoryQuery('a b c d e f g h i j')).toBe('a b c d e f g h');
	});

	it('cuts each word to a pattern D1 takes, of 50 bytes, counting escapes and letters past ASCII', () => {
		const long = directoryQuery('x'.repeat(64))!;
		expect(long).toBe('x'.repeat(48));
		expect(pattern(directoryQuery('%'.repeat(40))!)).toBeLessThanOrEqual(50);
		expect(directoryQuery('%'.repeat(40))).toBe('%'.repeat(24));
		const wide = directoryQuery('ö'.repeat(40))!;
		expect(pattern(wide)).toBeLessThanOrEqual(50);
		expect(wide).toBe('ö'.repeat(24));
		// A letter of two UTF-16 units is never split.
		expect(directoryQuery('𝔸'.repeat(20))).toBe('𝔸'.repeat(12));
	});

	it('is at most 200 characters, dropping whole words from the end', () => {
		const query = directoryQuery(Array.from({ length: 8 }, () => 'y'.repeat(48)).join(' '))!;
		expect(query.length).toBeLessThanOrEqual(200);
		expect(query.split(' ')).toHaveLength(4);
	});
});
