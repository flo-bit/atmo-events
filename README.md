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

Installs use the published `@atmo-dev/kit@0.51.0`, `@svelte-atproto/oauth@0.11.0` and `@atmo-dev/contrail@0.41.0` releases without local patches. Event pages render the hydrated attendee preview and load the larger lists only when a list is opened. For local changes, build Kit with `pnpm prepack`, then run `pnpm kit:local` here. `pnpm kit:registry` restores the published version from the lockfile. Restart the dev server after switching modes.

The production Worker is configured for private reports to @moderation.atmo.foundation and public decisions from the group and @atmo.rsvp. Local development uses the local inbox with the supplied `.env.example` overrides. See [group reporting](docs/group-reporting.md) for rollout, rollback and isolated tests.

## Contributing

Open for contributions.
