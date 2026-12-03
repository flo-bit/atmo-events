# OAuth sessions

People's sign-in sessions (refresh tokens and DPoP private keys) are kept by
`@svelte-atproto/oauth` in the D1 database `atmo-events-oauth`, bound as `OAUTH_DB`. Its
`cloudflareD1Sessions` store reads from the primary and holds the lock that lets only one Worker
refresh an account's tokens at a time. Workers KV cannot do that: another location can read tokens
that were already rotated, send the used refresh token again, and the PDS then deletes the grant.

- **The database holds nothing else, and stays that way.** Never restore it with Time Travel or
  export it together with app data: a restore puts back refresh tokens that were used since, and
  each affected person loses their grant at the next refresh. An export contains everyone's tokens.
  Never select `session_json` in a shell or a log.
- **Only the library reads or writes it.** A request's own session is in `event.locals`. Code that
  acts for another account (the reply bot, [invite links](invite-links.md)) calls
  `getAuth().api.restoreSession(did)` per request, after deciding itself that it may: the call
  does no authorization. There is no second OAuth client and no direct read of the table.
- **Every signed-in page load queries this database three times, one after the other.** The
  request hook restores the session with one query, and the root layout's
  `api.can(blueskyPostCapability)` makes two more (the token, then the stored permissions).
  `/settings` and `/tools/meet` each call `api.can()` again, two more queries per call. The
  database has one primary, in Western Europe, so someone on another continent pays that round trip
  each time. Not measured yet; measure on the deployed Worker before changing it.
- Callback state (10 minutes, single use) stays in KV as `OAUTH_STATES`.
- The reply bot's own app-password session is in KV as `BOT_SESSIONS`, under `bot:session:*`. That
  namespace was `OAUTH_SESSIONS` before and still holds the OAuth sessions from then.
- The cron prunes once a day (03:17 UTC): sessions unused for 400 days, and rows left by logins
  that never finished.

## Requests to other people's servers

The library is given a network (`oauthNetwork` in `src/lib/spaces/server/other-servers.ts`) that
puts a time limit on every request it makes, since the servers it talks to are ones other people
chose. Left alone it gives most of them none: restoring a stored session reads the account's
OAuth metadata first, and a server that never answered held whoever was waiting, which for the
reply bot is the cron.

- A read (GET) has 8 seconds: identity lookups, a server's OAuth metadata, a person's reads from
  their own server.
- Anything else has 20: pushed authorization requests, token requests (sign-in and refresh),
  revocations, a person's writes and uploads. 20 seconds is what the library itself allows a token
  refresh at most (the lease of the lock it runs under), so the limit cuts off no refresh the
  library would still wait for.
- Nothing but a read follows a redirect. A token or a client assertion is never posted on to
  where a server points.

A request keeps its own signal (a stored session's whole-use limit, the lock's deadline) and ends
with whichever comes first.

The reply bot's part of a cron tick has a budget: after 20 seconds it starts no further mention
(the rest wait for the next tick), and after 30 the cron goes on to ingestion without it, leaving
a mention under way to finish beside the other jobs.

## Schema

`apps/web/migrations/oauth/0001_oauth_sessions.sql` is the library's `d1SessionSchema()`; a unit
test fails when they differ. Unlike the app's other tables, the Worker never creates this one: a
deployed database is not altered, and a missing table fails every sign-in with
`D1SessionSchemaError`. Apply it from `apps/web` before the deploy that needs it:

```sh
pnpm exec wrangler d1 migrations apply atmo-events-oauth --remote
```

Under `pnpm dev` and in the e2e run the library creates the table in the local database on first
use, and sessions survive a restart of the dev server. `pnpm --filter web oauth:migrate-local`
applies the migration to the local database in `.wrangler/state`, for running the built Worker
with `wrangler dev`.

## Signing out

Signing out deletes the stored session first and can fail (offline, database unreachable, lock
busy). The person then stays signed in and is told so.

## A sign-in that fails

A sign-in that fails at the callback comes back as `?error=auth_failed`, and the page says "Could
not sign in. Try again." in the same place as a failed sign-out. It says nothing for
`error=auth_denied`: that is the person declining at their server. The library does not log why a
callback failed, so after a deploy this line on a real sign-in is the sign of a missing table or
binding, not the Worker's log.

## A sign-in rejected for its scopes

Sign-in asks for private events by default. A server that knows Spaces but cannot resolve the
space declaration rejects the whole request with `invalid_scope`. The app then starts the sign-in
or sign-up once more with the required permissions only (`src/lib/atproto/login-retry.ts`), and
once the person is in, says in one line what could not be requested. The attempt is kept in the
tab's `sessionStorage` and marked as retried before the second request, so there is never a third.
It is removed when read and when a sign-in could not be started, and a retry is resumed only on
the page the attempt comes back to, with both `error=auth_failed` and `error_code=invalid_scope`.

The reply bot treats a refused write the same careful way: it tells someone to sign in again only
when their grant is gone from storage (after a 401) or their server names a missing scope (a 403
with `insufficient_scope` or the reference PDS's `ScopeMissingError`). Anything else is retried.
