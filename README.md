# atmo.rsvp

Events for the open social web, built on AT Protocol.

https://atmo.rsvp

Uses `community.lexicon.calendar.event` and `community.lexicon.calendar.rsvp`.
Create events, RSVP, subscribe to calendars and share previews. Create
automatically updated Bluesky starter packs from an event's attendees, host and
description mentions; see [starter packs](docs/starter-packs.md).
Attach Grain photo albums and Streamplace streams through the dedicated
[linked-record pickers](docs/linked-records.md).
Use [Meet](docs/meet.md) under Tools to exchange QR codes and save public,
reciprocal meeting records compatible with You & Me.

## Development

```sh
corepack pnpm install --frozen-lockfile
cp apps/web/.env.example apps/web/.env
pnpm --filter web env:setup-dev
pnpm dev
```

D1 runs locally by default. Sign-in sessions are kept in a D1 database of their own; see [OAuth sessions](docs/oauth-sessions.md). A private event's host can hand out [invite links](docs/invite-links.md), which have a database of their own too. Optionally fetch events with `pnpm --filter web backfill`.
Run `pnpm check`, `pnpm test`, and `pnpm build` to validate changes.
Shared event UI, types and helpers live in `@atmo-dev/kit/events` and `@atmo-dev/kit/events-data`, maintained in `00-atmo-kit/kit`. This repo owns the web app, adapters, routes and backend integrations; it no longer publishes a UI package.

Installs use the published `@atmo-dev/kit@0.52.0`, `@svelte-atproto/oauth@0.11.0` and `@atmo-dev/contrail@0.41.0` releases without local patches. Event pages render the hydrated attendee preview and load the larger lists only when a list is opened. For local changes, build Kit with `pnpm prepack`, then run `pnpm kit:local` here. `pnpm kit:registry` restores the published version from the lockfile. Restart the dev server after switching modes.

The production Worker is configured for private reports to @moderation.atmo.foundation and public decisions from the group and @atmo.rsvp. Local development uses the local inbox with the supplied `.env.example` overrides. See [group reporting](docs/group-reporting.md) for rollout, rollback and isolated tests.

### Optional private RSVPs by name

Off by default. `VITE_GUEST_RESPONSES=1` enables the native invite flow and host controls at build time. Apply the second invites migration first. The host must separately grant access and opt in for each event. Names and responses, including declines, are visible to Space members. See [invite links](docs/invite-links.md#optional-rsvps-by-name) for setup, limits and rollback.

### Experimental event pages

Off in development and tests by default. Kit 0.52.0 provides the `EventEditor` page slot, standard tile playback and `TileAtproto.signIn` for guest RSVP. Public events use standard DASL on `load.atmotiles.party`, which must serve `atproto.js`. No special runtime profile or capability endpoint is required. `pnpm build` runs the web app's production Vite build, then wraps its Worker entrypoint. `apps/web/vite.config.ts` defaults both Worker and browser to flo-bit.dev only. Explicit **build-time** variables override these defaults:

```sh
VITE_EVENT_TILES=1
VITE_EVENT_TILE_CREATORS=did:plc:257wekqxg4hyapkq6k47igmp
```

The comma-separated list accepts exact supported DIDs only. Empty or malformed lists disable the feature. Handles, viewer identity and record fields never confer creator access. Anyone can view an eligible public event; eligible invitations can request the public RSVP scope to open the usual sign-in dialog. Sign-in returns to the same event without writing an RSVP. Guests then choose and confirm their response. Public tiles have network access and can disclose visit timing, IP address and public RSVP details to other services. Manually attaching a page from a different repository or to an ineligible event does not enable playback. Custom pages occupy the viewport without app navigation or player controls. Append `?native` to bypass playback. Owners can edit from their profile or hosting list, or append `/edit` to the event path. A failed launch restores the standard event page.

**Rollback:** set `VITE_EVENT_TILES=0` or clear the creator list, rebuild and redeploy both bundles together. No data migration, backfill or record deletion is needed. The editor carries existing pins through unrelated edits. Outside the rollout, submitted pins must match the stored record and use a conditional write. Ordinary public saves remain full-record writes without an extra read; a stale client that omits a pin can remove it. For local checks use `kit:local` above, `VITE_EVENT_TILES=1`, `VITE_EVENT_TILE_CREATORS` set to a synthetic creator DID and `VITE_EVENT_TILE_DOMAIN=load.plus.localhost:<port>` for the development server. Production ignores the local loader setting.

The event's optional `atmoPage` is `{uri,cid}` for an `ing.dasl.masl` **record**, not its manifest. Editing retains it even when disabled. Choose a published page or upload a built folder with `index.html` and optional `manifest.json` (name and RSVP scopes only). Publishing explicitly requests create-only tile and binary blob access. **All files are public and remain published after removing the reference.** Preview uses sample data. Private authoring and playback are disabled. The standard runtime does not guarantee network isolation and is never a fallback for a Space. Existing private references stay in the event Space.

From `apps/web`, run `pnpm exec vitest run src/lib/event-pages/ src/lib/private-events/server/events.test.ts`. The native RSVP confirmation and its browser test require a Kit build exporting `TILE_WRITE_CONFIRMATION_VERSION = 1` from `@atmo-dev/kit/tiles`. The pinned 0.52.0 release receives plain text only. Link a compatible local Kit with `ATMO_KIT_PATH=/path/to/kit pnpm kit:local` from the repository root until a compatible release is pinned. With the standard runtime and invitation built, run `node scripts/test-event-page.mjs /path/to/runtime /path/to/invitations/dist/orchard [screenshot-directory]` from `apps/web` (Node 24, Playwright Chromium). This uses a disposable loopback runtime, synthetic records, intercepted PDS reads and in-memory writes, not live OAuth or a real repository.

## Contributing

Open for contributions.
