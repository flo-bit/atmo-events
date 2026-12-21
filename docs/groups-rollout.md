# Groups rollout and recovery

Keep both `GROUPS` and `GROUP_HOST_URL` unset until the private index is ready.
Either can enable Groups. The group host decides membership. RSVP uses
`@atmo-dev/groups` for authorization and writes, and `@atmo-dev/contrail-groups`
for indexed reads. Membership alone cannot grant access to a calendar.

## Before enabling Groups

1. Inventory the effective Worker configuration, including overrides. Record
   the deployed version and binding IDs for rollback. Check that `GROUPS_DB`
   and `SPACES_DB` each have their own D1 ID, distinct from `DB`, `OAUTH_DB`,
   `REPORTS_DB` and `INVITES_DB`. Check preview IDs too. The build fails on
   a shared ID, preview IDs included, but checks the Wrangler configuration
   only. Configure `SPACES_CREDENTIAL_ENCRYPTION_KEY`
   without logging the key. If private events read live, keep that mode.
2. Spaces 0.9.1 requires a **new empty v5 database for each projection**.
   The projection key separator changed from NUL to `#`. Even 0.8 (v4)
   storage is incompatible. Do not rename the writer index or copy rows. This includes
   `SPACES_DB` if private events already use a projection. Pause writes and
   resolve pending changes, denials, quarantines and interrupted leaves before
   switching. Preserve app data, keys and sessions. Reauthorize at the host.
   Never copy grants, credentials or checkpoints. Keep the previous Worker and its
   databases together for rollback.
3. On an isolated candidate, cold-read both configured projections. Check for
   the collection-specific `idx_isolated_writer_v5_*` index in each database
   and the RSVP `subject.uri` index in `GROUPS_DB`. Groups validates storage
   with `ready()` before creating the app's leave table.
   Stop on layout errors. The index raises `SpacesStorageLayoutError`, but
   the app logs only `SpacesRuntimeError` (`Unavailable`), so read its
   `cause`. PDS writes still succeed while a projection is refused, which
   is one more reason to pause writes first. Exercise a private invitation,
   cover, name-only reply, edit and signed-in RSVP before and after switching storage. The Spaces
   upgrade affects private events even with Groups disabled.
4. Verify the group's DID points to its intended PDS. Check the host's
   `describeServer` DID, its `#atgrp` service and OAuth issuer against that
   origin. Verify resolution of `org.atgrp.meta`, `org.atgrp.members`,
   `org.atgrp.authParticipate` and `community.lexicon.calendar.collection`
   from each participant's PDS. Check the HTTPS `OAUTH_PUBLIC_URL` and
   both client IDs and callbacks at the candidate origin.

   | Client metadata                     | Redirect                |
   | ----------------------------------- | ----------------------- |
   | `/oauth-client-metadata.json`       | `/oauth/callback`       |
   | `/oauth/group/client-metadata.json` | `/oauth/group/callback` |

   Sign in afresh with personal participation and calendar grants. Check
   delegated approval as an admin, including the concrete group authority,
   event writes and calendar creation. Verify a narrower grant cannot post.

5. Create the private calendar in Garden, then repeat with RSVP creating it.
   Check both apps use the same `community.lexicon.calendar.collection/self`
   under the group DID. Compare member and group events, edits, and the
   newest answer per person by full space record URI. Hiding a Garden tab
   must preserve its calendar and policy. Check a public event with the
   same key stays separate.
6. Join from a second PDS, approve, read, RSVP, change the answer, leave,
   verify immediate loss of list, detail and Your events access, then
   withdraw the old RSVP from the person's own PDS. Deny a nonmember.
   Check another member with a warm session and one opening the calendar
   for the first time after the leave. A first-read refusal followed by
   success on reload is a failed check. Never serve a cached result on
   refusal. For removal outside RSVP, check denial after the 60-second
   roster window. Check a concealed group reveals no private details.
   Post a members-only event with a picture, as the group and as a member.
   The picture must be served to a member and refused with no sign-in and
   to a signed-in nonmember. Its privacy rests on the group host and the
   member's PDS refusing a blob only a space record cites, which has been
   checked only on a local test network: ask both for it by CID with no
   session (`com.atproto.sync.getBlob`) and expect a refusal.
7. Measure D1 queries, Worker CPU, subrequests and timeouts on the target
   plan for a cold group, a warm visit and Your events with many calendars.
   Include simultaneous leaves and interrupted index updates. Verify the
   repair procedure below on an isolated copy before enabling writes.

## Older group calendars

A group calendar made before Garden and RSVP agreed on its policy
(December 2026) lets admins read and write but not post events. RSVP
refuses to post a members-only event as such a group, and tells the admin
they can allow it at the group host. This should be rare. RSVP does not
change the policy itself. To fix one, an admin adds
`space:community.lexicon.calendar.collection?collection=community.lexicon.calendar.event`
to the admin role in the calendar's policy, at the group host or in Garden.

## Query limits

Cloudflare's Free plan allows 50 D1 queries per request, across all
databases, and a batch counts as one. RSVP sends the index reads a request
starts together as one batch. Historical group-page measurements across both
databases, **not** release numbers for this version:

| Group page                            | Queries | With contrail#188 |
| ------------------------------------- | ------- | ----------------- |
| Warm                                  | 8       | 8                 |
| First visit after the 60-second check | 82      | 45                |
| First request after the Worker starts | 107     | 59                |

Local Miniflare D1 with Spaces 0.9.1 and Groups index 0.3.0, one calendar
list plus takedowns and leave fence, measured 7 D1 calls (86 statements)
on a fresh database and 3 (18) on a later request. Six and 25 simultaneous
calendars took 4 calls each (73 and 282 statements); without request batching
they took 14 and 50 calls. These measure **local admission only** with no
stored grants and a zero host-open budget. A warm database is not a warm grant.
Measure authorized reads, host repair and the complete route separately.

Over the limit, the page says its members-only events could not be loaded,
and a reload works. Your events opens at most 6 calendars per visit that
need a fresh check, and leaves the rest out of that visit. Each members-only
picture costs a calendar read. A members-only event's not-found page reads
the visitor's own RSVPs from their own PDS, waiting up to 4 seconds, to
offer taking one back.

## Optional public names and search

Set `GROUP_DIRECTORY=true` only with Groups enabled and enough D1 budget for
one additional anonymous profile refresh per cron tick. Unset, group pages
keep their profile cache (the `listDeclared` search reads it too) and the
groups list is empty. Enabling starts with handles until names are verified.
Test preferred-host holdings, blocked hosts, hidden profiles and deleted
declarations. The `rsvp.atmo.declaration.listDeclared` search keeps handle
matches and, for names, uses the groups page's search (below): the first 100
groups the directory finds, in declaration order.

Only currently visible `self` declarations at permitted hosts are candidates.
The public DB remembers nominated DIDs in `group_nominations`, never directory
profiles. Cron reconciles up to ten withdrawals and nominates up to 500 DIDs
per tick. Reads independently restrict names to eligible declarations, in
batches of 100. A directory name is not a picture grant or proof of membership.
Host-side changes not yet observed can leave a profile visible for the SDK's
24-hour directory window plus the one-minute grant window. Confirm that window
and query costs are acceptable before opting in.

## Groups made before Groups was on

They need no manual step. The index learns of a group's declaration from
Jetstream only once Groups is on, so the cron catches up the rest. From the
first scheduled run with Groups on, it takes five accounts a minute from
the relay's list of accounts with a declaration (the first relay in the
Contrail configuration) and asks the index for any it lacks. That is about
12 requests and 20 queries a run, and a few hundred groups take about an
hour; the test Worker found 101 within an hour. It walks the list again a
day after reaching the end, and starts over if the relay refuses the place
it kept. A visit to a group page the index lacks asks for its declaration
too, at most once in ten minutes per Worker instance, so a group can appear
sooner. A concealed group has no declaration and stays not found.

## The groups list

`/groups` is a page of Contrail's public directory (`listPublic`) as Contrail
gives it: by name, with its search (every word in the name or description, in
any case) and its cursor, 24 a page. All groups asks it about every host the
visible declarations name that this site asks; one host's page (`?server=`)
opens it for that host alone, which is how `listPublic` is scoped to a host.
Of each page the site keeps only the groups with a visible `self` declaration
at a host it asks, so a hidden or deleted declaration leaves the list at once,
not at the cron's next withdrawal, and a page can show fewer than 24. Each
card shows the group's next public event, on now for one under way, or its
latest, from one query on that page's groups; events do not change the order.
A picture shows only while the profile a group page last cached cites the
same one, since the picture route serves only that one. A search reads eight
words, each cut to the 50 bytes D1 takes in a LIKE pattern. The page by host
(`?by=host`) counts every visible declaration per server, so a host's count
can be more than its page shows.

With `GROUP_DIRECTORY` unset, the list is empty and event cards name no group;
Your groups, Groups you post for and the page by host still show. Each empty
answer logs one line saying why.

A page reads the hosts (one query over the declarations), one directory query
and three queries on its own groups (declarations, cached pictures, events).
It is kept a minute per Worker instance, per search, host and cursor. Event
cards name their groups by DID from the directory (`groups:`), after one
declaration query.

"Your groups" and "Groups you post for" are shown only to the signed-in
person and keep their own sources (the group host's list and the person's
own PDS; this site's link records), so they include private and unlisted
groups. They take a description and join rule from `readGroupLabels` only for
a group it names, and never leave a group out because it names none. With
`GROUP_DIRECTORY=true` a private group gains nothing from the directory: it
shows the name its host gives a member, or its handle or DID. Unset, a group
made private keeps the profile cached while it was public (name, picture,
description) until someone who can read it opens its page.

## Release and rollback

After approval, watch authorization failures, projection errors and the
count and age of pending leaves. Compare with the pre-release baseline.
Stop on unexpected disclosure, a failed access check, or lost private data.

1. Pause writes and capture pending operations. Reconcile any interrupted
   leaves before switching, including those started after the cutover.
2. Disable both Groups entry points. Restore the previous Worker, its
   original databases, key versions and private-event mode together.
   Do not attach the previous Worker to v5 storage or the new Worker to
   the old databases. Reconcile changes accepted by hosts and PDSes since
   the switch before resuming writes. A guest removed while the candidate
   ran can still read through the previous projection until their old
   access lease ends, 15 minutes by default in contrail-spaces 0.5.1. Wait
   that out before reopening private events.
3. Check Groups routes are unavailable, personal sign-in works, and public
   invitations, private event reads and RSVP edits still work. Retain the
   isolated failed databases for restricted investigation.

## Interrupted leaves

RSVP writes one row per operation in `GROUPS_DB.rsvp_group_leaves` before
contacting the host. While a row exists, the affected visitor's indexed
member access to that group is blocked. Waiting for the roster to expire
will not clear it. A leave with an ambiguous reply marks its row
(`operation` starts with `unconfirmed:`), and a later leave the host takes
clears that row, any row older than 15 minutes, and its own. A crash, or a
person who does not leave again, can require operator repair.

1. Stop concurrent changes for the affected membership. Check the host's
   current state and any subsequent join. Do not replay a leave.
2. RSVP has no repair command: run these as a one-off script with the
   Worker's bindings and the same index configuration. Clear the row only
   after they finish; clearing first lets the leaver read until the roster
   window ends. For a confirmed departure, repair local access with the
   pinned group's index using `removed({ group, userDid })` and
   `changed({ group })`. Verify both complete. The latter covers roster and metadata. Refresh
   `changed({ group, space: calendarSpaceUri(group) })` separately without
   a personal delegation. A leave can revoke the calendar sync credential.
   The SDK can absorb sync failures, so verify the resulting access directly.
   For a confirmed refusal, verify the existing
   membership against the host. If uncertain, keep the row.
3. Clear only the repaired operation by its full key
   `(group_did, user_did, operation)`. Preserve overlapping operations.
   List them with their age by
   `SELECT group_did, user_did, operation, started FROM rsvp_group_leaves`,
   then clear with
   `DELETE FROM rsvp_group_leaves WHERE group_did = ? AND user_did = ? AND operation = ?`.
   A delete by group and person alone removes overlapping operations.
   Verify the visitor's access against current host policy from a fresh
   session. Keep identifiers and private records out of logs.
