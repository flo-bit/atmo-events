import { describe, expect, it } from 'vitest';
import { posterType } from './poster-type.js';

describe('poster type', () => {
	it.each([
		'A',
		'東京で音楽を楽しむ週末のコンサート',
		'Café 👩🏾‍🎤 & Friends',
		'لقاء الموسيقى',
		'Get Active Again: A 75-Minute Basketball Program'
	])('fits %s into the ticket', (title) => {
		const { lines, step } = posterType(title, 162, 108);
		expect(lines.length * step).toBeLessThanOrEqual(108);
		expect(lines.every((line) => line.width <= 162)).toBe(true);
		expect(
			lines
				.map((line) => line.text)
				.join('')
				.replaceAll(' ', '')
		).toEqual(title.replaceAll(' ', ''));
	});

	it('truncates a long unbroken title only between graphemes', () => {
		const { lines } = posterType('👩🏾‍🎤'.repeat(200), 162, 108);
		expect(lines.at(-1)?.text).toMatch(/…$/);
		for (const line of lines) expect(line.text).toMatch(/^(👩🏾‍🎤)+…?$/u);
	});
});
