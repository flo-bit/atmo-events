# Invite links

A private event's host can copy an invite link. Whoever opens it sees the event, without its guest
list, and is added to the event by answering with an account. Spaces have nothing for invitations: only the host's
own session can add a member. So atmo acts with the host's stored session when someone uses a link.

Choose **Invite guests** on the private event to open `/p/{actor}/private/{rkey}/guests`.
Only the host can open it. Copy or share a link, manage existing links, or invite an account by
handle or DID. Search and filter the guest list locally. **Remove access** removes a member;
**Remove reply** deletes a name-only response without changing membership.

## Optional custom invitations

With the separate [private invitation flag](../README.md#experimental-event-pages) enabled and a valid template attached, the host's copy action defaults to `/invite/{id}/page#{secret}`. Uncheck **Use custom invitation** to copy the standard URL. Switching versions reuses the same link and secret, so revoking either version stops both. The ordinary `/invite/{id}#{secret}` always stays native. Both routes use the same fixed preview, POST verification, pending cookie and rate limits. A member goes to the corresponding event route, using their own access. A nonmember gets no write slot, even if signed in. Choosing RSVP in the template requests a trusted host prompt. Signed-in nonmembers and invitations without a guest offer still use the ordinary native invitation via the pending cookie, without transferring the fragment. Only an explicit native account answer joins the event. A missing or unsupported presentation falls back to native.

The host can enable [RSVPs by name](#optional-rsvps-by-name) independently of custom invitations. Opening a playable custom invitation establishes pending proof but skips guest receipt lookup and creation. On RSVP, the host reopens the invitation using pending proof, checks that the same event and template are still current, and shows the same choice as on a normal signed-out invitation: **Sign in to RSVP** or **RSVP with name only**. The name form and receipt management stay over the running template. The host returns `deferred` to the template when it opens the dialog, before the visitor chooses anything. Kit’s six-second cooldown starts then. Switching tabs or a tile request timing out does not discard the form. It closes on dismissal, a change of invitation or account, or leaving the page. A signed-in visitor can still answer with an account on the native page. The template receives no offer, receipt, guest name, or guest response. Neither viewing it nor choosing RSVP in the template adds a member or writes an answer. If the proof expired, reopen the original link. Disabling private templates leaves the native choice available. Disabling replies by name leaves account RSVPs available on both kinds of link.

Unlike the native preview, **opening the custom route allows network access** by a public, pinned template belonging to the allowlisted event host or the approved atmo.rsvp preset publisher. The host remains the event and Space authority. Its code sees a limited presentation of the event, not the invite link, viewer identity or guest list. This includes the accent color and one native cover. A supported template can receive and share the original image bytes, including any embedded metadata such as GPS coordinates. Remove sensitive metadata before choosing a cover. Only the host app requests the picture, with pending proof for the matching link or the member's own access. It checks the current event version and selected cover. The template receives no picture URL or credentials. Private gallery previews require separate confirmation for each template. The network privacy description below applies to native pages and to the server's verification calls, not to that optional template. Use a template with private RSVP scope requests to offer the native join action.

## How it works

- **A link** is `https://atmo.rsvp/invite/{id}#{secret}`: 128 random bits of id and 256 of secret.
  The secret is in the fragment, so it reaches no request URL, referrer or link preview. Every
  link has a SHA-256 verifier. New links can also have an [encrypted copy](#host-link-recovery).
  Without one, the host sees the URL only at creation. Links are
  reusable and have no use limit; a host has at most 10 working ones per event.
- **Before making one**, the space is checked as before any change to its guest list: it must be
  a single private event's own (a member space that nobody else can read and that does not publish
  its members). Then `getGrantInfo` says whether the host's stored grant can be expected to
  last until the event ends (a day past its start when it has no end). If not, the host is asked to
  sign in again first. This is an estimate: it assumes the reference server's limits and that the
  grant keeps being used, and the host can sign out or revoke access at any time.
- **Opening a link** is a POST from the page's script with the secret; the GET of the page looks
  nothing up. The server checks the verifier, restores the host's session, reads the event record
  from the host's own repo and returns the event. Never the guest list. Nor anything that would
  make the opener's browser ask another service for something by itself: links to a stream.place
  stream (the event view plays one while the event is on) and a linked Bluesky post (it loads the
  post's comments) are left out of the preview. The visitor's own session is never used to open a
  link, also when they are signed in: a read with their access would tell the host's server who
  opened it.
- **Someone who is on the guest list already**, and signed in, is sent on to the event's own page,
  where their answer and the guest list are. So is the host. Whether a visitor is on the list is
  asked of the host's server as the host: the whole list is read (`listMembers`) and looked through
  on atmo's side, so nothing about the visitor is sent. The same pages are read whoever opens the
  link, signed in or not, to the end of the list or five pages of a thousand: finding the visitor
  stops nothing, and no more of a page is looked at than was asked for. Otherwise a host running
  their own server could list one person per page and count the pages asked for. Only an entry
  that may read counts. Someone the host took off the list is not on it, and sees the plain
  preview. Their own RSVP record is not what decides: it stays in their own repo after they are
  removed. The event's page then reads with the guest's own access, as any visit of theirs does,
  which the host's server sees.
- **Pictures on a link's page** (the cover image, and any other picture atmo would serve) load
  from `/invite/{id}/picture/{cid}`. atmo reads the bytes with the host's session and passes them
  on itself, so the opener's browser never contacts the host's server. An image request cannot
  carry the fragment, so it is authorised by the pending invitation (below), for that link only,
  and only for a picture the event's record cites. Served as on an event's own page: the image
  type from the record (never SVG, never what the host's server said), `nosniff`, a sandboxing
  CSP, and `no-referrer`. Cached by that browser alone and checked again before each use
  (`private, no-cache` with an ETag), so a copy stops being shown once the link is revoked or the
  pending invitation is over. After an answer the cookie is gone and the person is a guest, whose
  pictures come from the event's own page.
- **A link preview** (a chat app's card) is the same for every link: "You're invited", "A private
  event on atmo.rsvp." and `static/og-invite.png`, made with `og.png` by
  `pnpm --filter web generate:og`. Nothing in it comes from the event or the link, and the page
  has no `og:url` or canonical address.
- **Signing in or switching from a custom invitation to the native page** loses the fragment. An open that shows the secret and ends in showing the event
  leaves a pending invitation in an HttpOnly cookie for 30 minutes: a MAC, under `COOKIE_SECRET`,
  over the link's id, an expiry and the stored verifier. It holds no secret, opens that one link
  only and stops with it. It is not left for a link over its limit or one that shows no event, it
  is ended for the host or a guest who is sent on to the event's page and for anyone who answers with an account,
  and it is cleared at sign-out, so the next person at that browser does not come by it. Using it
  does not make it last longer. Nothing about the link goes into `returnTo` beyond the page's own
  path, and nothing about the person: that someone was just asked for the private events
  permission is kept in the tab's `sessionStorage`, not in the address as on an event's own page.
- **Answering with an account** re-checks the link, adds the signed-in person with the host's session
  (`putMembers`, read and write), then writes the RSVP with the person's own session into their
  own repo. Any answer makes them a member. After that the event's own page is theirs, as for any
  guest. If they were added and the RSVP then failed, the page says so and points them at the
  event's page to answer there.
- **Revoking** stops a link for new people. People already added stay; **Remove access** on the guest list
  removes them. Someone removed can come back through a link that still works. Cancelling an event
  revokes its links.
- **When the host's session is gone** the page says the host needs to sign in again, and only on
  proof: no stored grant, or their server names a missing scope. Anything else reads "try again".

## Host link recovery

The host can copy a retained link on another device. `copyInviteLink({rkey,id})` is an explicit
same-origin POST, like creation, with a `private, no-store` response. It uses the requesting
session, not a restored grant or a pending invitation. It checks host scope, reads the caller's
own event and checks its private single-event policy again. It selects a live link by host DID,
event key and id, authenticates the ciphertext, then checks the original verifier, ownership and
revocation again before returning the same URL with its secret in the fragment. The native and
custom paths still share one secret. Keep it in memory only, apart from the user's explicit
copy. Never log command bodies, responses or keys, including in tracing and error reports.

Listings and page loads get only id, creation time and recovery status. `saved` means a copy
and its key version are present, not that decryption has been attempted. `legacy` means no copy;
`unavailable` includes disabled recovery and missing keys. Copy failure never creates a new link.
Verifier-only links remain usable and revocable but cannot be recovered. Neither recovery nor
key rotation changes admission, pending proof, guest permissions or the per-event cap.

**Storage and threat model.** `invite_copies` in `INVITES_DB` holds the link id, key version,
random 96-bit IV and AES-256-GCM ciphertext including a 128-bit tag. Authenticated data binds the
format and key version, host DID, event key and link id. A read-only database leak discloses
metadata but not the random fragment. This is not end-to-end encryption: the running Worker can
recover links, as can an attacker with both ciphertext and the corresponding key. A compromised
host session can call Copy. Database write access can subvert the verifier store itself. Revoking
one link or all links deletes their copies via a trigger, even on an older Worker. It cannot recall
copies already shared or erase backups. Never restore an old snapshot without reconciling revocations.

**Rollout and rotation:**

1. Apply `migrations/invites/0003_invite_copies.sql` after 0001 and 0002, before enabling recovery.
   No backfill. Keep the table and trigger through rollback. Local development creates both on first use.
2. Set `INVITE_COPY_KEYS` as a Worker secret, not a `VITE_` variable or a Wrangler plaintext var.
   Use a JSON array of independent, cryptographically random 32-byte keys in padded standard base64,
   newest first. Generate in a secret manager, separately per environment and unrelated to
   `COOKIE_SECRET` or OAuth keys. Store an access-controlled backup outside D1, and verify restore
   with a synthetic link in isolation. For local testing use disposable keys in untracked `.dev.vars`.
3. Version IDs are `v1:` plus the base64 SHA-256 digest of each key. Prepend a new key to rotate;
   keep previous keys for reads. There is no automatic re-encryption. Check counts grouped by
   `invite_copies.key_version` before retiring a key. Losing it permanently loses those copies, not
   the links. Rotation alone does not secure already exposed links: revoke affected links explicitly.
4. Unset the secret to disable recovery, or roll back the Worker. Missing or malformed configuration,
   a missing migration or a failed copy write leaves creation available with a once-visible URL.
   A copy is saved only after the verifier insert, conditional on the link still being live. Interruption
   can leave a verifier-only link; it still counts and can be revoked. Restore the keyring to recover
   existing encrypted links. No plaintext fallback is stored.

## Optional RSVPs by name

Production builds default `VITE_GUEST_RESPONSES=1` in the Worker and browser for events hosted
by flo-bit.dev (`did:plc:257wekqxg4hyapkq6k47igmp`) only. Guests need no particular identity.
Development defaults off; set the flag and `VITE_PRIVATE_INVITATION_HOST` to a fixture DID for tests.
Before release, from `apps/web`, check `pnpm exec wrangler d1 migrations list atmo-events-invites --remote`
and apply `pnpm exec wrangler d1 migrations apply atmo-events-invites --remote` after confirming only
expected migrations are pending on `INVITES_DB`, including `0002_guest_responses.sql` for this feature. Development creates those tables on first use with the flag on. No new binding,
public indexing or backfill is required. The draft Lexicon is in
`apps/web/lexicons/custom/rsvp/atmo/guestResponse.json`. It has not been published.

1. With replies enabled, **Private events** hosting includes
   `space:community.lexicon.calendar.collection?authority=self&collection=rsvp.atmo.guestResponse&action=read&action=create&action=update&action=delete`
   for everyone selecting it at sign-in, signup or permission updates, including default and saved
   hosting selections. Guest-only access does not request it. The grant alone never enables replies:
   the UI and server restrict management, offers and guest operations to the pilot host's events.
   Older host grants still work
   for events, links, pictures and account RSVPs. In Guests, **Update private event permissions**
   requests the current host permissions. This resumes previously enabled replies if the grant
   was missing. It never opts in a new event.
2. **Allow RSVPs by name** opts in for one event across all its invite links. Editing the event
   in atmo.rsvp or attaching, changing or removing a design (including a preset) keeps that choice.
   Disabling stops guest reads, changes and cancellations
   through links, not signed-in RSVPs. The host can still read and remove replies. A response
   does not add a member or create a standard RSVP. Anyone who can read the Space can read
   the names and responses, **including declines**. Only the host's Guests page lists declines.
   The native event combines Going and Interested counts and lists for members. Names are
   unverified, have no profile link and stay separate even if an account has the same name.
   Signing in later does not merge responses.

   The native event reads name-only responses from the host's Space repo using a fresh credential
   for the viewer, even when account RSVPs come from the projection. It checks record CIDs,
   the event URI and the event's reserved `guest_slots` keys, counting each key once. Missing
   permissions or a failed read mark the list incomplete. No names or combined counts are added
   to public indexes, the projection, link previews, guest offers or templates.
3. **RSVP with name only** is an alternative to signing in. The host's own Space repo holds a
   `rsvp.atmo.guestResponse` with the exact event URI and CID, a name, `going`, `interested`
   or `notgoing`, and the timestamp of the last change. The guest sees only their own reply,
   after an explicit action. Neither the guest list nor reply details are part of the preview.
   A host may remove a reply, but a working link allows another submission. Revoke the link
   to stop its use. A deletion cannot erase copies other readers already made.

The native `GuestResponse.svelte` takes the invitation `id`, `secret` (or null for pending proof)
and `offer` from `openInvite().guestOffer`. Keep all three in trusted host UI, never in a tile.
On an eligible open, the browser gets a random HttpOnly receipt cookie (Secure and host-only in
production, one year, cleared at sign-out). It is set **before** the first submission, so a lost
write response is retryable. Every read/change/cancellation still requires the link secret or
unexpired pending proof for the same event, both invite rate limits, a current grant, a private
single-event policy and an enabled matching event. External-only events cannot accept new name-only responses or changes. Existing replies can still be read and cancelled while the event remains enabled and open. A browser clock ahead of the server can hide the RSVP panel; the native page still offers management when the server verifies an existing receipt. Cancelled events, events not expecting RSVPs,
and events past their end (or 24 hours after start without an end) are closed. The server verifies
the invitation and opt-in again before writing. A request already in flight at the PDS cannot be
recalled. The guest cannot supply a Space, account or response key.

`guest_settings` stores the host, event key and enabled CID. Before an in-app edit the server
retires mismatched settings, since restoring a previous design can reproduce an old CID. After
saving, it advances only a row matching the live pre-edit CID to the CID returned by the host's
PDS. This never inserts a setting or reverses a concurrent disable. Existing replies keep their
original subject until changed. Reopen a stale invitation to answer the new version: a fresh
offer uses the current CID, and a change updates the same record with that CID.

There is no transaction across D1 and Spaces or conditional Space write. Overlapping edits,
a missing write CID or a database failure can leave replies unavailable without undoing a
successful event save. An edit outside this app gives no proof of continuity, so a different
CID does not inherit the setting. The same address and byte-identical content cannot be
distinguished by CID alone. Deletion attempts cleanup, and before creating at an empty address
with the feature enabled, cleanup must succeed. No migration or backfill is needed.

`guest_slots` associates an
event-specific digest of the cookie with a random record key, never a name, answer or link ID.
The Space contains neither the receipt nor its digest. There is one slot per browser per event,
not per name. A shared browser shares edit access; losing the cookie loses that access. Ask the
host to remove a reply if necessary. Up to 100 slots per event are reserved atomically before
writes. An interrupted write still occupies its slot for retry. A one-minute per-slot lease
serializes edits and deletions. Cancelling or removing frees the slot. Deleting the event also
attempts to remove its settings and slots. Keep this database when changing builds: losing it
loses receipt mappings, not the Space records.

**Rollback after rollout:** use `VITE_GUEST_RESPONSES=metadata pnpm build` for both Worker
and browser. This keeps the scope declared for existing sessions and permission history, but
removes it from new host login presets, hides the controls and denies guest response commands.
Normal invitation access and account RSVPs remain available. Existing grants are not revoked,
and permission upgrades may replay prior requests. Keep this setting while previously granted
sessions or request histories may exist. `VITE_GUEST_RESPONSES=0` omits the
declaration and is not a rollback for those sessions. Unset means enabled in production.
Use `VITE_PRIVATE_EVENT_TILES=0` separately to turn off private templates. Keep the tables and Space records.
Disable opted-in events before rollback if they should stay off after reenabling.

**Local evidence:** a disposable Terrarium 0.15.0 probe with Chromium consent, DPoP, the same
synthetic host and client, no published Lexicon and no external network exercised both Cirrus
and reference PDS 0.6.6. The existing host grant refused the extra collection with 403
`InsufficientScope` and `ScopeMissingError` respectively. Reauthorizing with the extra grant
allowed the app's `oneReply` and `listReplies` helpers to save a decline, read, retry, edit,
list and delete in the original member Space. This did not test a deployed Worker or production
PDS. From `apps/web`, run `pnpm exec vitest run src/lib/private-events/ src/hooks.server.test.ts`
for the SQLite-backed invitation and mocked PDS tests, and
`pnpm exec vitest run --config vitest.browser.config.ts src/lib/private-events/ private-event-page.browser` for Chromium
with mocked commands. The [disposable TLS harness](../README.md#experimental-event-pages) covers a real template opening the host dialog with a synthetic HttpOnly pending cookie, saving and managing a name without navigation, and the native account fallback. The SQLite tests check real pending proof, opt-in and rollback against mocked PDS calls. Build with `VITE_GUEST_RESPONSES=1 pnpm build`.

## What the host's session is used for

The entry points are in `src/lib/private-events/server/invite-host.ts`. Each is a
call to the host's own server, as the host:

1. Read the link's one event record (`getRecord`), to show the event.
2. Read who is on the link's one space's list (`listMembers`), to see whether the visitor is on
   it already. The visitor's DID is compared on atmo's side and is in no request.
3. Add the request's own signed-in DID to that space (`putMembers`), after reading the space's
   policy (`getSpace`) to see it is still a single private event's. Only on an explicit answer.
4. Read one picture from the host's own repo in that space (`getBlob`), after reading the event
   record again to see that it cites the picture in a way atmo would serve.
5. Only when opted in, read or change the receipt's single guest response (`guest-records.ts`)
   as described above. No visitor can use the host's list operation.

The account, the repo and the space come from the link's row, which only a proven secret (or
pending invitation) selects; nothing in a request names a DID, a space or a member. The one thing
a request chooses is a picture's CID, among those the event's record cites.

The host's server is one the host chose, and may be theirs to run. So every request made with
their session goes out with `redirect: 'manual'` and a time limit of 8 seconds, and one use of the
session, with all its requests, has 20 (`guardedSession` in `src/lib/spaces/server/other-servers.ts`).
A redirect is a failure ("try again"), never followed: followed, it would turn a picture's route
into a way to fetch any address through atmo. No more than 2 MB of any JSON answer is read. The
reply bot's write for a person who mentioned it goes through the same guard.

### What the host's server can tell apart

Before a visitor's explicit answer, nothing that identifies them reaches the host's server.
Opening a link makes the same requests, in the same order, with the same parameters and headers,
for everyone who is not on the list with the right to read: the list (2), then the record (1),
then for each picture the record and the blob (4). Signed in or out, listed without the right to
read, or a stranger: the host's server cannot tell. What it can see:

- that its own app opened the link, and when;
- that the opener is the host (no request at all) or a guest who may read (the list, and then no
  record). Both are followed by that person's own read of the event's page, which names them, as
  any visit of theirs to that page does;
- whether the opener's browser already holds a picture (it is then not asked for again).

A host can make someone a member without asking them, and so learn that they opened a link, as
they could by sending them the event's own address. That is the list's doing, not the link's.

There are two rate limits, counted at different moments:

- `INVITE_PERSON_RATE_LIMITER` (30 a minute per account, or per address when signed out) counts
  every attempt, before anything is looked up. It bounds what an attempt costs, which without a
  proven link is one read of the links' database.
- `INVITE_LINK_RATE_LIMITER` (120 a minute per link) counts only uses of a link that was proven,
  by its secret or by a pending invitation, and before the host's session is touched. It protects
  that session and the host's server. An attempt that proves nothing is never counted against a
  link: a link's id is in the address and is not secret, so counting those would let anyone who
  knows the id keep the link answering "Too many tries" for the people invited.

Picture requests count under keys of their own in the same two limiters, so a page's pictures use
up nothing of what opening and answering may use, and the other way round: 30 a minute per person
for every picture request, and 120 a minute per link for those that go on to use the host's
session. A browser that holds the picture already is told so (304) without the host's session, and
counts against no link.

Outside development a missing limiter refuses every use, before anything is counted or looked up.

## The database

Links are in the D1 database `atmo-events-invites`, bound as `INVITES_DB`, alongside the
optional guest controls above: not in `DB`, a projection that gets replaced, and not with the sessions in `OAUTH_DB`. The
`invite_links` table contains: id, verifier, host DID, event key, created and revoked times. It does not
record who used a link.

`apps/web/migrations/invites/0001_invite_links.sql` creates it; a unit test keeps it the same as
`INVITE_SCHEMA` in the code. As with `OAUTH_DB`, the Worker never creates or alters the deployed
table: a missing one makes every link read "try again" and the host's page say its links could not
be read. Apply it from `apps/web` before the deploy that needs it:

```sh
pnpm exec wrangler d1 migrations apply atmo-events-invites --remote
```

Under `pnpm dev` and in the e2e run the Worker creates the table in the local database on first
use. `pnpm --filter web invites:migrate-local` applies the migration to the local database in
`.wrangler/state`, for running the built Worker with `wrangler dev`.
