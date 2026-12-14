# Optional group reporting

Leave `REPORT_ORIGIN`, `REPORT_GROUP` and `REPORT_HANDLE` unset for the existing local inbox. The switch affects new in-app reports of public accounts and events only. It does not migrate records, change `/mod`, publish moderation actions or change enforcement. Partial or invalid destination settings block in-app sends rather than falling back. Email remains a separate choice.

## Operator settings

Set all three server-side Worker variables together. Pin one canonical HTTPS origin without a port, path or trailing slash, the receiving group's DID and a display handle including `@`. The handle is not resolved at runtime. Verify its mapping before enabling. The destination is shared across apps, without an RSVP-specific queue or membership requirement.

Example values for a future trial only, **not local test endpoints**:

```ini
REPORT_ORIGIN=https://mod.atmo.works
REPORT_GROUP=did:plc:yk5bfk7xzezvcoyfr36wv2r3
REPORT_HANDLE=@moderation-dev.atmo.garden
```

### Rotation and disabling

Before changing or clearing the origin, add the outgoing origin to `REPORT_PREVIOUS_ORIGINS`. Maintain this comma-separated list on every instance while old sessions can exist, including when reporting is disabled. For example:

```ini
REPORT_PREVIOUS_ORIGINS=https://old-mod.example.com,https://older-mod.example.com
```

These origins **never receive reports** and add no client metadata or login permissions. Invalid entries are ignored. Check the list carefully: omitting a former origin can block unrelated incremental upgrades for old sessions. Clearing the three active settings restores local intake for new pages. Stale submissions cannot switch inboxes. No session migration or new storage binding is needed.

The personal OAuth client declares only the current `rpc?aud=did:web:<host>%23atmo_mod&lxm=tools.atmo.moderation.createReport` in addition to existing permissions. It supplies exact current and former method/audience selectors to `replayGrantedRpc`. The delegated group client is unchanged. Login and signup explicitly select normal scopes. After partial consent, an unrelated permission request does not retry the declined RPC. If already granted and still declared, it is retained. An upgrade can drop a retired standalone grant with matching history, not unrelated permissions. Changing the group on the same origin does not change the OAuth audience. Disabling is not revocation. Deploy settings consistently: stale concurrent flows, incomplete history or loopback client ID changes can still require restarting authorization.

## Reporting flow and delivery limits

On Report, a signed-in person without access sees Kit's permission step. Only Continue starts a reporting upgrade. The return is the same pathname with a random fragment, not a draft. A ten-minute tab-local fingerprint binds it to the viewer, destination and public subject including event CID. It is consumed once. Blocked storage prevents starting this flow. A changed page, denied grant or expired return requires manual reopening. No report is sent until Send report. Drafts are not restored across navigation.

The same-origin remote command checks the session and grant, validates the public account or event reference, obtains method-bound service auth and sends only the service bearer and report to the pinned origin. It does not look up the latest event or prove a claim. A personal authorization refusal triggers a token recheck. If permission disappeared, Continue is offered again. If the PDS still advertises access or the session cannot refresh, use a fresh sign-in. Service errors never request additional OAuth access.

A receipt confirms intake only. A timeout, malformed receipt or `DeliveryUnconfirmed` may follow a write. The form blocks another dispatch for that mounted subject after an uncertain result. Check with the moderators before retrying. The service deduplicates identical submissions for 24 hours; changed input, expiry or lost service state can allow duplicates. There is no durable app outbox, automatic retry or exactly-once guarantee.

## Before enabling outside an isolated test

- Verify service routing, group identity, sync and intake approvals, and who monitors the group, local and email queues. Confirm escalation, appeals and response procedures. A group report does not automatically restrict anyone in RSVP.
- Review Terms and Privacy in `apps/web/src/lib/legal/config.ts`. Decide who operates the service and group host, who can access reports, the legal basis, transfers, retention and deletion (including deduplication metadata and logs). Explain the optional permission, reporter identity, public subject, category and details shared with that group, the tab-local return marker and the separate email route. Access control is not end-to-end encryption. The existing email link pre-fills the subject link and entered details in the mail client. Review and approve the checked-in `documents.json` snapshot separately: installing Kit does not change it.
- Check Worker and upstream logging, timeouts and rate limits. Never log request bodies, tokens, receipts or callback URLs. Verify real incremental OAuth and transport on disposable infrastructure first.

## Local verification

Use the pinned registry packages. No accounts, network fixtures or report variables are needed for these tests:

```sh
pnpm install --frozen-lockfile
pnpm --filter web exec vitest run src/lib/moderation src/lib/groups/oauth-metadata.test.ts src/routes/layout.server.test.ts src/lib/atproto/auth.svelte.test.ts
pnpm --filter web test:browser ReportButton
pnpm check
pnpm build
```

`report-upgrade.test.ts` exercises the installed OAuth server's history, cookies, callbacks and concurrent upgrades with in-memory stores and a synthetic SDK exchange. Chromium renders the installed Kit with mocked OAuth and command boundaries. The Cloudflare build does not prove workerd transport, PDS consent or delivery to a group Space.

For disposable integration, use a separate copy, isolated browser context, fresh local bindings, secrets and `LOCAL_STATE_DIR`. Use the fixture network's public endpoint overrides at build and runtime. For Vite loopback set `OAUTH_PUBLIC_URL` empty and `ATMO_DEV_PORT` to the chosen free port, matching the redirect. In a clean copy without `.dev.vars`, `CLOUDFLARE_INCLUDE_PROCESS_ENV=true` passes the harness's Worker variables through. Use only a synthetic group and a local HTTPS service on its canonical hostname (no custom port in `REPORT_ORIGIN`), with trusted local routing for both the app and service. The stock `snowglobe.yml` leaves some helpers public: block external egress and replace or disable those helpers before running. Never use the trial destination. Verify denial, explicit retry, successful return without dispatch, one confirmed send, revoked access, and a lost receipt. Check private responses and the receiving inbox, not just the UI.
