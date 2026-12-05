import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@atmo-dev/contrail';
import { getCachedProfileCounts, getProfileCounts, LARGE_ACCOUNT_EVENTS } from './profile-counts';

const did = 'did:plc:alice';
const databases: DatabaseSync[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
	vi.unstubAllGlobals();
});

function setup() {
	const sqlite = new DatabaseSync(':memory:');
	databases.push(sqlite);
	sqlite.exec(`
		CREATE TABLE records_event (uri TEXT PRIMARY KEY, did TEXT, cid TEXT DEFAULT 'cid', record TEXT);
		CREATE TABLE records_rsvp (uri TEXT PRIMARY KEY, did TEXT, cid TEXT DEFAULT 'cid', record TEXT);
		CREATE TABLE moderation_hidden (subject TEXT, cid TEXT, starts_at INTEGER, exp INTEGER);
	`);
	const db = {
		prepare: (sql: string) => ({
			bind: (...args: SQLInputValue[]) => ({ first: async () => sqlite.prepare(sql).get(...args) })
		})
	} as unknown as Database;
	function event(key: string, author = did, parent?: string) {
		const uri = `at://${author}/community.lexicon.calendar.event/${key}`;
		sqlite
			.prepare('INSERT INTO records_event (uri, did, record) VALUES (?, ?, ?)')
			.run(
				uri,
				author,
				JSON.stringify({ additionalData: parent ? { parentEvent: { uri: parent } } : undefined })
			);
		return uri;
	}
	let i = 0;
	function rsvp(uri: string, status = 'going', author = did) {
		const rsvpUri = `at://${author}/community.lexicon.calendar.rsvp/${++i}`;
		sqlite
			.prepare('INSERT INTO records_rsvp (uri, did, record) VALUES (?, ?, ?)')
			.run(
				rsvpUri,
				author,
				JSON.stringify({ subject: { uri }, status: `community.lexicon.calendar.rsvp#${status}` })
			);
		return rsvpUri;
	}
	const hide = (subject: string) =>
		sqlite.prepare("INSERT INTO moderation_hidden (subject, cid) VALUES (?, '')").run(subject);
	return { db, event, rsvp, hide };
}

describe('profile event totals', () => {
	it('counts all-time events beyond preview/page limits, excluding conference talks', async () => {
		const { db, event } = setup();
		for (let i = 0; i < 130; i++) event(String(i));
		event('talk', did, 'at://conference');
		event('other', 'did:plc:other');
		expect(await getProfileCounts(db, did)).toEqual({ created: 130, rsvpd: 0 });
	});

	it('counts distinct going/interested events, excluding declined, missing, and other actors’ RSVPs', async () => {
		const { db, event, rsvp } = setup();
		const one = event('one');
		const two = event('two', 'did:plc:other');
		rsvp(one);
		rsvp(one, 'interested');
		rsvp(two, 'interested');
		rsvp(event('declined'), 'notgoing');
		rsvp('at://missing');
		rsvp(event('another-viewer'), 'going', 'did:plc:other');
		expect(await getProfileCounts(db, did)).toEqual({ created: 3, rsvpd: 2 });
	});

	it('enforces visibility for created events, RSVP records and referenced event authors', async () => {
		const { db, event, rsvp, hide } = setup();
		rsvp(event('visible'));
		const hiddenEvent = event('hidden');
		rsvp(hiddenEvent);
		hide(hiddenEvent);
		hide(rsvp(event('hidden-rsvp')));
		rsvp(event('hidden-author', 'did:plc:hidden'));
		hide('did:plc:hidden');
		expect(await getProfileCounts(db, did)).toEqual({ created: 2, rsvpd: 1 });
		hide(did);
		expect(await getProfileCounts(db, did)).toEqual({ created: 0, rsvpd: 0 });
	});

	it('omits unavailable counts rather than pretending they are zero', async () => {
		const { db } = setup();
		expect(await getProfileCounts(db, did)).toEqual({ created: 0, rsvpd: 0 });
		expect(
			await getProfileCounts(
				{
					prepare() {
						throw new Error('unavailable');
					}
				} as unknown as Database,
				did
			)
		).toBeUndefined();
	});

	describe('from the edge cache', () => {
		/** A stand-in for `caches.default` that records how long each entry may be kept. */
		function edgeCache() {
			const entries = new Map<string, Response>();
			const kept: Record<string, string | null> = {};
			vi.stubGlobal('caches', {
				default: {
					match: async (request: Request) => entries.get(request.url)?.clone(),
					put: async (request: Request, response: Response) => {
						kept[request.url] = response.headers.get('cache-control');
						entries.set(request.url, response);
					}
				}
			});
			return { kept: () => Object.values(kept) };
		}

		it('counts once, then answers from the cache, a minute at a time for a person', async () => {
			const { db, event } = setup();
			const cache = edgeCache();
			event('one');
			expect(await getCachedProfileCounts(db, did)).toEqual({ created: 1, rsvpd: 0 });
			event('two');
			expect(await getCachedProfileCounts(db, did)).toEqual({ created: 1, rsvpd: 0 });
			expect(cache.kept()).toEqual(['max-age=60']);
			// Another account has an entry of its own.
			expect(await getCachedProfileCounts(db, 'did:plc:bob')).toEqual({ created: 0, rsvpd: 0 });
		});

		it('keeps an importer`s totals for an hour', async () => {
			const { db, event } = setup();
			const cache = edgeCache();
			for (let i = 0; i < LARGE_ACCOUNT_EVENTS; i++) event(`e${i}`);
			expect((await getCachedProfileCounts(db, did))?.created).toBe(LARGE_ACCOUNT_EVENTS);
			expect(cache.kept()).toEqual(['max-age=3600']);
		});

		it('does not keep a count that failed', async () => {
			const cache = edgeCache();
			const broken = {
				prepare() {
					throw new Error('unavailable');
				}
			} as unknown as Database;
			expect(await getCachedProfileCounts(broken, did)).toBeUndefined();
			expect(cache.kept()).toEqual([]);
		});
	});
});
