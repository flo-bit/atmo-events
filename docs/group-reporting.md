# Group reporting and public moderation

`apps/web/wrangler.jsonc` configures the production Worker. Private intake and public enforcement are separate choices. Sending a report never creates a public action or automatically hides anything. Old reports stay in `REPORTS_DB` and `/mod` remains available to personal moderators. Email remains a separate choice.

## Operator settings

Two group-reporting modes are supported. Only clearing all three destination variables (`REPORT_ORIGIN`, `REPORT_GROUP`, `REPORT_HANDLE`) returns new reports to the local `REPORTS_DB` inbox; any partial or malformed destination blocks sends.

### Direct Space intake (no Mod service dependency)

Set `REPORT_GROUP` and `REPORT_HANDLE`, leave `REPORT_ORIGIN` unset/empty, and keep the retired Mod origin in `REPORT_PREVIOUS_ORIGINS`:

```ini
REPORT_GROUP=did:plc:yk5bfk7xzezvcoyfr36wv2r3
REPORT_HANDLE=@moderation.atmo.foundation
REPORT_PREVIOUS_ORIGINS=https://mod.atmo.works
MODERATOR_DIDS=did:plc:b63bmauox6z5rbibwrhxrdnw
MODERATION_SOURCE_DIDS=did:plc:yk5bfk7xzezvcoyfr36wv2r3
```

In direct mode, RSVP requests a minimal `space:` create grant (`space:tools.atmo.moderation.intake?authority=<group>&skey=self&collection=tools.atmo.moderation.appeal&collection=tools.atmo.moderation.report&action=create`) and calls `com.atproto.space.createRecord` directly on the reporter's own PDS into `at:space/<group>/tools.atmo.moderation.intake/self`. Submission has no runtime dependency on `mod.atmo.works` and never falls back to the legacy service on uncertain errors. A 200 from the reporter's PDS confirms local submission only; background notification to `gh1.host.atmo.garden` is asynchronous. Before enabling direct mode in `apps/web/wrangler.jsonc`, provision `tools.atmo.moderation.intake/self` on the group host first (writes before the Space exists are not tracked until the sender writes again).

### Legacy Mod service intake (current production / rollback)

Set all three `REPORT_*` destination variables together (`REPORT_ORIGIN`, `REPORT_GROUP`, `REPORT_HANDLE`). If rolling back from direct mode to legacy service intake (or rotating `REPORT_GROUP`), list the former direct group DID in `REPORT_PREVIOUS_GROUPS` so existing direct-intake sessions keep upgrading unrelated permissions cleanly:

```ini
REPORT_ORIGIN=https://mod.atmo.works
REPORT_GROUP=did:plc:yk5bfk7xzezvcoyfr36wv2r3
REPORT_HANDLE=@moderation.atmo.foundation
REPORT_PREVIOUS_GROUPS=did:plc:yk5bfk7xzezvcoyfr36wv2r3
MODERATOR_DIDS=did:plc:b63bmauox6z5rbibwrhxrdnw
MODERATION_SOURCE_DIDS=did:plc:yk5bfk7xzezvcoyfr36wv2r3
```

`MODERATOR_DIDS` gives personal accounts access to `/mod` and trusts their public actions. `MODERATION_SOURCE_DIDS` adds public action authors only. Both take comma-separated DIDs. Never put a group in the personal list to trust it. `REPORT_GROUP` neither grants access nor makes a source trusted. No Groups client, membership, delegated grant, group host binding or additional app credential is required.

### Projection and rollout

The existing Contrail 0.41.0 moderation configuration already registers `tools.atmo.moderation.action` with public report methods disabled. Only records authored by a trusted DID qualify. The shared group's public repo is the source, not a member's personal account, the host, a private case or a Community label. `!hide` and `!takedown` affect public visibility; `spam` alone is not a hide. A record decision may target a specific CID. Account status filtering remains independent. A decision is not scoped to RSVP and may affect other apps that trust the author.

1. Review the operational and privacy requirements below. Verify current public actions in both trusted repos before switching: the group may already have decisions from other apps. Confirm the deployment uses the intended production variables and existing D1, OAuth, KV and cron bindings. Do not mix Workers or CLI writers with different policies against one database.
2. From the repository root run `pnpm install --frozen-lockfile`, checks below and `pnpm build`. **A push to `main` automatically deploys through Cloudflare. No manual Wrangler deploy is needed.** Complete review before pushing. The canonical `apps/web/wrangler.jsonc` points at the generated `.svelte-kit/worker.js` wrapper, which must retain `scheduled()` and the one-minute cron. No new secret, database, schema migration, cursor reset, generation switch or backfill is required for incremental ingestion.
3. On first Contrail initialization the existing projection updates `moderation_sources` and the `moderation_policy_applied` key in `_contrail_meta`. Expect a source-change warning. Verify both rows with `SELECT did, moderator, enforced FROM moderation_sources WHERE moderator = 1` and the current reporting scope in `/oauth-client-metadata.json`. Keep the projection epoch and check cron logs for ingest and reconciliation failures. Jetstream includes new actions; cron also reconciles public records from the authors' PDSes within a shared time budget (up to 10 pages and 1,000 records per author). This can apply existing actions, not just future reports. A timeout, cap or incomplete listing can delay updates and deletions. A successful cron HTTP response alone is not evidence that reconciliation completed.
4. Runtime queries, notifications and scheduled ingestion share the Worker config. Generation and Contrail CLI commands use shell variables instead of Wrangler's production vars. Keep both DID lists identical for any writer. The remote CLI configuration refuses implicit defaults; the local wrapper also reads these variables from `.env`. No CLI write is part of this rollout.

### Rotation and rollback

Before changing or clearing the origin, add the outgoing origin to `REPORT_PREVIOUS_ORIGINS`. Maintain this comma-separated list on every instance while old sessions can exist, including when reporting is disabled. For example:

```ini
REPORT_PREVIOUS_ORIGINS=https://old-mod.example.com,https://older-mod.example.com
```

These origins **never receive reports** and add no client metadata or login permissions. Invalid entries are ignored. Check the list carefully: omitting a former origin can block unrelated incremental upgrades for old sessions. Stale submissions cannot switch inboxes. No session migration or new storage binding is needed.

Only clearing all three intake settings returns new reports to the local inbox. A partial destination blocks sends. To stop trusting the group separately, remove it from `MODERATION_SOURCE_DIDS` and leave `MODERATOR_DIDS` intact. Check the source rows again. **This does not undo materialized hides.** Contrail does not retroactively rebuild `moderation_hidden` on a policy change. If decisions were already ingested, review affected subjects and plan correction separately. Do not delete public group decisions to roll back one app, clear tables, rewind the stream or promise a full historical rebuild from an incremental switch. Keep privacy and reporting copy aligned with any rollback.

The personal OAuth client declares the current direct `space:` scope or legacy `rpc?aud=did:web:<host>%23atmo_mod&lxm=tools.atmo.moderation.createReport`, plus former direct scopes listed in `REPORT_PREVIOUS_GROUPS`. It supplies exact current and former method/audience selectors to `replayGrantedRpc`. The delegated group client is unchanged. Login and signup explicitly select normal scopes. After partial consent, an unrelated permission request does not retry the declined RPC. If already granted and still declared, it is retained. An upgrade can drop a retired standalone grant with matching history, not unrelated permissions. Changing the group on the same origin does not change the OAuth audience. Disabling is not revocation. Deploy settings consistently: stale concurrent flows, incomplete history or loopback client ID changes can still require restarting authorization.

## Reporting flow and delivery limits

On Report, a signed-in person without access sees a permission step. Only Continue starts a reporting upgrade. The return is the same pathname with a random fragment, not a draft. A ten-minute tab-local fingerprint binds it to the viewer, destination and public subject including event CID. It is consumed once. Blocked storage prevents starting this flow. A changed page, denied grant or expired return requires manual reopening. No report is sent until Send report. Drafts are not restored across navigation.

The same-origin remote command checks the session and grant and validates the public account or event reference. In direct mode it writes a private Space record with the reporter’s authenticated PDS client. Only in legacy mode does it obtain method-bound service auth and send the service bearer and report to the pinned origin. It does not look up the latest event or prove a claim. A personal authorization refusal triggers a token recheck. If permission disappeared, Continue is offered again. If the PDS still advertises access or the session cannot refresh, use a fresh sign-in. Service errors never request additional OAuth access.

A receipt confirms intake only. A timeout, malformed receipt or `DeliveryUnconfirmed` may follow a write. The form blocks another dispatch for that mounted subject after an uncertain result. Check with the moderators before retrying. The service deduplicates identical submissions for 24 hours; changed input, expiry or lost service state can allow duplicates. There is no durable app outbox, automatic retry or exactly-once guarantee.

## Before production deployment

- Verify service routing, group identity, sync and intake approvals, and who monitors the group, local and email queues. Confirm escalation, appeals and response procedures. A group report does not automatically restrict anyone in RSVP.
- Review Terms and Privacy in `apps/web/src/lib/legal/config.ts`. Decide who operates the service and group host, who can access reports, the legal basis, transfers, retention and deletion (including deduplication metadata and logs). Explain the optional permission, reporter identity, public subject, category and details shared with that group, the tab-local return marker and the separate email route. Access control is not end-to-end encryption. The existing email link pre-fills the subject link and entered details in the mail client. The reporting sections in the checked-in `documents.json` snapshot and authoring input are updated, but still drafts. Existing routes render that text with noindex; approval, operator address, jurisdiction, notices and revision dates are not settled by this change. Do not mark drafts published without approval.
- Check Worker and upstream logging, timeouts and rate limits. Never log request bodies, tokens, receipts or callback URLs. Verify real incremental OAuth and transport on disposable infrastructure first.

## Local verification

Use the pinned registry packages. For local dev copy `.env.example` or update existing `.env` or `.dev.vars` files to explicitly clear all five production values above. Wrangler otherwise supplies its production defaults. Local dev and noncanonical preview origins cannot submit to the production service. No accounts, network fixtures or report variables are needed for these tests:

```sh
pnpm install --frozen-lockfile
pnpm --filter web exec vitest run src/lib/moderation src/lib/contrail src/lib/legal src/lib/groups/oauth-metadata.test.ts src/routes/layout.server.test.ts src/lib/atproto/auth.svelte.test.ts
pnpm --filter web test:browser ReportButton
pnpm check
pnpm build
```

`report-upgrade.test.ts` exercises the installed OAuth server's history, cookies, callbacks and concurrent upgrades with in-memory stores and a synthetic SDK exchange. Chromium renders the installed Kit with mocked OAuth and command boundaries. The Cloudflare build does not prove workerd transport, PDS consent or delivery to a group Space.

For disposable integration, use a separate copy, isolated browser context, fresh local bindings, secrets and `LOCAL_STATE_DIR`. Use the fixture network's public endpoint overrides at build and runtime. For Vite loopback set `OAUTH_PUBLIC_URL` empty and `ATMO_DEV_PORT` to the chosen free port, matching the redirect. In a clean copy without `.dev.vars`, `CLOUDFLARE_INCLUDE_PROCESS_ENV=true` passes the harness's Worker variables through. Use only a synthetic group and a local HTTPS service on its canonical hostname (no custom port in `REPORT_ORIGIN`), with trusted local routing for both the app and service. The stock `snowglobe.yml` leaves some helpers public: block external egress and replace or disable those helpers before running. Never use the production destination. Verify denial, explicit retry, successful return without dispatch, one confirmed send, revoked access, and a lost receipt. Check private responses and the receiving inbox, not just the UI.
