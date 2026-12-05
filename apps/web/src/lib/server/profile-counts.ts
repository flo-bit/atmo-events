import { visibleRecordSql, type Database } from '@atmo-dev/contrail';
import { hasParentEventSql } from '#lib/legacy-conference.js';
import { cachedRead } from './edge-cache';

export type ProfileCounts = { created: number; rsvpd: number };

/** All-time, visible events, independent of preview pagination. RSVPs count distinct
 * events marked going/interested, not declined or deleted/hidden events. Created
 * events exclude conference talks, matching the profile's authored-event lists. */
export async function getProfileCounts(
	db: Database,
	did: string
): Promise<ProfileCounts | undefined> {
	try {
		return (
			(await db
				.prepare(
					`SELECT
			(SELECT COUNT(*) FROM records_event e
			 WHERE e.did = ? AND ${visibleRecordSql('e')}
			 AND NOT ${hasParentEventSql('e.record')}) AS created,
			(SELECT COUNT(DISTINCT e.uri) FROM records_rsvp r
			 JOIN records_event e ON e.uri = json_extract(r.record, '$.subject.uri')
			 WHERE r.did = ? AND ${visibleRecordSql('r')} AND ${visibleRecordSql('e')}
			 AND json_extract(r.record, '$.status') IN (
				'community.lexicon.calendar.rsvp#going', 'community.lexicon.calendar.rsvp#interested'
			 )) AS rsvpd`
				)
				.bind(did, did)
				.first<ProfileCounts>()) ?? undefined
		);
	} catch {
		// Omit unavailable totals rather than showing misleading zeroes.
		return undefined;
	}
}

/** From this many events on, an account's totals are kept for an hour instead of a minute. */
export const LARGE_ACCOUNT_EVENTS = 1000;

/**
 * The totals from the edge cache. Counting reads every event of the account (the exclusions
 * are in the record), which is nothing for a person and 140,000 rows for an importer with
 * 70,000 events. An importer's total moving by a few within the hour changes nothing anyone
 * sees; a person's own total follows within a minute. Failed counts are not kept.
 */
export function getCachedProfileCounts(
	db: Database,
	did: string
): Promise<ProfileCounts | undefined> {
	return cachedRead(
		`profile-counts/v1/${encodeURIComponent(did)}`,
		(counts) => (counts && counts.created >= LARGE_ACCOUNT_EVENTS ? 3600 : 60),
		() => getProfileCounts(db, did)
	);
}
