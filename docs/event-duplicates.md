# Copies of an event in the shared lists

One event is often published by several accounts: mirrors of one source, a venue and a listings site, federated calendars bridged one by one. The shared lists show one record per event: "All" under Events, search, topics, city lists and "Happening now". Event pages and profile pages (hosting, past events, the `.ics` feed) show every record, and the index keeps them all.

"Popular" leaves copies in: copies with at least three Going records are rare, and the check would cost every upcoming event a lookup. Each copy must qualify independently.

On the home page, Popular shows the same public selection even when an event also appears in Your events or the nearest city. The city row still skips events shown in Your events. The home page does not load the weekend or all-events lists. Those remain available separately at `/events/weekend` and `/events?filter=all`.

Code: `apps/web/src/lib/server/event-duplicates.ts`.

## What counts as the same event

Two records are the same event when all of this holds:

- The same name, compared without case, accents, punctuation and spacing.
- The same start instant. `2026-12-11T23:30:00-06:00` and `2026-12-12T05:30:00Z` are the same.
- Something that places them together: a link in common, the same venue or street address in the same town, or points on the map within 250 m.
- Neither is cancelled while the other is not.

A name and a time alone are never enough. Records that place themselves in different towns, or more than 2 km apart, are different events even with a link in common (a tour page, a chain's ticket page). A site's front page and picture links do not count as links.

Sameness carries over: a record with only a link and a record with only an address are joined by a third that has both.

Records that take no part: talks of a conference, events their author took out of discovery, events that ended more than a day ago, and records with no link and no place.

## Which record is listed

The one with the most RSVPs; then one whose start is written in UTC, if it can stand in for the most complete one (see below); then the most complete one (description, picture, address, coordinates, end time, links); then the oldest.

A copy stays listed next to it when the listed record could not stand in for it: it has no locality and the copy has one (the city list would lose the event), it has no end or ends more than six hours earlier (so would "Happening now").

When the listed record is deleted, unlisted by its author or hidden by a moderator, its copies are listed again at once: the list queries check the listed record as it is at that moment.

## How it is kept

A table of its own, `event_dedup`, holds one row per event that takes part: its name-and-start bucket, what it is compared by, and the record listed for it, if another. The list pipelines in `contrail.config.ts`, the city snapshot and the topic counts leave out a record whose row names a listed record that is still visible. Paging is contrail's own keyset over what is left, so pages are full and cursors unchanged.

The cron fills the table by following contrail's `record_versions`: every record written since the saved position, from any source. A copy is collapsed within a minute or two of being indexed, an RSVP moves the choice at the next tick. On a new database the position is the beginning, so the first twenty minutes or so of ticks walk the whole index; until then lists show what they showed before. Rows of ended events are dropped once a day.

The city snapshot is rebuilt once when the table has caught up, so a snapshot from before does not keep listing copies for six hours. City pages read further into the snapshot when candidates turn out to be copies, so they stay full in between.

## Limits

- Lists compare start times as text. A record whose start is written with an offset is sorted and cut off by its local clock, as before; collapsing prefers the copy written in UTC when RSVPs do not decide.
- Search looks at the listed record only. Words that appear only in a copy's description no longer find the event.
- An RSVP on a copy counts for that copy. Counts are not added up across copies.
- A canonical record changing between two page loads can move one event within a list, like any edit.
