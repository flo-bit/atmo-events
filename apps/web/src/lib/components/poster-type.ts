let graphemes: Intl.Segmenter | undefined;
const eastAsian = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function splitTitle(title: string) {
	if (typeof Intl.Segmenter !== 'function') return Array.from(title);
	graphemes ??= new Intl.Segmenter('en', { granularity: 'grapheme' });
	return Array.from(graphemes.segment(title), ({ segment }) => segment);
}

// Approximate advance in em for choosing breaks only. SVG sets the final
// width, so this needs neither a font download nor a DOM measurement pass.
function advance(char: string) {
	if (/^[ilI.,!:'‘’| ]$/.test(char)) return 0.28;
	if (/^[MWmw@%]$/.test(char)) return 0.88;
	if (/^\p{Lu}/u.test(char)) return 0.69;
	if (
		/^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Armenian}\p{Script=Georgian}\p{Number}]/u.test(
			char
		)
	)
		return 0.54;
	if (/^[\u2000-\u206f]$/u.test(char)) return 0.5;
	return char.codePointAt(0)! < 128 ? 0.42 : 1;
}

export function posterType(title: string, width: number, height: number, condensed = false) {
	const chars = splitTitle(title.trim().replace(/\s+/gu, ' '));
	const units = chars.map(advance);
	const leading =
		eastAsian.test(title) || /[\p{Script=Arabic}\p{Emoji_Presentation}]/u.test(title) ? 1.15 : 0.97;
	const scale = condensed ? 0.7 : 0.94;
	for (let size = 100; size >= 14; size -= 2) {
		if (size * leading > height) continue;
		const limit = width / size / scale;
		const lines: { text: string; width: number }[] = [];
		let start = 0;
		while (start < chars.length) {
			let end = start;
			let space = -1;
			let used = 0;
			while (end < chars.length && used + units[end] <= limit) {
				if (chars[end] === ' ') space = end;
				used += units[end++];
			}
			const last = (lines.length + 2) * size * leading > height;
			const truncate = last && end < chars.length && size === 14;
			if (truncate) {
				while (used + 1 > limit) used -= units[--end];
			} else if (end < chars.length && chars[end] !== ' ') {
				// East Asian titles often have no spaces between words.
				if (!eastAsian.test(chars[end])) {
					if (space > start) end = space;
					else if (size > 14) break;
				}
			}
			const text = chars.slice(start, end).join('').trimEnd() + (truncate ? '…' : '');
			const length = units.slice(start, end).reduce((a, b) => a + b, 0) + Number(truncate);
			lines.push({ text, width: length * size * scale });
			start = end + Number(chars[end] === ' ');
			if (last) break;
		}
		if (start >= chars.length || size === 14) return { lines, size, step: size * leading };
	}
	throw new Error('Insufficient poster height');
}
