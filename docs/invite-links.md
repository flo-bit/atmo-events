# Invite links

A private event's host can copy an invite link. Whoever opens it sees the event, without its guest
list, and is added to the event by answering. Spaces have nothing for invitations: only the host's
own session can add a member. So atmo acts with the host's stored session when someone uses a link.

## Optional custom invitations

With the separate [private invitation flag](../README.md#experimental-event-pages) enabled and a valid template attached, the host's copy action defaults to `/invite/{id}/page#{secret}`. Uncheck **Use custom invitation** to copy the standard URL. Switching versions reuses the same link and secret, so revoking either version stops both. The ordinary `/invite/{id}#{secret}` always stays native. Both routes use the same fixed preview, POST verification, pending cookie and rate limits. A member goes to the corresponding event route, using their own access. A nonmember gets no write slot, even if signed in. Choosing RSVP in the template opens the ordinary native invitation via the pending cookie, without transferring the fragment. Only an explicit native answer joins the event. A missing or unsupported presentation falls back to native.

Unlike the native preview, **opening the custom route allows network access** by a public, pinned template belonging to the allowlisted event host. Its code sees a limited presentation of the event, not the invite link, viewer identity or guest list. The network privacy description below applies to native pages and to the server's verification calls, not to that optional template. Use a template with private RSVP scope requests to offer the native join action.

## How it works

- **A link** is `https://atmo.rsvp/invite/{id}#{secret}`: 128 random bits of id and 256 of secret.
  The secret is in the fragment, so it reaches no server log, referrer or link preview. Only a
  SHA-256 verifier of it is stored, and the host sees the link once, when it is made. Links are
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
- **Signing in** loses the fragment. An open that shows the secret and ends in showing the event
  leaves a pending invitation in an HttpOnly cookie for 30 minutes: a MAC, under `COOKIE_SECRET`,
  over the link's id, an expiry and the stored verifier. It holds no secret, opens that one link
  only and stops with it. It is not left for a link over its limit or one that shows no event, it
  is ended for the host or a guest who is sent on to the event's page and for anyone who answers,
  and it is cleared at sign-out, so the next person at that browser does not come by it. Using it
  does not make it last longer. Nothing about the link goes into `returnTo` beyond the page's own
  path, and nothing about the person: that someone was just asked for the private events
  permission is kept in the tab's `sessionStorage`, not in the address as on an event's own page.
- **Answering** re-checks the link, adds the signed-in person with the host's session
  (`putMembers`, read and write), then writes the RSVP with the person's own session into their
  own repo. Any answer makes them a member. After that the event's own page is theirs, as for any
  guest. If they were added and the RSVP then failed, the page says so and points them at the
  event's page to answer there.
- **Revoking** stops a link for new people. People already added stay; "Remove" on the guest list
  removes them. Someone removed can come back through a link that still works. Cancelling an event
  revokes its links.
- **When the host's session is gone** the page says the host needs to sign in again, and only on
  proof: no stored grant, or their server names a missing scope. Anything else reads "try again".

## What the host's session is used for

Four things, all in `src/lib/private-events/server/invite-host.ts`, and nowhere else. Each is a
call to the host's own server, as the host:

1. Read the link's one event record (`getRecord`), to show the event.
2. Read who is on the link's one space's list (`listMembers`), to see whether the visitor is on
   it already. The visitor's DID is compared on atmo's side and is in no request.
3. Add the request's own signed-in DID to that space (`putMembers`), after reading the space's
   policy (`getSpace`) to see it is still a single private event's. Only on an explicit answer.
4. Read one picture from the host's own repo in that space (`getBlob`), after reading the event
   record again to see that it cites the picture in a way atmo would serve.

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

Links are in the D1 database `atmo-events-invites`, bound as `INVITES_DB`, which holds nothing
else: not in `DB`, a projection that gets replaced, and not with the sessions in `OAUTH_DB`. One
table, `invite_links`: id, verifier, host DID, event key, created and revoked times. It does not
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
