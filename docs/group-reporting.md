# Optional group reporting

Leave `REPORT_ORIGIN`, `REPORT_GROUP` and `REPORT_HANDLE` unset for the existing local report inbox. This changes neither `/mod`, moderation actions, enforcement nor old records. No backfill or new binding is needed. A partial or invalid destination blocks in-app sends rather than falling back. Email is still a separate, explicit choice.

## Rollout blocker: permission replay

**Keep group reporting disabled, even with the new Kit.** `@svelte-atproto/oauth@0.10.0` cannot guarantee that an ungranted reporting permission is requested only on Continue. Run `pnpm --filter web exec vitest run report-upgrade.test.ts` to reproduce with the installed server library, in-memory stores and a synthetic SDK exchange. These are characterization tests: passing confirms the blocker, not a fix.

- When an upgrade grants the old permissions but omits reporting, `createAtprotoAuth().handlers.callback` commits the full requested history before redirecting with `permissions_missing`. This differs from outright denial. A later unrelated `api.requestPermissions` (for example Meet) uses `upgradeScope` to replay the declined RPC. If the origin changed or reporting was disabled, the historical RPC is no longer declared, so even an unrelated upgrade fails validation, whether or not reporting was granted.
- Filtering `previousScope` in the app can start a narrower request, but the callback rejects it as `stale_upgrade`. A previously granted RPC also participates in the independent `reduced_grant` check. `startLogin` would replace the login generation and lacks these upgrade protections. Do not edit session history, replace sessions or block unrelated requests as a workaround.

Minimal upstream change: add an opt-in **server-side request-token replay policy** to `createAtprotoAuth`, defaulting to current behavior. Allow an app to identify individual standalone RPC tokens (including retired audiences) as replayable only when still declared and actually granted. Never infer the history of permission-set includes from expanded grants. RSVP would opt in solely for its exact reporting method and audiences.

1. In `api.requestPermissions`, filter historical tokens, including `previousScope`, before validation and union. Keep an active granted RPC for continuity; add an ungranted RPC only when explicitly requested and declared. Track explicit additions separately from carried tokens in trusted per-flow state (the existing `additionalScope`, not the merged `requestedScope`, requirements or browser return URL). Record which grants were being carried at initiation.
2. Under the existing session lock at callback, re-evaluate the policy against current configuration, latest stored history and actual grant. Reject a stale flow that would restore a now-retired RPC or reinstate an ungranted RPC through replay rather than an explicit addition. Exclude only policy-retired RPCs from prior-grant conservation and only non-replayable tokens from historical inclusion checks. Never drop a concurrently approved active grant, overwrite a newer login or relax preservation of unrelated grants. Store only replayable history for these tokens after a partial grant.
3. Before rollout, pin the fixed library and invert the blocker assertions: unrelated upgrades must succeed without re-asking for declined or retired RPCs, including after a configuration change. Explicit Continue must still be able to request the current RPC, and concurrent grant protection must still pass.

## Before enabling

1. **Do not enable on the pinned Kit release.** Publish and pin a release of `@atmo-dev/kit` with `ReportDialog.permission`, update the lockfile, remove the temporary browser-test gate and rerun the tests. The local verification package is not a registry dependency.
2. Verify the service and group with their operators. The handle is for display, not resolved at runtime. Confirm its DID, who can read the inbox, that sync and intake are approved and enabled, and that someone monitors both this inbox and the separate local and email queues. This is one shared group, not an RSVP-only queue. The service Lexicon is not yet published.
3. Review Terms and Privacy in `apps/web/src/lib/legal/config.ts` and regenerate legal documents under the normal legal review process. Name the recipient, service and group host, explain the optional account permission, sharing of reporter identity, public subject, category and details, and distinguish email from group reporting. Clarify access by group moderators and infrastructure operators, retention/deletion including service deduplication metadata, and the lack of automatic RSVP enforcement. Access control is not end-to-end encryption. Review browser, Worker and upstream logging and rate limits. Do not log request bodies, tokens or receipts.
4. Verify incremental OAuth and transport with isolated test infrastructure, including callback redirects, denial, revoked grants and Worker timeouts. Automated app tests below do not prove live consent, actual delivery, Space permissions or deployed Worker behavior.

Example operator values for a future trial only, **not local test endpoints**:

```ini
REPORT_ORIGIN=https://mod.atmo.works
REPORT_GROUP=did:plc:yk5bfk7xzezvcoyfr36wv2r3
REPORT_HANDLE=@moderation-dev.atmo.garden
```

Set all three server-side Worker variables together. Use a canonical HTTPS origin without port, path or trailing slash. Changing the origin changes the OAuth audience. Removing the variables restores local intake for new pages, not for stale group submissions. Removing a previously declared scope may require a fresh sign-in before other incremental requests. Account grants are not revoked by turning this integration off.

## Behavior and limits

The personal client declares only `rpc?aud=did:web:<host>%23atmo_mod&lxm=tools.atmo.moderation.createReport` in addition to existing permissions. RSVP login and signup explicitly select their normal scopes. On Report, missing access leads to Kit's permission step. The report dialog invokes `requestPermissions` only on Continue. Other features also use this API, subject to the replay blocker above. The return is the same pathname with a random fragment, not a draft. A ten-minute tab-local fingerprint binds it to the viewer, destination and public subject including event CID. It is consumed once. Blocked storage prevents starting this flow; a changed page, denied grant or expired return requires manual reopening. No report is sent until Send report. Drafts are not restored across navigation. As in the existing form, the explicit email fallback uses a `mailto:` link that pre-fills the subject link and any entered details. Review that handoff to the email client separately from the OAuth return.

The same-origin remote command checks the session and grant, validates the public account or event reference, obtains method-bound service auth and sends only the service bearer and report to the pinned origin. It does not look up the latest event or prove a claim. A personal authorization refusal triggers a token recheck. If permission disappeared, Continue is offered again. If the PDS still advertises access or the session cannot refresh, use a fresh sign-in. Service errors never request additional OAuth access.

A receipt confirms intake only. A timeout, malformed receipt or `DeliveryUnconfirmed` may follow a write. The form blocks further dispatch for that mounted subject after an uncertain result. Check with the moderators before retrying. The service deduplicates identical submissions for 24 hours; changed input, expiry or lost service state can allow duplicates. There is no durable app outbox, automatic retry or exactly-once guarantee.

## Isolated verification

Use `pnpm install --frozen-lockfile` and the repo's local Kit workflow with a build containing the prop. No account or report destination is needed. The Chromium suite renders Kit with synthetic data, simulated callback navigation and mocked OAuth and command boundaries. For an interactive preview, run the browser command with `--browser.headless=false`. Do not send to the trial origin.

```sh
pnpm --filter web exec vitest run src/lib/moderation src/lib/groups/oauth-metadata.test.ts src/routes/layout.server.test.ts src/lib/atproto/auth.svelte.test.ts
VITE_TEST_REPORT_PERMISSION=1 pnpm --filter web test:browser ReportButton
pnpm check
pnpm build
```
