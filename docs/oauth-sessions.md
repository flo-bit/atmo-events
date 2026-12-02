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
  acts for another account (the reply bot, later invite links) calls
  `getAuth().api.restoreSession(did)` per request, after deciding itself that it may: the call
  does no authorization. There is no second OAuth client and no direct read of the table.
- Callback state (10 minutes, single use) stays in KV as `OAUTH_STATES`.
- The reply bot's own app-password session is in KV as `BOT_SESSIONS`, under `bot:session:*`. That
  namespace was `OAUTH_SESSIONS` before and still holds the OAuth sessions from then.
- The cron prunes once a day (03:17 UTC): sessions unused for 400 days, and rows left by logins
  that never finished.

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

## A sign-in rejected for its scopes

Sign-in asks for private events by default. A server that knows Spaces but cannot resolve the
space declaration rejects the whole request with `invalid_scope`. The app then starts the sign-in
or sign-up once more with the required permissions only (`src/lib/atproto/login-retry.ts`), and
once the person is in, says in one line what could not be requested. The attempt is kept in the
tab's `sessionStorage` and marked as retried before the second request, so there is never a third.
