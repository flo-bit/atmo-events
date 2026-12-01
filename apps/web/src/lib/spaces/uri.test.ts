import { describe, expect, it } from 'vitest';
import { spaceAuthority } from './server/space-credential';
import { parseSpaceUri, spaceRecordUri, spaceUri } from './uri';

const DID = 'did:plc:hosthosthosthosthosthost';
const TYPE = 'community.lexicon.calendar.collection';

describe('space URIs', () => {
	// A PDS on the November 24 alpha answers `InvalidRequest: Invalid space-ref` to the older
	// `at://{did}/space/…` form, so every space call failed.
	it('are written in the at:space/ form a Spaces PDS takes', () => {
		const space = spaceUri(DID, TYPE, '3lzzz');
		expect(space).toBe(`at:space/${DID}/${TYPE}/3lzzz`);
		expect(spaceRecordUri(space, DID, 'community.lexicon.calendar.event', '3lzzz')).toBe(
			`at:space/${DID}/${TYPE}/3lzzz/${DID}/community.lexicon.calendar.event/3lzzz`
		);
	});

	it('read back their authority, type and key', () => {
		const space = spaceUri(DID, TYPE, '3lzzz');
		expect(parseSpaceUri(space)).toEqual({ authority: DID, type: TYPE, key: '3lzzz' });
		expect(spaceAuthority(space)).toBe(DID);
	});

	it('refuse the old form', () => {
		const old = `at://${DID}/space/${TYPE}/3lzzz`;
		expect(parseSpaceUri(old)).toBeNull();
		expect(() => spaceAuthority(old)).toThrow();
	});
});
