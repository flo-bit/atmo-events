import { describe, expect, it } from 'vitest';
import {
	assignCanonical,
	covers,
	dedupEntry,
	linkKey,
	sameEvent,
	textKey,
	type EventFields,
	type Member
} from './event-duplicates';

const NOW = Date.parse('2026-12-05T00:00:00Z');
const VENUE = [
	{
		$type: 'community.lexicon.location.address',
		name: 'Chickie Wah Wah',
		street: '2828 Canal St.',
		locality: 'New Orleans',
		region: 'LA',
		country: 'US'
	}
];

function fields(over: Partial<EventFields> = {}): EventFields {
	return {
		name: 'Larry Keel & Jon Stickley',
		startsAt: '2026-12-11T23:30:00-06:00',
		endsAt: null,
		status: 'community.lexicon.calendar.event#scheduled',
		showInDiscovery: null,
		isChild: false,
		locations: JSON.stringify(VENUE),
		uris: JSON.stringify([{ uri: 'https://www.wwoz.org/events/1401166', name: 'Website' }]),
		sourceUrls: [],
		descriptionLength: 0,
		mediaCount: 0,
		...over
	};
}
function entry(over: Partial<EventFields> = {}) {
	const made = dedupEntry(fields(over), NOW);
	if (!made) throw new Error('no entry');
	return made;
}
let made = 0;
function member(over: Partial<EventFields> = {}, more: Partial<Member> = {}): Member {
	const { features, ends } = entry(over);
	return { uri: `at://did:plc:a/e/${made++}`, features, ends, rsvps: 0, timeUs: made, ...more };
}

describe('keys', () => {
	it('folds case, accents, punctuation and spacing in names', () => {
		expect(textKey('  Café —  MÜLLER! ')).toBe('cafe muller');
		expect(textKey('“Confluence”: The Tina Freeman Collection')).toBe(
			textKey('confluence the tina freeman collection')
		);
		expect(textKey(undefined)).toBe('');
	});
	it('compares links without scheme, www, tracking, fragment or trailing slash', () => {
		expect(linkKey('https://www.Luma.com/ssq17at8/?utm_source=x#top')).toBe('luma.com/ssq17at8');
		expect(linkKey('http://luma.com/ssq17at8')).toBe('luma.com/ssq17at8');
		expect(linkKey('https://example.com/e?id=7')).toBe('example.com/e?id=7');
	});
	it('ignores links many events share, and links that are not web pages', () => {
		expect(linkKey('https://coconutscomedyclubs.com/')).toBe('');
		expect(linkKey('https://laugh.town/cdn/p/posters/39978928289c6696.webp')).toBe('');
		expect(linkKey('at://did:plc:x/town.laugh.db.venue/3mpe')).toBe('');
		expect(linkKey('not a url')).toBe('');
	});
});

describe('which records take part', () => {
	it('puts the same instant in one bucket whatever the offset it is written with', () => {
		const local = entry({ startsAt: '2026-12-11T23:30:00-06:00' });
		const utc = entry({ startsAt: '2026-12-12T05:30:00.000Z' });
		const other = entry({ startsAt: '2026-12-11T23:30:00Z' });
		expect(utc.bucket).toBe(local.bucket);
		expect(other.bucket).not.toBe(local.bucket);
	});
	it('keeps a cancelled copy apart from a scheduled one', () => {
		expect(entry({ status: 'community.lexicon.calendar.event#cancelled' }).bucket).not.toBe(
			entry().bucket
		);
	});
	it('leaves out what no shared list shows or nothing could be matched by', () => {
		expect(dedupEntry(fields({ name: ' ' }), NOW)).toBeNull();
		expect(dedupEntry(fields({ startsAt: 'soon' }), NOW)).toBeNull();
		expect(dedupEntry(fields({ isChild: true }), NOW)).toBeNull();
		expect(dedupEntry(fields({ showInDiscovery: 0 }), NOW)).toBeNull();
		expect(dedupEntry(fields({ startsAt: '2026-12-01T00:00:00Z' }), NOW)).toBeNull();
		expect(dedupEntry(fields({ locations: null, uris: null }), NOW)).toBeNull();
		expect(dedupEntry(fields({ locations: '{broken', uris: 'x' }), NOW)).toBeNull();
	});
	it('keeps an event that started long ago for as long as it runs', () => {
		const running = fields({ startsAt: '2026-09-01T00:00:00Z', endsAt: '2027-03-01T00:00:00Z' });
		expect(dedupEntry(running, NOW)?.ends).toBe(Date.parse('2027-03-01T00:00:00Z'));
	});
	it('reads a link from where an importer says the event came from', () => {
		const imported = entry({ uris: null, sourceUrls: ['https://luma.com/ssq17at8', undefined] });
		expect(imported.features.u).toEqual(['luma.com/ssq17at8']);
	});
});

describe('the same event', () => {
	const geo = (latitude: string, longitude: string) => ({
		$type: 'community.lexicon.location.geo',
		latitude,
		longitude
	});
	const bare = { locations: null };
	it('is one with a link in common, even when one copy has no place', () => {
		expect(sameEvent(entry().features, entry(bare).features)).toBe(true);
	});
	it('is one at the same venue or street in the same town, without any link', () => {
		const a = entry({ uris: null });
		const b = entry({
			uris: null,
			locations: JSON.stringify([{ ...VENUE[0], street: undefined }])
		});
		const c = entry({ uris: null, locations: JSON.stringify([{ ...VENUE[0], name: undefined }]) });
		expect(sameEvent(a.features, b.features)).toBe(true);
		expect(sameEvent(a.features, c.features)).toBe(true);
	});
	it('is one on the same spot of the map, as two geocoders place it', () => {
		const a = entry({ uris: null, locations: JSON.stringify([geo('40.018021', '-105.275284')]) });
		const b = entry({ uris: null, locations: JSON.stringify([geo('40.017792', '-105.275471')]) });
		expect(sameEvent(a.features, b.features)).toBe(true);
	});
	it('is not one for a name and a time alone', () => {
		const a = entry({
			uris: JSON.stringify([{ uri: 'https://skylinecomedy.com/shows/384915' }]),
			locations: JSON.stringify([
				{ name: 'Skyline', street: '1004 S Olde Oneida St', locality: 'Appleton' }
			])
		});
		const b = entry({
			uris: JSON.stringify([{ uri: 'https://bricktowncomedy.com/shows/384798' }]),
			locations: JSON.stringify([
				{ name: 'Bricktown', street: '409 E California Ave', locality: 'Oklahoma City' }
			])
		});
		expect(sameEvent(a.features, b.features)).toBe(false);
	});
	it('is not one in two towns or kilometres apart, even with a link in common', () => {
		const tour = JSON.stringify([{ uri: 'https://coconutscomedyclubs.com/buy-tickets' }]);
		const clearwater = entry({
			uris: tour,
			locations: JSON.stringify([{ street: '2950 Gulf to Bay Blvd', locality: 'Clearwater' }])
		});
		const beach = entry({
			uris: tour,
			locations: JSON.stringify([{ street: '6000 Gulf Blvd', locality: 'St. Pete Beach' }])
		});
		expect(sameEvent(clearwater.features, beach.features)).toBe(false);
		const here = entry({ uris: tour, locations: JSON.stringify([geo('27.96124', '-82.71468')]) });
		const there = entry({ uris: tour, locations: JSON.stringify([geo('27.73227', '-82.74643')]) });
		expect(sameEvent(here.features, there.features)).toBe(false);
	});
	it('does not take a venue or a street for a place without its town', () => {
		const library = (locality?: string) =>
			entry({
				uris: null,
				locations: JSON.stringify([
					{ name: 'Public Library', street: '1 Main St', locality },
					geo(locality === 'Salem' ? '44.94' : '42.52', '-123.03')
				])
			});
		expect(library().features.v).toEqual([]);
		expect(library().features.s).toEqual([]);
		expect(sameEvent(library('Salem').features, library('Springfield').features)).toBe(false);
	});
});

describe('which copy is listed', () => {
	it('prefers the copy with RSVPs, then the one in UTC, then the most complete, then the oldest', () => {
		const plain = member();
		const complete = member({ descriptionLength: 400, mediaCount: 1 });
		const answered = member({}, { rsvps: 2 });
		expect(assignCanonical([plain, complete])).toEqual(
			new Map([
				[complete.uri, null],
				[plain.uri, complete.uri]
			])
		);
		const listed = assignCanonical([plain, complete, answered]);
		expect(listed.get(answered.uri)).toBeNull();
		expect(listed.get(plain.uri)).toBe(answered.uri);
		expect(listed.get(complete.uri)).toBe(answered.uri);
		const older = member({}, { timeUs: 1 });
		const newer = member({}, { timeUs: 2 });
		expect(assignCanonical([newer, older]).get(newer.uri)).toBe(older.uri);
		// The one whose start is written in UTC, even over a more complete one written with an
		// offset, as long as it can stand in for it: the lists compare starts as text.
		const inUtc = member({ startsAt: '2026-12-12T05:30:00Z' }, { timeUs: 9 });
		expect(assignCanonical([older, inUtc]).get(older.uri)).toBe(inUtc.uri);
		expect(assignCanonical([complete, inUtc]).get(complete.uri)).toBe(inUtc.uri);
		const answeredOffset = member({}, { rsvps: 1 });
		expect(assignCanonical([answeredOffset, inUtc]).get(inUtc.uri)).toBe(answeredOffset.uri);
		// A UTC copy without a place cannot stand in for one with an address: the complete one
		// stays first and covers it.
		const bareUtc = member({ startsAt: '2026-12-12T05:30:00Z', locations: null });
		expect(assignCanonical([complete, bareUtc]).get(bareUtc.uri)).toBe(complete.uri);
		expect(assignCanonical([complete, bareUtc]).get(complete.uri)).toBeNull();
	});
	it('gives the same answer whatever order the copies come in', () => {
		const copies = [
			member(),
			member(),
			member({ descriptionLength: 50 }),
			member({}, { rsvps: 1 })
		];
		const forward = assignCanonical(copies);
		const backward = assignCanonical([...copies].reverse());
		for (const { uri } of copies) expect(backward.get(uri)).toBe(forward.get(uri));
	});
	it('carries sameness over: a copy with only a link joins copies with only a place', () => {
		const linked = member({ locations: null });
		const both = member({ descriptionLength: 10 });
		const placed = member({ uris: null });
		const listed = assignCanonical([linked, placed, both]);
		expect([...listed.values()].filter((value) => value === null)).toHaveLength(1);
		expect(listed.get(both.uri)).toBeNull();
	});
	it('keeps unrelated events of one bucket all listed', () => {
		const a = member({
			uris: JSON.stringify([{ uri: 'https://a.example/open-mic' }]),
			locations: JSON.stringify([{ name: 'A', locality: 'Tacoma' }])
		});
		const b = member({
			uris: JSON.stringify([{ uri: 'https://b.example/open-mic' }]),
			locations: JSON.stringify([{ name: 'B', locality: 'Spokane' }])
		});
		expect([...assignCanonical([a, b]).values()]).toEqual([null, null]);
	});
	it('keeps a copy listed when the preferred one lacks what a list needs from it', () => {
		const bare = member({ locations: null }, { rsvps: 3 });
		const placed = member();
		expect(covers(bare, placed)).toBe(false);
		expect(covers(placed, bare)).toBe(true);
		expect([...assignCanonical([bare, placed]).values()]).toEqual([null, null]);
		const open = member({ endsAt: null }, { rsvps: 1 });
		const ending = member({ endsAt: '2026-12-12T08:00:00Z' });
		expect(covers(open, ending)).toBe(false);
		const short = member({ endsAt: '2026-12-12T07:00:00Z' }, { rsvps: 1 });
		const long = member({ endsAt: '2027-03-01T00:00:00Z' });
		expect(covers(short, long)).toBe(false);
		expect(covers(long, short)).toBe(true);
	});
	it('leaves a single record, and an absurdly large bucket, alone', () => {
		const one = member();
		expect(assignCanonical([one])).toEqual(new Map([[one.uri, null]]));
		const many = Array.from({ length: 201 }, () => member());
		expect([...assignCanonical(many).values()].every((value) => value === null)).toBe(true);
	});
});
