# Group reporting and public moderation

A report is a private Space record in the reporter's repo, not a request to Mod. One same-origin command checks the session, destination version, public subject, grant and input. RSVP sends one create to the reporter's PDS, with a unique record key. Only the exact private URI and content CID confirm **submitted**, not **delivered**. The PDS notifies the group host asynchronously. The host can lag or fail to track a Space. Provision and verify it before any switch.

## Production configuration

`apps/web/wrangler.jsonc` selects one destination:

```text
REPORT_GROUP=did:plc:yk5bfk7xzezvcoyfr36wv2r3
REPORT_HANDLE=@moderation.atmo.foundation
REPORT_PREVIOUS_ORIGINS=https://mod.atmo.works
```

Remove any `REPORT_ORIGIN` override. A leftover origin or incomplete team blocks submission rather than selecting another path. The retired origin selects exactly the old method for OAuth history handling. It never receives a request. Do not remove it while old sessions can exist. If retiring a direct team later, keep its DID in `REPORT_PREVIOUS_GROUPS` (comma-separated). That only selects old tokens for history cleanup, not declaration or routing. The group handle is an operator-verified label, not a resolver. Public action trust (`MODERATION_SOURCE_DIDS`), dashboard access (`MODERATOR_DIDS`), existing local `REPORTS_DB`, email and the delegated group client are separate. Do not change them for this cutover.

Only an unconfigured team uses the installation's existing local inbox. Clear production defaults using `apps/web/.env.example` in development. Never test a production team from dev or a preview. An unavailable or stale destination does not fall back to local delivery. Email is a separate user choice, not a retry.

## Permission and retries

Declare this exact token on the personal OAuth client, not the group client:

```text
space:tools.atmo.moderation.intake?authority=did:plc:yk5bfk7xzezvcoyfr36wv2r3&skey=self&collection=tools.atmo.moderation.appeal&collection=tools.atmo.moderation.report&action=create
```

Login and signup use explicit ordinary scopes. Opening a page checks the grant but does not request it. Report opens the form directly if granted; otherwise **We need additional permissions** precedes OAuth. Only Continue initiates that upgrade. Cancel or refusal must not prompt again on an unrelated upgrade. Use the upstream SDK's exact `replayGrantedScopes` policy alongside the retired RPC selector `replayGrantedRpc`; **0.11.0 alone does not provide the Space filter**. The local tests used the unreleased candidate `431e347`, not the registry's 0.11.0. Pin its published successor in `apps/web/package.json`, update the frozen lock and repeat checks before merging. Both `hasExactScope` and `replayGrantedScopes` are required. Previously granted permissions must be conserved when replacing a session. No local SDK patch or direct session-store mutation.

If the provider returns only one collection, that narrower token is not sufficient. Unlike outright refusal, it is still a protected grant. Without refresh, both a full retry and an unrelated upgrade may fail if they replace it. Do not clear stored tokens or repeat upgrades in a loop. Use email or start a fresh sign-in, then explicitly select Report again. Ordinary sign-in does not request reporting.

A single-use ten-minute tab marker binds the return to viewer, destination, path and subject including event CID. It contains no report text. Returning from consent never submits. Only Send report does. The server independently checks granted scope. A permission refusal can trigger a read-only token recheck, never an automatic write retry. A timeout, redirect, lost response or mismatched receipt is uncertain. Check with moderators before sending again. The duplicate guard is local to the mounted form, not durable across reloads or devices. No automated fallback or cross-destination replay. The API supports appeal records; use the documented email channel for appeals not offered in the dialog.

## Release order and cache bridge

**A push to RSVP `main` auto-deploys through Cloudflare.** Do not push this branch as a staging step. Verify actual deployed revisions, prevent unrelated releases during cutover, and retain every previous build with its configuration. Obtain legal/privacy approval for the new storage model and consent copy, and confirm email and incident coverage. Follow Mod `docs/direct-intake.md` for the standalone operator steps, including the authorized-app audit. Do not replace Mod yet.

1. Verify the sole moderator, group DID, handle, host 0.15.0, unpublished schema compatibility and effective reader policy. Provision independently and run the operator check. A successful PDS write to a missing Space can be invisible forever.
2. **Metadata-only pre-stage on the current service release**, not this final branch. From the verified deployed RSVP source (`016d41f` has the relevant structure), make a separately reviewed release adding the literal token above to `createAtprotoAuth`'s personal `scope` array after `...reports.scope` in `apps/web/src/lib/atproto/server/oauth.ts`. Keep the old RPC there via `reports.scope`. Keep the same origin, metadata URL, signing keys, callback, service configuration, form and old-only delivery. Use the reviewed SDK with `replayGrantedScopes: [thatExactToken]` and the existing RPC policy. Do not add the token to login selections. Preserve this build as the rollback bridge for sessions that have since granted direct access.
3. Verify `/oauth-client-metadata.json` declares both tokens and the original client ID. Inspect actual login/signup requests and a normal upgrade for absence of reporting when ungranted. Do not assume a fresh fetch means every PDS cache is fresh. Allow provider caches to expire. On a separately authorized existing session, use a temporary operator-only Report confirmation calling the same client `requestPermissions(exactToken, { returnTo: '/' })` on the same origin, **without any write**. Do not add a public test endpoint or an automatic request. Inspect provider consent, granted scopes and survival of unrelated grants. Test denial and an unrelated upgrade with another session. Verify the staged service path still works. If no approved permission-only check is available, treat provider cache acceptance as unverified, not a pass. Hold the switch on rejection or ambiguous consent.
4. Release the direct-only RSVP build first. Confirm the current declaration has the exact Space token and no old report RPC. Check scheduled ingestion and the one-minute cron remain intact. Test authorized existing and fresh sessions, including a bsky.social-hosted account and another provider. Use only a designated harmless test subject and one unique synthetic UUID as the entire detail per report. Confirm an old tab fails closed on the new Worker. The operator must verify each indexed report with `corepack pnpm provision --check-canary` from Mod **before replacing Mod**. Do not resend a missing canary. Limit this window because old Mod cannot display new submissions.
5. Keep old Mod serving until all old RSVP instances, callers and in-flight writes drain. Old requests may still land in the old inbox. Compare old host records, receipts and the dashboard after propagation, reconcile outstanding cases privately and recheck for late writes. Only then replace Mod and verify the canaries through Refresh. Retire obsolete service authorizations separately after rollback clearance. No destructive data migration.

## Rollback

If Mod has already changed, restore and verify the previous Mod build, configuration and approvals first. Restore the **staged RSVP release** with its original service routing and both declared scopes only after the old endpoint is ready. Merely adding an origin to this build will not restore service submission. A previous client missing the direct scope may break further upgrades for direct-granted sessions. Keep direct access available to drain the new Space separately. Do not automatically resend or forward reports. If neither route is safe, stop and use the staffed email channel. Switching to a local inbox requires an explicit operator decision, matching copy and continued scope-history support. Do not reset projections, remove public action sources or assume a rollback reverses existing hides.

## Verification

From `apps/web` use the pinned Corepack pnpm, `check`, `exec vitest run src/lib/moderation src/lib/atproto/auth.svelte.test.ts src/lib/atproto/server/oauth.test.ts src/lib/legal/legal.test.ts`, `exec vitest run --config vitest.browser.config.ts src/lib/moderation/ReportButton.browser.spec.ts` and `build`. The OAuth tests exercise the installed server library with synthetic exchanges and memory stores. Chromium tests mock the client and commands. The separate Mod Snowglobe driver uses real disposable PDS consent and RSVP's delivery code, not the deployed Worker or production credentials.
