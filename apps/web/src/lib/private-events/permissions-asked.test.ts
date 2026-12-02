import { describe, expect, it } from 'vitest';
import {
	askedReturnTo,
	forgetAsked,
	privateEventAccess,
	rememberAsked,
	takeAsked
} from './permissions-asked';

const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const at = (path: string) => new URL(path, 'https://atmo.example.com');

describe('coming back from asking for private event permissions', () => {
	it('tells the person who asked that their server said no', () => {
		expect(privateEventAccess(at(askedReturnTo('/create', ALICE)), ALICE)).toBe('refused');
	});

	it('keeps the page’s own query, and holds one mark after asking again', () => {
		const back = at(askedReturnTo(askedReturnTo('/create?audience=private', ALICE), ALICE));
		expect(back.searchParams.get('audience')).toBe('private');
		expect(back.searchParams.getAll('asked')).toEqual([ALICE]);
	});

	it('offers the ask to someone who hasn’t asked, or was sent the address by someone who did', () => {
		expect(privateEventAccess(at('/create'), ALICE)).toBe('ask');
		expect(privateEventAccess(at(askedReturnTo('/create', ALICE)), BOB)).toBe('ask');
	});
});

/** A tab's storage. */
function tab() {
	const items = new Map<string, string>();
	return {
		items,
		getItem: (key: string) => items.get(key) ?? null,
		setItem: (key: string, value: string) => void items.set(key, value),
		removeItem: (key: string) => void items.delete(key)
	};
}

describe('remembering the ask in the tab, for a page whose address must not name the person', () => {
	const PATH = '/invite/aaaaaaaaaaaaaaaaaaaaaa';

	it('tells the person who asked, on the page they asked from, once', () => {
		const storage = tab();
		rememberAsked(PATH, ALICE, storage);
		expect(takeAsked(PATH, ALICE, Date.now(), storage)).toBe('refused');
		expect(storage.items.size).toBe(0);
		expect(takeAsked(PATH, ALICE, Date.now(), storage)).toBe('ask');
	});

	it('offers the ask to someone else, and on another page', () => {
		const storage = tab();
		rememberAsked(PATH, ALICE, storage);
		expect(takeAsked(PATH, BOB, Date.now(), storage)).toBe('ask');
		rememberAsked(PATH, ALICE, storage);
		expect(takeAsked('/invite/bbbbbbbbbbbbbbbbbbbbbb', ALICE, Date.now(), storage)).toBe('ask');
	});

	it('forgets after a quarter of an hour, and when the ask could not be started', () => {
		const storage = tab();
		rememberAsked(PATH, ALICE, storage);
		expect(takeAsked(PATH, ALICE, Date.now() + 16 * 60_000, storage)).toBe('ask');
		rememberAsked(PATH, ALICE, storage);
		forgetAsked(storage);
		expect(takeAsked(PATH, ALICE, Date.now(), storage)).toBe('ask');
	});

	it('offers the ask when there is no storage, or what is in it is not ours', () => {
		expect(takeAsked(PATH, ALICE, Date.now(), undefined)).toBe('ask');
		const storage = tab();
		for (const junk of [
			'nonsense',
			'null',
			'{"path":1}',
			JSON.stringify({ path: PATH, did: ALICE })
		]) {
			storage.items.set('atmo:asked-private-events', junk);
			expect(takeAsked(PATH, ALICE, Date.now(), storage)).toBe('ask');
		}
		const broken = {
			getItem: () => {
				throw new Error('denied');
			},
			setItem: () => {
				throw new Error('denied');
			},
			removeItem: () => {
				throw new Error('denied');
			}
		};
		rememberAsked(PATH, ALICE, broken);
		forgetAsked(broken);
		expect(takeAsked(PATH, ALICE, Date.now(), broken)).toBe('ask');
	});
});
