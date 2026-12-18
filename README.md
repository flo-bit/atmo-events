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

Installs use the published `@atmo-dev/kit@0.55.1`, `@svelte-atproto/oauth@0.12.0` and `@atmo-dev/contrail@0.41.0` releases without local patches. Event pages render the hydrated attendee preview and load the larger lists only when a list is opened. For local changes, build Kit with `pnpm prepack`, then run `pnpm kit:local` here. `pnpm kit:registry` restores the published version from the lockfile. Restart the dev server after switching modes.

The production Worker is configured for private reports to @moderation.atmo.foundation and public decisions from the group and @atmo.rsvp. Local development uses the local inbox with the supplied `.env.example` overrides. See [group reporting](docs/group-reporting.md) for rollout, rollback and isolated tests.

### Optional private RSVPs by name

Production builds enable `VITE_GUEST_RESPONSES=1` for flo-bit.dev as host only, independently of private templates. Development defaults off. Apply the second invites migration first. When enabled, everyone selecting **Private events** at login or signup requests reply access as part of hosting. Only the pilot host can use it and must opt in for each event. Guest-only scopes do not change. For rollback after rollout, rebuild with `VITE_GUEST_RESPONSES=metadata` to retain the OAuth declaration without enabling replies. Names and responses, including declines, are visible to Space members. See [invite links](docs/invite-links.md#optional-rsvps-by-name) for setup, limits and rollback.

### Experimental event pages

Off in development and tests by default. Kit 0.55.1 supports verified cover images, trusted preset publishers for private invitations, standard tile playback and `TileAtproto.signIn` for guest RSVP. Public events use standard DASL on `load.atmotiles.party`, which must serve `atproto.js`. No special runtime profile or capability endpoint is required. `pnpm build` runs the web app's production Vite build, then wraps its Worker entrypoint. `apps/web/vite.config.ts` defaults both Worker and browser to flo-bit.dev only. Explicit **build-time** variables override these defaults:

```sh
VITE_EVENT_TILES=1
VITE_EVENT_TILE_CREATORS=did:plc:257wekqxg4hyapkq6k47igmp
```

The comma-separated list accepts exact supported DIDs only. Empty or malformed lists disable the feature. Handles, viewer identity and record fields never confer creator access. Anyone can view an eligible public event; eligible invitations can request the public RSVP scope to open the usual sign-in dialog. Sign-in returns to the same event without writing an RSVP. Guests then choose and confirm their response. Public tiles have network access and can disclose visit timing, IP address and public RSVP details to other services. Attaching a page from an unapproved publisher or to an ineligible event does not enable playback. `/p/{actor}/e/{rkey}` always opens the native event, including old `?native` links. Open invitation and the share dialog use `/p/{actor}/page/{rkey}` for eligible events. Only that route occupies the viewport without app navigation or player controls. Append `?native` there to bypass playback. Owners can edit from their profile or hosting list, or append `/edit` to the event path. A failed launch restores the standard event page.

**Rollback:** set `VITE_EVENT_TILES=0` or clear the creator list, rebuild and redeploy both bundles together. No data migration, backfill or record deletion is needed. The editor carries existing pins through unrelated edits. Outside the rollout, submitted pins must match the stored record and use a conditional write. Ordinary public saves remain full-record writes without an extra read; a stale client that omits a pin can remove it. For local checks use `kit:local` above, `VITE_EVENT_TILES=1`, `VITE_EVENT_TILE_CREATORS` set to a synthetic creator DID and `VITE_EVENT_TILE_DOMAIN=load.plus.localhost:<port>` for the development server. Production ignores the local loader setting.

The event's optional `atmoPage` is `{uri,cid}` for an `ing.dasl.masl` **record**, not its manifest. Editing retains it even when disabled. Create the event first, then choose **Design invitation** on its native page (`/p/{actor}/e/{rkey}/design` or `/p/{actor}/private/{rkey}/design`). Only eligible hosts can use it. Pick an existing template or drop a built folder with `index.html` and optional `manifest.json` (name, categories, local raster screenshots and RSVP scopes). Publication adds the exact `event-invitation` category. The gallery filters on that tag, never permission requests. The current pin remains visible even when missing, untagged or replaced. The local preview shows static HTML without scripts or network access. Include a 640 × 320 `preview.webp` or `preview.png` for the gallery and for script-only designs. Without a thumbnail, the host can preview the template from a compact row. Publishing explicitly requests create-only tile and binary blob access. **All files are public and remain published after removing the reference.** Publishing does not attach a template. Preview the published version with the event’s actual presentation, then save separately. Up to four visible public previews run at once. Private previews require a separate confirmation per template. These network-enabled previews get no account, RSVP, prompts, write access or guest list. Test the gallery locally with `node scripts/test-design.mjs /path/to/runtime /path/to/invitations/dist [existing-screenshot-directory]` from `apps/web`. Saving changes only the pin on the live record, checking the event CID and using `swapRecord` for public events. Private pins stay in the event Space. Editing the private event or changing its design here preserves the host’s per-event choice to allow [RSVPs by name](docs/invite-links.md#optional-rsvps-by-name).

**Production builds enable private invitations for flo-bit.dev only.** `VITE_PRIVATE_EVENT_TILES=0` turns them off independently. The public gate must also allow the host. Expanding the public list does not expand the private pilot. For local tests, set `VITE_PRIVATE_INVITATION_HOST` to a fixture DID, add it to the public creator list and enable `VITE_PRIVATE_EVENT_TILES=1` plus public tiles. Production pins the private host to `did:plc:257wekqxg4hyapkq6k47igmp` for both features. Older players fall back to the native view. The native event at `/p/{actor}/private/{rkey}` links hosts to **Invite guests** at `/p/{actor}/private/{rkey}/guests` for links, access and name-only responses. Its invitation link opens `/p/{actor}/private/{rkey}/page`, with a fresh member read of the host event and viewer's own RSVP. Explicitly changing the pin requires the current event CID; omission preserves even opaque legacy pins from the Space. Space writes have no atomic compare-and-swap, so another edit between the read and write can still win.

**Presets** appear only when atmo.rsvp (`did:plc:b63bmauox6z5rbibwrhxrdnw`) publishes tagged invitations. Discovery and attachment use anonymous public record reads against its fixed PDS (`https://stropharia.us-west.host.bsky.network`), without redirects. A preset is pinned directly by record URI and CID, never copied or republished. The publisher does not gain creator eligibility. Private presets require Kit’s `TILE_TRUSTED_PUBLISHER_VERSION === 1`; older players fall back to native. Remove the publisher from the shared pin policy to revoke playback, including existing pins.

This is **publisher trust, not network isolation**. Standard DASL can contact other services. The allowlisted event author must also be the Space authority. The template must belong to that author or the approved preset publisher. Template files and the template record are public. The code can disclose the event name, dates, description, first address, status, event and Space references, time and IP of a visit, and the viewer's own RSVP. It also sees the event accent and may read the original cover image, including any embedded metadata such as location. No viewer identity, attendee lists, counts, invitation credentials, picture URLs or other private assets are passed to it. Only a member's event-bound answer can be written, after trusted confirmation and a fresh server check. When replies by name are enabled, signed-out visitors on [invite links](docs/invite-links.md) can choose sign-in or a name-only reply in a host dialog over the invitation. A name-only reply does not join the event. Signed-in nonmembers and invitations without this option use the native account page. The template gets neither the guest offer nor any name or receipt. Roll back private templates by setting `VITE_PRIVATE_EVENT_TILES=0` and rebuilding both bundles; no migration is needed for templates.

**Optional covers.** A template can declare `repo:community.lexicon.calendar.event?action=read` in its manifest. This is not an OAuth grant. With a Kit build exporting `TILE_CONTEXT_BLOB_VERSION = 1`, the only added operation is `atproto.getBlob({uri: params.record, cid: cover.content.ref.$link})` when that scope is `ready` in `describe.scopes`. Normal public playback keeps the full original public record and existing RSVP eligibility, including for past events. Select `cover` from `params.value.media` by role (thumbnail, then flyer, then header), not array position. Only that image is granted, even when the record cites other media. Private playback and all live previews receive a limited presentation with at most one native image and a recognized `theme.accentColor` label. Never load a cover from a poster URL. Kit checks the event URI and CID, image type, exact bytes and raw CID. The public route reads the current event and original blob anonymously from its author's PDS, not a resized CDN image. Private requests use live member access or pending invite proof. No private preview loads before confirmation. Use the template's own artwork if any check fails or the player lacks support. The pinned registry Kit does not include this adapter yet. With the local Kit build and cover-aware invitations, set `TEST_COVER=1` on both loopback scripts to verify the exact PNG and accent, signed-out access, member playback and read-only previews.

From `apps/web`, run `pnpm exec vitest run src/lib/event-pages/ src/lib/private-events/server/events.test.ts`. The native RSVP confirmation and its browser test require a Kit build exporting `TILE_WRITE_CONFIRMATION_VERSION = 1` from `@atmo-dev/kit/tiles`. The private scenarios also require the trusted event marker and templates supporting private scope requests. The pinned registry Kit provides both markers and the `EventView.signedOutRsvp` snippet used on ordinary invitations. With the standard runtime and invitation built, run `node scripts/test-event-page.mjs /path/to/runtime /path/to/invitations/dist/orchard [screenshot-directory]` from `apps/web` (Node 24, Playwright Chromium). Set `TEST_PRESET=1` to exercise a distinct approved publisher with a compatible Kit. This uses a disposable loopback runtime, synthetic records, intercepted PDS reads and in-memory writes, not live OAuth or a real repository.

## Contributing

Open for contributions.
