# Public invitation preview checks

Use Node 24, the locked pnpm install and Playwright Chromium. In `apps/web`, run:

```sh
pnpm test:browser src/lib/event-pages/design.browser.spec.ts
pnpm exec vitest run src/lib/event-pages/
```

The component suite stubs tile playback and the command. It covers late, duplicate and malformed replies, timeouts, missing Kit support, failed saves, upload cropping and draft cancellation. Private and standard invitations have no link preview controls.

## Cross-origin loopback

Build the standard tile runtime (`dist/worker.mjs`) and build invitations with `node build.mjs` in the invitations checkout. Use a built local Kit exporting `TILE_DATA_REQUEST_VERSION = 1` from `@atmo-dev/kit/tiles` (see the README for `kit:local`). The pinned older Kit still supports upload and reset but cannot generate an image. From `apps/web`, supplying absolute paths and an existing screenshot directory:

```sh
TEST_LINK_PREVIEW=trace TEST_COVER=1 node scripts/test-design.mjs /path/to/runtime /path/to/invitations/dist /path/to/screenshots
TEST_LINK_PREVIEW=bloom node scripts/test-design.mjs /path/to/runtime /path/to/invitations/dist /path/to/screenshots
```

To test an unpublished folder, use a Kit build with `mountTilePreview` and a template that accepts unsigned read-only context for its cover:

```sh
TEST_FOLDER_PREVIEW=trace TEST_COVER=1 node scripts/test-design.mjs /path/to/runtime /path/to/invitations/dist /path/to/screenshots
```

`TEST_COVER` uses a 1 × 1 PNG. Add `TEST_COVER_FILE=/absolute/path/cover.jpg` (JPEG, PNG or WebP) to use a realistic synthetic cover instead.

This mode starts with an empty gallery. It checks a cross-origin memory mount, the exact event presentation and cover, public-only 1200 × 630 generation, private consent, cancellation and no publication. Use `TEST_FOLDER_PREVIEW=bloom` without `TEST_COVER` for older designs. With the registry Kit, add `TEST_STATIC_PREVIEW=1` to verify the inert screenshot fallback instead. The component suite separately checks static fallback and the reviewed draft through a simulated publish, retry and explicit save.

The last argument is optional. The script starts temporary loopback servers with pinned TLS, runs Chromium with synthetic host and publisher records, then disposes them. It mounts `InvitationDesign` and the real player, checks ordinary public and private previews receive no render request, generates twice with distinct IDs, saves the displayed PNG, reloads the stored preview, replaces it with a cropped JPEG and resets it. Screenshots are evidence only, not inputs to previews.

The browser and Node fixture use the installed SvelteKit command serializer and parser for `File`. The server-side preview schema, `savePublicDesign`, PNG validator and `linkPreview` run against an in-memory client. The fixture checks the conditional write, media slot, image bytes, and absence of uploads before Save. The account, command endpoint, PDS, preview URL response and index are simulated. This is not a live OAuth, network, Worker request-limit or crawler test. Without `TEST_LINK_PREVIEW`, the existing gallery test runs without saving.
