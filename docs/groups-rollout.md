# Groups rollout and recovery

Keep both `GROUPS` and `GROUP_HOST_URL` unset until the private index is ready.
Either can enable Groups. The group host decides membership. RSVP uses
`@atmo-dev/groups` for authorization and writes, and `@atmo-dev/contrail-groups`
for indexed reads. Membership alone cannot grant access to a calendar.

## Before enabling Groups

1. Inventory the effective Worker configuration, including overrides. Record
   the deployed version and binding IDs for rollback. Check that `GROUPS_DB`
   and `SPACES_DB` each have their own D1 ID, distinct from `DB`, `OAUTH_DB`,
   `REPORTS_DB` and `INVITES_DB`. Check preview IDs too. The build checks
   the Wrangler configuration only. Configure `SPACES_CREDENTIAL_ENCRYPTION_KEY`
   without logging the key. If private events read live, keep that mode.
2. [Spaces 0.8](https://github.com/flo-bit/contrail/tree/84658c4/packages/contrail-spaces#upgrade-to-08)
   requires an empty v4 database for each upgraded projection. This includes
   `SPACES_DB` if private events already use a projection. Pause writes and
   resolve pending changes, denials, quarantines and interrupted leaves before
   switching. Preserve app data, keys and sessions. Reauthorize at the host.
   Never copy credentials or checkpoints. Keep the previous Worker and its
   databases together for rollback.
3. On an isolated candidate, cold-read both configured projections. Check for
   the collection-specific `idx_isolated_writer_v4_*` index in each database.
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

## Release and rollback

After approval, watch authorization failures, projection errors and the
count and age of pending leaves. Compare with the pre-release baseline.
Stop on unexpected disclosure, a failed access check, or lost private data.

1. Pause writes and capture pending operations. Reconcile any interrupted
   leaves before switching, including those started after the cutover.
2. Disable both Groups entry points. Restore the previous Worker, its
   original databases, key versions and private-event mode together.
   Do not attach the previous Worker to v4 storage: it does not refuse it,
   fails reads with `no such column: public_until` and adds its own tables
   to the v4 database. Reconcile changes accepted by hosts and PDSes since
   the switch before resuming writes. A guest removed while the candidate
   ran can still read through the previous projection until their old
   access lease ends, 15 minutes by default in contrail-spaces 0.5.1. Wait
   that out before reopening private events.
3. Check Groups routes are unavailable, personal sign-in works, and public
   invitations, private event reads and RSVP edits still work. Retain the
   isolated failed databases for restricted investigation.

Groups made before Groups was turned on need no manual step. From the first
scheduled run with Groups on, the cron asks the index for their declarations
from the relay's list, five accounts a minute (a few hundred groups take about
an hour), and walks the list again each day. A group page asks for its own
declaration on a visit, so it can appear sooner.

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
