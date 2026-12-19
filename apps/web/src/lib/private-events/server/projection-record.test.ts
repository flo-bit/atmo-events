import { describe, expect, it } from 'vitest';
import * as v from '@atcute/lexicons/validations';
import { mainSchema as eventSchema } from '../../../lexicon-types/types/community/lexicon/calendar/event';
import { EVENT_COLLECTION } from '../ids';
import { eventForProjection } from './projection-record';

const RECORD = {
	$type: EVENT_COLLECTION,
	name: 'Dinner',
	createdAt: '2026-11-04T00:00:00.000Z',
	startsAt: '2026-11-07T00:00:00.000Z'
};
const CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const picture = (more: Record<string, unknown> = {}) => ({
	role: 'thumbnail',
	content: { $type: 'blob', ref: { $link: CID }, mimeType: 'image/webp', size: 1234 },
	aspect_ratio: { width: 800, height: 800 },
	...more
});
const menu = { name: 'Menu', uri: 'https://example.com/menu' };
const flyer = { name: 'Event Image', uri: 'https://images.example.com/flyer.jpg' };
const poster = { url: 'https://images.example.com/poster.jpg' };

/** The package's rule for what a hook may return, as its README states it: keys and array items
 *  may go, kept items stay in order, and every value kept is exactly the author's. A result that
 *  breaks it is treated as a failure, and the event is left out whole. */
function onlyRemoves(result: unknown, source: unknown): boolean {
	if (Array.isArray(result)) {
		if (!Array.isArray(source)) return false;
		let at = 0;
		for (const item of result) {
			while (at < source.length && !onlyRemoves(item, source[at])) at++;
			if (at === source.length) return false;
			at++;
		}
		return true;
	}
	if (result && typeof result === 'object') {
		if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
		return Object.keys(result).every(
			(key) =>
				Object.hasOwn(source, key) &&
				onlyRemoves(
					(result as Record<string, unknown>)[key],
					(source as Record<string, unknown>)[key]
				)
		);
	}
	return Object.is(result, source);
}

/** The hook's answer for a record as the package hands it over: a copy, in JSON form. */
function cleaned(record: Record<string, unknown>) {
	const source = structuredClone(record);
	const result = eventForProjection(structuredClone(record));
	expect(onlyRemoves(result, source)).toBe(true);
	return result;
}

const passes = (record: unknown) => v.safeParse(eventSchema, record).ok;

describe('eventForProjection', () => {
	it('gives back the same record when the lexicon takes its pictures', () => {
		const record = { ...RECORD, poster, uris: [flyer, menu], media: [picture()] };
		expect(eventForProjection(record)).toBe(record);
		expect(eventForProjection(RECORD)).toBe(RECORD);
	});

	it('leaves out an image link that is no link, and keeps the rest of the event', () => {
		const broken = { name: 'Event Image', uri: 'not a link' };
		const record = { ...RECORD, poster, uris: [broken, menu, flyer] };
		expect(passes(record)).toBe(false);
		const result = cleaned(record);
		expect(result).toEqual({ ...RECORD, poster, uris: [menu, flyer] });
		expect(passes(result)).toBe(true);
	});

	it('mends an event another app wrote, whose image links are not what the lexicon takes', () => {
		const record = {
			...RECORD,
			somethingElse: { kept: true },
			uris: [
				{ name: 'Event Image' },
				{ name: 'Event Image', uri: 12 },
				// A scheme the package's validator refuses, though the one used here takes it.
				{ name: 'Event Image', uri: '9p://images.example.com/a.jpg' },
				menu
			]
		};
		const result = cleaned(record);
		expect(result).toEqual({ ...RECORD, somethingElse: { kept: true }, uris: [menu] });
		expect(passes(result)).toBe(true);
	});

	it('keeps the generated default marker, even on a picture it mends', () => {
		const marked = picture({ atmoGenerated: 'default' });
		const record = { ...RECORD, media: [marked] };
		expect(cleaned(record)).toEqual(record);
		const old = picture({ atmoGenerated: 'default', aspect_ratio: '4:3' });
		expect(cleaned({ ...RECORD, media: [old] }).media).toEqual([
			{ role: 'thumbnail', content: old.content, atmoGenerated: 'default' }
		]);
	});

	it('mends an event saved before the lexicon checked pictures: a refused size or alt text goes, the picture stays', () => {
		const old = picture({ aspect_ratio: '4:3', alt: 12 });
		const record = { ...RECORD, media: [old, picture({ role: 'header' })] };
		expect(passes(record)).toBe(false);
		const result = cleaned(record);
		expect(result.media).toEqual([
			{ role: 'thumbnail', content: old.content },
			picture({ role: 'header' })
		]);
		expect(passes(result)).toBe(true);
	});

	it('leaves out a picture that is none even without its size and alt text, and those past the sixteenth', () => {
		const none = { role: 'thumbnail', content: 'https://images.example.com/a.jpg' };
		const many = Array.from({ length: 18 }, (_, i) => picture({ role: `role-${i}` }));
		const record = { ...RECORD, media: [none, ...many] };
		expect(passes(record)).toBe(false);
		const result = cleaned(record);
		expect(result.media).toEqual(many.slice(0, 16));
		expect(passes(result)).toBe(true);
	});

	it('leaves out what the package checks strictly: a blob in the old form, one that is no image, one too large', () => {
		const good = picture({ role: 'header' });
		const oldForm = { role: 'thumbnail', content: { cid: CID, mimeType: 'image/jpeg' } };
		const video = picture({ content: { ...good.content, mimeType: 'video/mp4' } });
		const large = picture({ content: { ...good.content, size: 12_000_000 } });
		const result = cleaned({ ...RECORD, media: [oldForm, video, good, large] });
		expect(result.media).toEqual([good]);
	});

	it('removes every picture when none is taken, and the event still passes', () => {
		const record = {
			...RECORD,
			uris: [{ name: 'Event Image', uri: 'nope' }],
			media: ['nope', null]
		};
		const result = cleaned(record);
		expect(result).toEqual({ ...RECORD, uris: [], media: [] });
		expect(passes(result)).toBe(true);
	});

	it('leaves an event that is refused for another reason as it is, as its page shows none', () => {
		// A link that is no picture's: the page reading the PDS shows no such event either.
		const badLink = { ...RECORD, uris: [{ name: 'Menu', uri: 'not a link' }, flyer] };
		expect(eventForProjection(badLink)).toBe(badLink);
		const record = { ...RECORD, startsAt: 'next Friday', uris: 'not a list', media: { a: 1 } };
		expect(eventForProjection(record)).toBe(record);
		expect(passes(record)).toBe(false);
	});
});
